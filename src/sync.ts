import * as vscode from 'vscode';
import { ComponentInfo, decodePart, LiteralPart, parseComponents } from './core/component';
import { Composite } from './core/composite';
import { encode, EncodeContext, LineIndex, minimalChange, normalizeEol, Projection } from './core/projection';
import { parsePartUri, PartRef, SCHEME } from './uris';

/**
 * One open virtual tab and what is known about the source regions it mirrors.
 *
 * The snapshots are what make two-way sync safe. `projections` and `key` describe the regions the
 * tab was last reconciled with, so a later difference in the source means the source side
 * changed. `virtualText` is the tab text that reconciliation accounted for, so a later difference
 * in the tab means the user changed it there. Each side is only ever overwritten when the other
 * side is the one that moved.
 */
class Link {
  projections: Projection[] | undefined;
  /** Identity of the source regions `projections` were built from. */
  key: string | undefined;
  /** Tab text that corresponds to `projections`. */
  viewText: string | undefined;
  virtualText: string | undefined;
  /** A reload was requested and the editor has not visibly honoured it yet. */
  reloadRequested = false;
  /** How many times in a row a requested reload failed to show up in time. */
  reloadMisses = 0;
  reloadTimer: ReturnType<typeof setTimeout> | undefined;
  /** Modification time the editor last read this part with. */
  mtimeSeen: number | undefined;
  mtimeBeforeReload: number | undefined;
  /** The editor is in the middle of saving this tab. */
  saving = false;
  savingTimer: ReturnType<typeof setTimeout> | undefined;
  scheduled = false;
  warnedMissing = false;
  warnedStructure = false;
  /** Tab version an automatic save was last attempted for, so a failing save is not retried forever. */
  autoSaveAttempt: number | undefined;

  constructor(
    readonly document: vscode.TextDocument,
    readonly ref: PartRef,
  ) {}

  get uriKey(): string {
    return this.document.uri.toString();
  }

  get sourceKey(): string {
    return this.ref.source.toString();
  }
}

/** Translates positions between a virtual tab and its source document. Valid for one moment in time. */
export class PartMapping {
  private readonly lines: LineIndex;

  constructor(
    readonly source: vscode.TextDocument,
    private readonly view: Composite,
  ) {
    this.lines = new LineIndex(view.text);
  }

  toSource(position: vscode.Position): vscode.Position {
    return this.source.positionAt(this.view.toSource(this.lines.offsetAt(position)));
  }

  toSourceRange(range: vscode.Range): vscode.Range {
    return new vscode.Range(this.toSource(range.start), this.toSource(range.end));
  }

  /** Returns `undefined` for a position outside every mirrored region. */
  toVirtual(position: vscode.Position): vscode.Position | undefined {
    const offset = this.view.toVirtual(this.source.offsetAt(position));
    if (offset === undefined) {
      return undefined;
    }
    const mapped = this.lines.positionAt(offset);
    return new vscode.Position(mapped.line, mapped.character);
  }

  /** Returns `undefined` unless the whole range lies inside one mirrored region. */
  toVirtualRange(range: vscode.Range): vscode.Range | undefined {
    const start = this.toVirtual(range.start);
    const end = this.toVirtual(range.end);
    return start && end ? new vscode.Range(start, end) : undefined;
  }
}

interface RegionEdit {
  part: LiteralPart;
  literal: string;
}

const MAX_EDIT_ATTEMPTS = 3;
const RELOAD_CHECK_MS = 300;
const MAX_RELOAD_MISSES = 3;
const SAVE_TIMEOUT_MS = 15_000;

function keyOf(parts: readonly Pick<LiteralPart, 'header' | 'literal'>[]): string {
  return parts.map(part => `${part.header ?? ''}\u0001${part.literal}`).join('\u0000');
}

function compose(parts: readonly LiteralPart[], projections: readonly Projection[]): Composite {
  return new Composite(
    parts.map((part, index) => ({ start: part.start, header: part.header, projection: projections[index] })),
  );
}

