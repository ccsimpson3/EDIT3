import * as vscode from 'vscode';
import { ComponentInfo, PartKind, partKinds } from './core/component';
import { AutoOpener } from './autoOpen';
import { PartFileSystem } from './fileSystem';
import { registerForwarding } from './forwarding';
import { SyncEngine } from './sync';
import { isSourceDocument, parsePartUri, partUri, SCHEME, StyleLanguage } from './uris';

/** What the extension exposes to its integration tests. */
export interface Api {
  engine: SyncEngine;
  autoOpen: AutoOpener;
  partUri(source: vscode.Uri, index: number, kind: PartKind): Promise<vscode.Uri | undefined>;
}

export function activate(context: vscode.ExtensionContext): Api {
  const log = vscode.window.createOutputChannel('Edit3', { log: true });
  const styleLanguage = new StyleLanguage();
  const engine = new SyncEngine(log);
  const fileSystem = new PartFileSystem(engine, styleLanguage);

  async function uriFor(source: vscode.Uri, index: number, kind: PartKind): Promise<vscode.Uri | undefined> {
    const document = await vscode.workspace.openTextDocument(source);
    const component = engine.components(document)[index];
    if (!component?.[kind]?.length) {
      return undefined;
    }
    return partUri(source, component, kind, await styleLanguage.extensionFor(source));
  }

  /** Opens one part. Returns false and tells the user when the component has no such inline part. */
  async function openPart(
    source: vscode.Uri,
    index: number,
    kind: PartKind,
    column: vscode.ViewColumn = vscode.ViewColumn.Active,
    preserveFocus = false,
  ): Promise<boolean> {
    const uri = await uriFor(source, index, kind);
    if (!uri) {
      const document = await vscode.workspace.openTextDocument(source);
      const component = engine.components(document)[index];
      const reason = component?.unsupported.find(part => part.kind === kind)?.reason;
      void vscode.window.showInformationMessage(
        reason
          ? `The ${kind} of ${component?.className ?? 'this component'} cannot be opened in a tab: ${reason}.`
          : `${component?.className ?? 'This component'} has no inline ${kind === 'markup' ? 'JSX' : kind}.`,
      );
      return false;
    }
    await vscode.window.showTextDocument(uri, { viewColumn: column, preview: false, preserveFocus });
    return true;
  }

  /** The source file and component index for the active editor, or for an explicit argument. */
  async function target(
    arg?: vscode.Uri | { source: string; index: number },
    index?: number,
  ): Promise<{ source: vscode.Uri; index: number } | undefined> {
    if (arg && !(arg instanceof vscode.Uri)) {
      return { source: vscode.Uri.parse(arg.source), index: arg.index };
    }
    const editor = vscode.window.activeTextEditor;
    const uri = arg ?? editor?.document.uri;
    if (!uri) {
      return undefined;
    }
    const ref = parsePartUri(uri);
    if (ref) {
      return { source: ref.source, index: index ?? ref.index };
    }
    if (uri.scheme !== 'file') {
      return undefined;
    }
    if (index !== undefined) {
      return { source: uri, index };
    }
    // Pick the component the cursor is in, or the first one.
    const document = await vscode.workspace.openTextDocument(uri);
    const components = engine.components(document);
    if (components.length === 0) {
      void vscode.window.showInformationMessage('No component with an inline template, JSX or styles in this file.');
      return undefined;
    }
    if (editor && editor.document.uri.toString() === uri.toString()) {
      const cursor = document.offsetAt(editor.selection.active);
      const containing = [...components]
        .sort((a, b) => b.anchor - a.anchor)
        .find(component => component.anchor <= cursor);
      return { source: uri, index: (containing ?? components[0]).index };
    }
    return { source: uri, index: 0 };
  }

  const commands = [
    vscode.commands.registerCommand('edit3.openTemplate', async (arg?, index?: number) => {
      const t = await target(arg, index);
      if (t) {
        // React components have markup (their JSX) where Angular ones have a template.
        const kind = /\.[jt]sx$/i.test(t.source.path) ? 'markup' : 'template';
        await openPart(t.source, t.index, kind);
      }
    }),
    vscode.commands.registerCommand('edit3.openStyles', async (arg?, index?: number) => {
      const t = await target(arg, index);
      if (t) {
        await openPart(t.source, t.index, 'styles');
      }
    }),
    vscode.commands.registerCommand('edit3.openAll', async (arg?, index?: number) => {
      const t = await target(arg, index);
      if (!t) {
        return;
      }
      await vscode.window.showTextDocument(t.source, { preview: false });
      const document = await vscode.workspace.openTextDocument(t.source);
      const component = engine.components(document)[t.index];
      const kinds = component ? partKinds(component) : [];
      for (const kind of kinds) {
        await openPart(t.source, t.index, kind, vscode.ViewColumn.Active, true);
      }
      if (kinds.length === 0) {
        void vscode.window.showInformationMessage(
          `${component?.className ?? 'This component'} has no inline template, JSX or styles.`,
        );
      }
    }),
    vscode.commands.registerCommand('edit3.openSource', async (arg?: vscode.Uri) => {
      const uri = arg ?? vscode.window.activeTextEditor?.document.uri;
      const ref = uri && parsePartUri(uri);
      if (!ref) {
        return;
      }
      const document = await vscode.workspace.openTextDocument(ref.source);
      const component = engine.components(document)[ref.index];
      const part = component?.[ref.kind]?.[0];
      const editor = await vscode.window.showTextDocument(document, { preview: false });
      if (part) {
        const position = document.positionAt(part.start);
        editor.selection = new vscode.Selection(position, position);
        editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      }
    }),
  ];

  const tree = new PartsTree(engine, styleLanguage);
  const lenses = new PartLenses(engine);
  const autoOpen = new AutoOpener(engine, styleLanguage, log);

  context.subscriptions.push(
    log,
    styleLanguage,
    engine,
    vscode.workspace.registerFileSystemProvider(SCHEME, fileSystem, { isCaseSensitive: true }),
    registerForwarding(engine, log),
    ...commands,
    lenses,
    vscode.languages.registerCodeLensProvider(
      ['typescript', 'typescriptreact', 'javascriptreact'].map(language => ({ scheme: 'file', language })),
      lenses,
    ),
    tree,
    autoOpen,
    vscode.window.createTreeView('edit3.parts', { treeDataProvider: tree, showCollapseAll: true }),
  );

  return { engine, autoOpen, partUri: uriFor };
}

