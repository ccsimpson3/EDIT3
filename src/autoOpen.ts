import * as vscode from 'vscode';
import { partKinds } from './core/component';
import { SyncEngine } from './sync';
import { isPartUri, isSourceDocument, parsePartUri, partUri, StyleLanguage } from './uris';

/**
 * Opens the template and styles tabs of a component as soon as its .ts file gets a tab, so the
 * component always shows up as three files. When the .ts file's last tab closes, the tabs this
 * opened go with it, unless they hold unsaved changes.
 *
 * It works from the set of open tabs rather than from individual events, because the editor
 * reports a replaced preview tab, a reopened tab and a restored tab in different ways. Each
 * change compares which .ts files have tabs now with which had them before.
 */
export class AutoOpener implements vscode.Disposable {
  private readonly subscriptions: vscode.Disposable[] = [];
  /** .ts files that had a tab at the last check. */
  private sources = new Set<string>();
  /** Part tabs this opened, by source. Only these are closed automatically. */
  private readonly opened = new Map<string, Set<string>>();
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly engine: SyncEngine,
    private readonly styleLanguage: StyleLanguage,
    private readonly log: vscode.LogOutputChannel,
  ) {
    this.sources = this.currentSources();
    this.subscriptions.push(
      vscode.window.tabGroups.onDidChangeTabs(() => this.enqueue(() => this.reconcile())),
      vscode.window.onDidChangeActiveTextEditor(() => this.updateContext()),
      vscode.workspace.onDidChangeTextDocument(event => {
        if (event.document === vscode.window.activeTextEditor?.document) {
          this.updateContext();
        }
      }),
    );
    // The file whose opening activated the extension already has a tab by now.
    const active = activeSource();
    if (active) {
      this.enqueue(() => this.openParts(active));
    }
    this.updateContext();
  }

  /** Resolves once queued work is done. Used by tests. */
  whenIdle(): Promise<void> {
    return this.queue;
  }

  private enqueue(task: () => Promise<void>): void {
    this.queue = this.queue.then(task).catch(error => this.log.warn('Auto-open failed', error));
  }

  private enabled(uri?: vscode.Uri): boolean {
    return vscode.workspace.getConfiguration('edit3', uri).get<boolean>('autoOpen', true);
  }

  private async reconcile(): Promise<void> {
    const now = this.currentSources();
    const added = [...now].filter(key => !this.sources.has(key));
    const removed = [...this.sources].filter(key => !now.has(key));
    this.sources = now;
    for (const key of removed) {
      await this.closeParts(key);
    }
    for (const key of added) {
      await this.openParts(vscode.Uri.parse(key));
    }
  }

  /** Opens the parts of every component in `source` that are not open yet, right after the .ts tab. */
  private async openParts(source: vscode.Uri): Promise<void> {
    if (!this.enabled(source) || !isCandidate(source)) {
      return;
    }
    const document = await vscode.workspace.openTextDocument(source);
    const components = this.engine.components(document).filter(c => partKinds(c).length > 0);
    const group = groupOf(source);
    if (components.length === 0 || !group) {
      return;
    }
    const styleExtension = await this.styleLanguage.extensionFor(source);
    const openInGroup = new Set(group.tabs.map(tabUri).filter(Boolean).map(String));
    const wanted: vscode.Uri[] = [];
    for (const component of components) {
      for (const kind of partKinds(component)) {
        const uri = partUri(source, component, kind, styleExtension);
        if (!openInGroup.has(uri.toString())) {
          wanted.push(uri);
        }
      }
    }
    if (wanted.length === 0) {
      return;
    }

    const key = source.toString();
    let mine = this.opened.get(key);
    if (!mine) {
      mine = new Set();
      this.opened.set(key, mine);
    }
    // Opened as background tabs, so whatever is in front (normally the source file just opened)
    // stays there. Each lands right after the active tab, hence the reverse order, which leaves
    // them as source, markup or template, styles.
    for (const uri of [...wanted].reverse()) {
      await vscode.commands.executeCommand('vscode.open', uri, {
        viewColumn: group.viewColumn,
        preview: false,
        preserveFocus: true,
        background: true,
      });
      mine.add(uri.toString());
    }
  }

  private async closeParts(key: string): Promise<void> {
    const mine = this.opened.get(key);
    this.opened.delete(key);
    if (!mine?.size) {
      return;
    }
    const clean = vscode.window.tabGroups.all
      .flatMap(group => group.tabs)
      .filter(tab => !tab.isDirty && mine.has(String(tabUri(tab))));
    if (clean.length > 0) {
      await vscode.window.tabGroups.close(clean).then(undefined, () => undefined);
    }
  }

  private currentSources(): Set<string> {
    const keys = new Set<string>();
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        const uri = tabUri(tab);
        if (uri && isCandidate(uri)) {
          keys.add(uri.toString());
        }
      }
    }
    return keys;
  }

  /** Drives the editor title button: shown for any .ts file that holds an inline component. */
  private updateContext(): void {
    const editor = vscode.window.activeTextEditor;
    const document = editor?.document;
    let isComponent = false;
    if (document && isPartUri(document.uri)) {
      isComponent = Boolean(parsePartUri(document.uri));
    } else if (document && isSourceDocument(document)) {
      isComponent = this.engine.components(document).some(c => partKinds(c).length > 0);
    }
    void vscode.commands.executeCommand('setContext', 'edit3.activeIsComponent', isComponent);
  }

  dispose(): void {
    vscode.Disposable.from(...this.subscriptions).dispose();
  }
}

function tabUri(tab: vscode.Tab): vscode.Uri | undefined {
  return tab.input instanceof vscode.TabInputText ? tab.input.uri : undefined;
}

/** A source file on disk that may hold a component. Tests, stories and declarations are left alone. */
function isCandidate(uri: vscode.Uri): boolean {
  return (
    uri.scheme === 'file' &&
    /\.(ts|tsx|jsx)$/i.test(uri.path) &&
    !/\.(d\.ts|(spec|test|stories)\.[jt]sx?)$/i.test(uri.path)
  );
}

function activeSource(): vscode.Uri | undefined {
  const uri = vscode.window.tabGroups.activeTabGroup.activeTab && tabUri(vscode.window.tabGroups.activeTabGroup.activeTab);
  return uri && isCandidate(uri) ? uri : undefined;
}

function groupOf(source: vscode.Uri): vscode.TabGroup | undefined {
  const groups = vscode.window.tabGroups.all.filter(group =>
    group.tabs.some(tab => tabUri(tab)?.toString() === source.toString()),
  );
  return groups.find(group => group.isActive) ?? groups[0];
}