export class SyncEngine implements vscode.Disposable {
  private readonly links = new Map<string, Link>();
  private readonly linksBySource = new Map<string, Set<Link>>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly parsed = new Map<string, { version: number; components: ComponentInfo[] }>();
  private readonly mtimes = new Map<string, number>();
  private readonly baseMtime = Date.now();
  private readonly subscriptions: vscode.Disposable[] = [];

  private readonly fileEvents = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  /** Feeds `FileSystemProvider.onDidChangeFile`, which is how a clean tab is told to reload. */
  readonly onDidChangeFile = this.fileEvents.event;

  private readonly syncEvents = new vscode.EventEmitter<vscode.Uri>();
  /** Fires with the URI of a virtual document whenever its link was (re)examined. */
  readonly onDidSync = this.syncEvents.event;

  constructor(private readonly log: vscode.LogOutputChannel) {
    this.subscriptions.push(
      this.fileEvents,
      this.syncEvents,
      vscode.workspace.onDidOpenTextDocument(document => this.adopt(document)),
      vscode.workspace.onDidCloseTextDocument(document => this.release(document)),
      vscode.workspace.onDidChangeTextDocument(event => this.onDidChange(event)),
      vscode.workspace.onWillSaveTextDocument(event => this.onWillSave(event.document)),
      vscode.workspace.onDidSaveTextDocument(document => this.onDidSave(document)),
    );
    vscode.workspace.textDocuments.forEach(document => this.adopt(document));
  }

  // -------------------------------------------------------------------------------------------
  // queries
  // -------------------------------------------------------------------------------------------

  /** Components of a source document, parsed at most once per document version. */
  components(document: vscode.TextDocument): ComponentInfo[] {
    const key = document.uri.toString();
    const cached = this.parsed.get(key);
    if (cached && cached.version === document.version) {
      return cached.components;
    }
    const components = parseComponents(document.getText(), document.fileName);
    this.parsed.set(key, { version: document.version, components });
    return components;
  }

  /** Current text of a part, read from the live source document. Throws `FileNotFound` if it is gone. */
  async read(uri: vscode.Uri): Promise<string> {
    const ref = parsePartUri(uri);
    if (!ref) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    const source = await this.openSource(ref);
    const parts = source && this.locate(source, ref);
    if (!parts) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    const link = this.links.get(uri.toString());
    if (link) {
      link.mtimeSeen = this.mtime(uri);
      if (link.key === keyOf(parts) && link.viewText !== undefined) {
        return link.viewText;
      }
    }
    return compose(parts, parts.map(decodePart)).text;
  }

  mtime(uri: vscode.Uri): number {
    return this.mtimes.get(uri.toString()) ?? this.baseMtime;
  }

  /**
   * A position translator for a virtual document, or `undefined` if the tab and its source are
   * not in step right now. Waits for mirroring that is already under way.
   */
  async mapping(document: vscode.TextDocument): Promise<PartMapping | undefined> {
    const link = this.links.get(document.uri.toString());
    if (!link) {
      return undefined;
    }
    await this.settled(link.sourceKey);
    const source = await this.openSource(link.ref);
    const parts = source && this.locate(source, link.ref);
    if (!source || !parts || !link.projections || link.key !== keyOf(parts)) {
      return undefined;
    }
    if (normalizeEol(document.getText()) !== link.viewText) {
      return undefined;
    }
    return new PartMapping(source, compose(parts, link.projections));
  }

  /** Open virtual documents that mirror a part of `source`. */
  partsOf(source: vscode.Uri): vscode.TextDocument[] {
    return [...(this.linksBySource.get(source.toString()) ?? [])].map(link => link.document);
  }

  /** Resolves once no mirroring work is queued or running. Used by tests. */
  async whenIdle(): Promise<void> {
    for (;;) {
      const pending = [...this.queues.values()];
      if (pending.length === 0) {
        return;
      }
      await Promise.all(pending);
    }
  }