export function deactivate(): void {
  // Everything is released through the extension context.
}

// ---------------------------------------------------------------------------------------------
// CodeLens above each @Component
// ---------------------------------------------------------------------------------------------

class PartLenses implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.changed.event;
  private readonly listener: vscode.Disposable;

  constructor(private readonly engine: SyncEngine) {
    this.listener = vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('edit3.codeLens')) {
        this.changed.fire();
      }
    });
  }

  dispose(): void {
    this.listener.dispose();
    this.changed.dispose();
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    if (!isSourceDocument(document)) {
      return [];
    }
    if (!vscode.workspace.getConfiguration('edit3', document).get<boolean>('codeLens', true)) {
      return [];
    }
    const lenses: vscode.CodeLens[] = [];
    for (const component of this.engine.components(document)) {
      const kinds = partKinds(component);
      if (kinds.length === 0) {
        continue;
      }
      const position = document.positionAt(component.anchor);
      const range = new vscode.Range(position, position);
      const args = [{ source: document.uri.toString(), index: component.index }];
      if (kinds.length > 1) {
        lenses.push(new vscode.CodeLens(range, { title: 'Open in tabs', command: 'edit3.openAll', arguments: args }));
      }
      if (component.template || component.markup) {
        const title = component.markup ? 'Markup' : 'Template';
        lenses.push(new vscode.CodeLens(range, { title, command: 'edit3.openTemplate', arguments: args }));
      }
      if (component.styles) {
        lenses.push(new vscode.CodeLens(range, { title: 'Styles', command: 'edit3.openStyles', arguments: args }));
      }
    }
    return lenses;
  }
}

// ---------------------------------------------------------------------------------------------
// The sidebar view: the component of the active editor, shown as three files
// ---------------------------------------------------------------------------------------------

type Node =
  | { type: 'component'; source: vscode.Uri; component: ComponentInfo }
  | { type: 'file'; uri: vscode.Uri; label: string; kind?: PartKind };

class PartsTree implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly subscriptions: vscode.Disposable[];
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private source: vscode.Uri | undefined;

  constructor(
    private readonly engine: SyncEngine,
    private readonly styleLanguage: StyleLanguage,
  ) {
    this.subscriptions = [
      this.changed,
      vscode.window.onDidChangeActiveTextEditor(() => this.track()),
      vscode.workspace.onDidChangeTextDocument(event => {
        if (this.source && event.document.uri.toString() === this.source.toString()) {
          this.refreshSoon();
        }
      }),
    ];
    this.track();
  }

  private track(): void {
    const uri = vscode.window.activeTextEditor?.document.uri;
    if (!uri) {
      return; // Keep showing the last component while focus is elsewhere.
    }
    const next = parsePartUri(uri)?.source ?? (uri.scheme === 'file' && /\.(ts|tsx|jsx)$/i.test(uri.path) ? uri : undefined);
    if (next?.toString() !== this.source?.toString()) {
      this.source = next;
      this.changed.fire();
    }
  }

  private refreshSoon(): void {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => this.changed.fire(), 300);
  }

  async getChildren(node?: Node): Promise<Node[]> {
    if (!this.source) {
      return [];
    }
    const source = this.source;
    if (!node) {
      let document: vscode.TextDocument;
      try {
        document = await vscode.workspace.openTextDocument(source);
      } catch {
        return [];
      }
      const components = this.engine.components(document).filter(c => partKinds(c).length > 0);
      if (components.length === 1) {
        return this.filesOf(source, components[0]);
      }
      return components.map(component => ({ type: 'component', source, component }));
    }
    return node.type === 'component' ? this.filesOf(node.source, node.component) : [];
  }

  private async filesOf(source: vscode.Uri, component: ComponentInfo): Promise<Node[]> {
    const name = source.path.slice(source.path.lastIndexOf('/') + 1);
    const nodes: Node[] = [{ type: 'file', uri: source, label: name }];
    const extension = await this.styleLanguage.extensionFor(source);
    for (const kind of partKinds(component)) {
      const uri = partUri(source, component, kind, extension);
      nodes.push({ type: 'file', uri, label: uri.path.slice(uri.path.lastIndexOf('/') + 1), kind });
    }
    return nodes;
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.type === 'component') {
      const item = new vscode.TreeItem(
        node.component.className ?? `Component ${node.component.index + 1}`,
        vscode.TreeItemCollapsibleState.Expanded,
      );
      item.iconPath = new vscode.ThemeIcon('symbol-class');
      return item;
    }
    const item = new vscode.TreeItem(node.uri, vscode.TreeItemCollapsibleState.None);
    item.label = node.label;
    item.description = node.kind ? (node.kind === 'markup' ? 'JSX' : `inline ${node.kind}`) : undefined;
    item.command = { title: 'Open', command: 'vscode.open', arguments: [node.uri, { preview: false }] };
    return item;
  }

  dispose(): void {
    clearTimeout(this.refreshTimer);
    vscode.Disposable.from(...this.subscriptions).dispose();
  }
}
