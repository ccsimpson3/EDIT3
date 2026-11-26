import * as vscode from 'vscode';
import { ComponentInfo, isReactFile, PartKind } from './core/component';

/**
 * Scheme of the virtual documents. A part is addressed as if the source file were a folder:
 *
 *     file:///app/card.component.ts
 *     edit3:/app/card.component.ts/card.component.html
 *     edit3:/app/card.component.ts/card.component.css
 *
 *     file:///app/Card.tsx
 *     edit3:/app/Card.tsx/Card.markup.tsx
 *     edit3:/app/Card.tsx/Card.styles.scss
 *
 * The folder part recovers the source file, the extension of the last segment tells the editor
 * which language to use, and the query holds the component index when a file has several.
 */
export const SCHEME = 'edit3';

export interface PartRef {
  /** The component source file. */
  source: vscode.Uri;
  kind: PartKind;
  /** Index of the component within its file. */
  index: number;
}

const SOURCE_FILE = /\.([cm]?ts|tsx|jsx)$/i;
const SOURCE_LANGUAGES = new Set(['typescript', 'typescriptreact', 'javascriptreact']);

export function isPartUri(uri: vscode.Uri): boolean {
  return uri.scheme === SCHEME;
}

/** Whether this document could be a component source the extension can work with. */
export function isSourceDocument(document: vscode.TextDocument): boolean {
  return document.uri.scheme === 'file' && SOURCE_LANGUAGES.has(document.languageId);
}

export function parsePartUri(uri: vscode.Uri): PartRef | undefined {
  if (uri.scheme !== SCHEME) {
    return undefined;
  }
  const slash = uri.path.lastIndexOf('/');
  if (slash <= 0) {
    return undefined;
  }
  const sourcePath = uri.path.slice(0, slash);
  const name = uri.path.slice(slash + 1);
  if (!SOURCE_FILE.test(sourcePath) || !name) {
    return undefined;
  }
  return {
    source: sourceUriFor(uri, sourcePath),
    kind: /\.markup\.[jt]sx$/i.test(name) ? 'markup' : /\.html$/i.test(name) ? 'template' : 'styles',
    index: /^\d+$/.test(uri.query) ? Number(uri.query) : 0,
  };
}

/** The source file for the "folder" level of the virtual tree, e.g. `edit3:/app/card.component.ts`. */
export function parseSourceFolderUri(uri: vscode.Uri): vscode.Uri | undefined {
  if (uri.scheme !== SCHEME || !SOURCE_FILE.test(uri.path)) {
    return undefined;
  }
  return sourceUriFor(uri, uri.path);
}

function sourceUriFor(uri: vscode.Uri, path: string): vscode.Uri {
  return vscode.Uri.from({ scheme: 'file', authority: uri.authority, path });
}

type ComponentRef = Pick<ComponentInfo, 'index' | 'className' | 'framework'>;

/** File name shown on the tab, e.g. `card.component.html` or `Card.markup.tsx`. */
export function partFileName(source: vscode.Uri, component: ComponentRef, kind: PartKind, styleExtension: string): string {
  const file = source.path.slice(source.path.lastIndexOf('/') + 1);
  const base = file.replace(SOURCE_FILE, '');
  // Only the first component of a file gets the plain name; the others are told apart by name.
  const qualifier = component.index === 0 ? '' : `.${component.className ?? component.index + 1}`;
  switch (kind) {
    case 'template':
      return `${base}${qualifier}.html`;
    case 'markup':
      return `${base}${qualifier}.markup.${/\.jsx$/i.test(file) ? 'jsx' : 'tsx'}`;
    case 'styles':
      return component.framework === 'react'
        ? `${base}${qualifier}.styles.${styleExtension}`
        : `${base}${qualifier}.${styleExtension}`;
  }
}

export function partUri(source: vscode.Uri, component: ComponentRef, kind: PartKind, styleExtension: string): vscode.Uri {
  return vscode.Uri.from({
    scheme: SCHEME,
    authority: source.authority,
    path: `${source.path}/${partFileName(source, component, kind, styleExtension)}`,
    query: component.index === 0 ? '' : String(component.index),
  });
}

/**
 * Decides which stylesheet language an inline `styles` string is written in. Angular does not
 * record that in the component; it comes from `inlineStyleLanguage` in the build options.
 */
export class StyleLanguage implements vscode.Disposable {
  private static readonly CONFIG_FILES = ['angular.json', 'project.json'];
  private static readonly SETTING = /"inlineStyleLanguage"\s*:\s*"(css|scss|sass|less)"/;
  private readonly byFolder = new Map<string, Promise<string | undefined>>();
  private readonly subscriptions: vscode.Disposable[] = [];

  constructor() {
    const watcher = vscode.workspace.createFileSystemWatcher('**/{angular,project}.json');
    const reset = () => this.byFolder.clear();
    this.subscriptions.push(
      watcher,
      watcher.onDidChange(reset),
      watcher.onDidCreate(reset),
      watcher.onDidDelete(reset),
    );
  }

  /** File extension to give the styles tab of a component in `source`. */
  async extensionFor(source: vscode.Uri): Promise<string> {
    if (isReactFile(source.path)) {
      // styled-components and Emotion blocks are nested CSS, which SCSS describes best.
      return 'scss';
    }
    const setting = vscode.workspace.getConfiguration('edit3', source).get<string>('styleLanguage', 'auto');
    if (setting !== 'auto') {
      return setting;
    }
    return (await this.fromBuildConfig(parentOf(source))) ?? 'css';
  }

  /** Walks up from `folder` to the workspace root looking for the nearest build configuration. */
  private fromBuildConfig(folder: vscode.Uri): Promise<string | undefined> {
    const key = folder.toString();
    let result = this.byFolder.get(key);
    if (!result) {
      result = this.lookUp(folder);
      this.byFolder.set(key, result);
    }
    return result;
  }

  private async lookUp(folder: vscode.Uri): Promise<string | undefined> {
    for (const name of StyleLanguage.CONFIG_FILES) {
      try {
        const bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(folder, name));
        const match = StyleLanguage.SETTING.exec(new TextDecoder().decode(bytes));
        if (match) {
          return match[1];
        }
      } catch {
        // Not there, or not readable. Keep looking further up.
      }
    }
    const root = vscode.workspace.getWorkspaceFolder(folder);
    const parent = parentOf(folder);
    if (!root || root.uri.toString() === folder.toString() || parent.path === folder.path) {
      return undefined;
    }
    return this.fromBuildConfig(parent);
  }

  dispose(): void {
    vscode.Disposable.from(...this.subscriptions).dispose();
  }
}

function parentOf(uri: vscode.Uri): vscode.Uri {
  return vscode.Uri.joinPath(uri, '..');
}