  // -------------------------------------------------------------------------------------------
  // document events
  // -------------------------------------------------------------------------------------------

  private adopt(document: vscode.TextDocument): void {
    if (document.uri.scheme !== SCHEME || this.links.has(document.uri.toString())) {
      return;
    }
    const ref = parsePartUri(document.uri);
    if (!ref) {
      return;
    }
    const link = new Link(document, ref);
    this.links.set(link.uriKey, link);
    let siblings = this.linksBySource.get(link.sourceKey);
    if (!siblings) {
      siblings = new Set();
      this.linksBySource.set(link.sourceKey, siblings);
    }
    siblings.add(link);
    this.schedule(link);
  }

  private release(document: vscode.TextDocument): void {
    const key = document.uri.toString();
    this.parsed.delete(key);
    const link = this.links.get(key);
    if (!link) {
      return;
    }
    clearTimeout(link.reloadTimer);
    clearTimeout(link.savingTimer);
    this.links.delete(key);
    const siblings = this.linksBySource.get(link.sourceKey);
    siblings?.delete(link);
    if (siblings?.size === 0) {
      this.linksBySource.delete(link.sourceKey);
    }
    this.syncEvents.fire(document.uri);
  }

  private onDidChange(event: vscode.TextDocumentChangeEvent): void {
    if (event.contentChanges.length === 0) {
      return;
    }
    const key = event.document.uri.toString();
    const link = this.links.get(key);
    if (link) {
      this.schedule(link);
      return;
    }
    this.linksBySource.get(key)?.forEach(sibling => this.schedule(sibling));
  }

  private onWillSave(document: vscode.TextDocument): void {
    const link = this.links.get(document.uri.toString());
    if (!link) {
      return;
    }
    // From here until the save completes the tab must not be rewritten, or the editor would
    // leave it marked as modified. The timer covers saves that fail before reaching us.
    link.saving = true;
    clearTimeout(link.savingTimer);
    link.savingTimer = setTimeout(() => this.endSave(link), SAVE_TIMEOUT_MS);
  }

  private onDidSave(document: vscode.TextDocument): void {
    const key = document.uri.toString();
    const link = this.links.get(key);
    if (link) {
      this.endSave(link);
      return;
    }
    this.linksBySource.get(key)?.forEach(sibling => this.schedule(sibling));
  }

  private endSave(link: Link): void {
    clearTimeout(link.savingTimer);
    link.saving = false;
    this.schedule(link);
  }

  // -------------------------------------------------------------------------------------------
  // the queue
  // -------------------------------------------------------------------------------------------

  /**
   * All work touching one source file runs strictly one step at a time. Edits to one region shift
   * the offsets of the others, and every step starts from the documents as they are when it runs,
   * so steps are never based on stale text.
   */
  private enqueue<T>(sourceKey: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(sourceKey) ?? Promise.resolve();
    const result = previous.then(task);
    const tail: Promise<void> = result.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(sourceKey, tail);
    void tail.then(() => {
      if (this.queues.get(sourceKey) === tail) {
        this.queues.delete(sourceKey);
      }
    });
    return result;
  }

  private async settled(sourceKey: string): Promise<void> {
    for (;;) {
      const tail = this.queues.get(sourceKey);
      if (!tail) {
        return;
      }
      await tail;
    }
  }

  private schedule(link: Link): void {
    if (link.scheduled) {
      return;
    }
    link.scheduled = true;
    this.enqueue(link.sourceKey, async () => {
      link.scheduled = false;
      await this.sync(link);
    }).catch(error => this.log.error(`Sync failed for ${link.uriKey}`, error));
  }

  // -------------------------------------------------------------------------------------------
  // reconciliation
  // -------------------------------------------------------------------------------------------

  private async sync(link: Link, attempt = 1): Promise<void> {
    if (link.document.isClosed || !this.links.has(link.uriKey)) {
      return;
    }
    const source = await this.openSource(link.ref);
    const parts = source && this.locate(source, link.ref);
    const text = normalizeEol(link.document.getText());

    if (!source || !parts) {
      // The region is gone: the file was deleted, or its `template:` is being retyped. Leave the
      // tab alone and pick up again when the region is back.
      if (!link.warnedMissing && link.virtualText !== undefined && text !== link.virtualText) {
        link.warnedMissing = true;
        void vscode.window.showWarningMessage(
          `${fileName(link.document.uri)}: the inline ${link.ref.kind} can no longer be found in ` +
            `${fileName(link.ref.source)}, so edits in this tab are not being applied.`,
        );
      }
      return;
    }
    link.warnedMissing = false;

    const key = keyOf(parts);
    const sourceMoved = link.key !== key;
    const projections = sourceMoved || !link.projections ? parts.map(decodePart) : link.projections;
    const current = compose(parts, projections);

    let tabMoved: boolean;
    if (link.virtualText === undefined) {
      // First look at a freshly opened tab. It only carries news if the editor restored it with
      // unsaved changes.
      tabMoved = link.document.isDirty && text !== current.text;
    } else if (text === link.virtualText || text === current.text) {
      tabMoved = false;
    } else if (link.reloadRequested && !link.document.isDirty) {
      // A reload we asked for arrived, possibly with text that is already outdated again.
      tabMoved = false;
    } else {
      tabMoved = true;
    }

    if (tabMoved) {
      // The tab wins, even if the source moved as well: what the user is typing takes priority.
      const texts = current.split(text);
      if (!texts) {
        // The header lines were edited, so the text cannot be attributed to regions. Leave both
        // sides alone until the headers are back.
        if (!link.warnedStructure) {
          link.warnedStructure = true;
          void vscode.window.showWarningMessage(
            `${fileName(link.document.uri)}: a block header line (such as ".Button {") was changed or ` +
              'removed, so edits in this tab are not being applied. Restore it to continue.',
          );
        }
        return;
      }
      link.warnedStructure = false;
      const { next, edits } = this.reencode(source, parts, projections, texts);
      if (edits.length > 0 && !(await this.replaceInSource(source, edits))) {
        return this.retry(link, attempt, 'the source document changed underneath the edit');
      }
      this.adoptProjections(link, parts, next);
      link.virtualText = text;
      this.forgetReload(link, true);
    } else {
      link.projections = projections;
      link.key = key;
      link.viewText = current.text;
      if (text === current.text) {
        link.virtualText = text;
        link.warnedStructure = false;
        this.forgetReload(link, false);
      } else if (link.saving) {
        // Picked up again by `endSave`.
      } else if (link.document.isDirty || link.reloadMisses >= MAX_RELOAD_MISSES) {
        // Either the tab already has unsaved changes, or the editor keeps ignoring the reload.
        if (!(await this.replaceInTab(link.document, text, current.text))) {
          return this.retry(link, attempt, 'the tab changed underneath the edit');
        }
        link.virtualText = current.text;
        this.forgetReload(link, false);
      } else {
        link.virtualText = text;
        this.requestReload(link);
      }
    }

    this.syncEvents.fire(link.document.uri);
    this.saveTabIfSourceIsSaved(link, source);
  }

  /** Encodes the regions whose text changed. */
  private reencode(
    source: vscode.TextDocument,
    parts: readonly LiteralPart[],
    projections: readonly Projection[],
    texts: readonly string[],
  ): { next: Projection[]; edits: RegionEdit[] } {
    const next = projections.slice();
    const edits: RegionEdit[] = [];
    texts.forEach((text, index) => {
      if (text === projections[index].text) {
        return;
      }
      const encoded = encode(text, projections[index].layout, this.encodeContext(source, parts[index]));
      next[index] = encoded;
      if (encoded.literal !== parts[index].literal) {
        edits.push({ part: parts[index], literal: encoded.literal });
      }
    });
    return { next, edits };
  }

  private adoptProjections(link: Link, parts: readonly LiteralPart[], next: Projection[]): void {
    link.projections = next;
    link.key = keyOf(parts.map((part, index) => ({ header: part.header, literal: next[index].literal })));
    link.viewText = compose(parts, next).text;
  }

  private retry(link: Link, attempt: number, reason: string): Promise<void> {
    if (attempt >= MAX_EDIT_ATTEMPTS) {
      this.log.warn(`Gave up mirroring ${link.uriKey}: ${reason}.`);
      return Promise.resolve();
    }
    return this.sync(link, attempt + 1);
  }

  /**
   * Asks the editor to re-read a tab that has no unsaved changes. Unlike an edit, a reload leaves
   * the tab unmodified. The editor compares modification times, so the time has to move.
   */
  private requestReload(link: Link): void {
    if (!link.reloadRequested) {
      link.reloadRequested = true;
      link.mtimeBeforeReload = this.mtime(link.document.uri);
    }
    this.touch(link.document.uri);
    this.fileEvents.fire([{ type: vscode.FileChangeType.Changed, uri: link.document.uri }]);
    clearTimeout(link.reloadTimer);
    link.reloadTimer = setTimeout(() => {
      link.reloadMisses++;
      this.schedule(link);
    }, RELOAD_CHECK_MS);
  }

  private forgetReload(link: Link, tabWon: boolean): void {
    if (!link.reloadRequested) {
      return;
    }
    clearTimeout(link.reloadTimer);
    link.reloadRequested = false;
    link.reloadMisses = 0;
    const uri = link.document.uri;
    if (tabWon && link.mtimeBeforeReload !== undefined && link.mtimeSeen !== this.mtime(uri)) {
      // The user typed before the editor acted on the reload, and the editor then skipped it.
      // Put the modification time back, or the next save would be reported as a conflict.
      this.mtimes.set(uri.toString(), link.mtimeBeforeReload);
    }
    link.mtimeBeforeReload = undefined;
  }

  private touch(uri: vscode.Uri): void {
    this.mtimes.set(uri.toString(), Math.max(Date.now(), this.mtime(uri) + 1));
  }

  /**
   * Saving the source file is what puts a part on disk, so a tab that still shows as modified
   * after that is saved too. For the tab this is a write with nothing left to do.
   */
  private saveTabIfSourceIsSaved(link: Link, source: vscode.TextDocument): void {
    const tab = link.document;
    if (!tab.isDirty || source.isDirty || link.saving) {
      return;
    }
    if (normalizeEol(tab.getText()) !== link.viewText) {
      return;
    }
    if (!vscode.workspace.getConfiguration('edit3', tab).get<boolean>('saveTabsWithSource', true)) {
      return;
    }
    if (vscode.workspace.getConfiguration('files', tab).get<string>('autoSave', 'off') !== 'off') {
      // Auto save reaches the tab by itself, and does so without running format-on-save.
      return;
    }
    if (link.autoSaveAttempt === tab.version) {
      return;
    }
    link.autoSaveAttempt = tab.version;
    // Not awaited: the save comes back into this queue through `write`.
    setTimeout(() => {
      if (!tab.isClosed && tab.isDirty && !source.isDirty && !link.saving) {
        tab.save().then(undefined, error => this.log.warn(`Could not save ${link.uriKey}`, error));
      }
    }, 0);
  }

  // -------------------------------------------------------------------------------------------
  // saving a tab
  // -------------------------------------------------------------------------------------------

  /**
   * Called when the editor saves a virtual document. The text goes into the source regions (it
   * usually is there already) and the source file is saved, since that is the only thing on disk.
   */
  async write(uri: vscode.Uri, content: Uint8Array): Promise<void> {
    const ref = parsePartUri(uri);
    if (!ref) {
      throw vscode.FileSystemError.NoPermissions(uri);
    }
    const text = normalizeEol(new TextDecoder().decode(content));
    const link = this.links.get(uri.toString());

    return this.enqueue(ref.source.toString(), async () => {
      const source = await this.openSource(ref);
      const parts = source && this.locate(source, ref);
      if (!source || !parts) {
        throw vscode.FileSystemError.Unavailable(
          `The inline ${ref.kind} no longer exists in ${fileName(ref.source)}.`,
        );
      }
      const known =
        link?.projections && link.key === keyOf(parts) ? link.projections : parts.map(decodePart);
      const current = compose(parts, known);
      let next = known;
      if (current.text !== text) {
        const texts = current.split(text);
        if (!texts) {
          throw vscode.FileSystemError.Unavailable(
            'A block header line (such as ".Button {") was changed or removed. Restore it and save again.',
          );
        }
        const result = this.reencode(source, parts, known, texts);
        next = result.next;
        if (result.edits.length > 0 && !(await this.replaceInSource(source, result.edits))) {
          throw vscode.FileSystemError.Unavailable(
            `${fileName(ref.source)} changed while saving. Save again to retry.`,
          );
        }
      }
      if (link && normalizeEol(link.document.getText()) === text) {
        this.adoptProjections(link, parts, next);
        link.virtualText = text;
        this.forgetReload(link, true);
      }
      // Otherwise the tab holds something else: it was edited during the save, or the write did
      // not come from the tab at all. The next sync works that out from the documents.
      if (source.isDirty && !(await source.save())) {
        throw vscode.FileSystemError.Unavailable(`${fileName(ref.source)} could not be saved.`);
      }
      this.touch(uri);
    }).catch(error => {
      if (link) {
        this.endSave(link);
      }
      throw error;
    });
  }

  // -------------------------------------------------------------------------------------------
  // helpers
  // -------------------------------------------------------------------------------------------

  private async openSource(ref: PartRef): Promise<vscode.TextDocument | undefined> {
    try {
      return await vscode.workspace.openTextDocument(ref.source);
    } catch {
      return undefined;
    }
  }

  private locate(source: vscode.TextDocument, ref: PartRef): LiteralPart[] | undefined {
    const parts = this.components(source)[ref.index]?.[ref.kind];
    return parts?.length ? parts : undefined;
  }

  private encodeContext(source: vscode.TextDocument, part: LiteralPart): EncodeContext {
    return {
      eol: source.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n',
      propertyIndent: part.propertyIndent,
      indentUnit: part.indentUnit ?? editorIndentUnit(source),
    };
  }

  private replaceInSource(source: vscode.TextDocument, edits: readonly RegionEdit[]): Thenable<boolean> {
    const edit = new vscode.WorkspaceEdit();
    for (const { part, literal } of edits) {
      const change = minimalChange(part.literal, literal);
      edit.replace(
        source.uri,
        new vscode.Range(source.positionAt(part.start + change.start), source.positionAt(part.start + change.end)),
        change.text,
      );
    }
    return vscode.workspace.applyEdit(edit);
  }

  private replaceInTab(tab: vscode.TextDocument, from: string, to: string): Thenable<boolean> {
    const change = minimalChange(from, to);
    const lines = new LineIndex(from);
    const start = lines.positionAt(change.start);
    const end = lines.positionAt(change.end);
    const edit = new vscode.WorkspaceEdit();
    edit.replace(
      tab.uri,
      new vscode.Range(start.line, start.character, end.line, end.character),
      change.text,
    );
    return vscode.workspace.applyEdit(edit);
  }

  dispose(): void {
    for (const link of this.links.values()) {
      clearTimeout(link.reloadTimer);
      clearTimeout(link.savingTimer);
    }
    vscode.Disposable.from(...this.subscriptions).dispose();
  }
}

function editorIndentUnit(document: vscode.TextDocument): string {
  const config = vscode.workspace.getConfiguration('editor', document);
  return config.get<boolean>('insertSpaces', true) ? ' '.repeat(config.get<number>('tabSize', 2)) : '\t';
}

function fileName(uri: vscode.Uri): string {
  return uri.path.slice(uri.path.lastIndexOf('/') + 1);
}
