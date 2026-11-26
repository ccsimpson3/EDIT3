import * as vscode from 'vscode';
import { partKinds } from './core/component';
import { SyncEngine } from './sync';
import { parsePartUri, parseSourceFolderUri, partFileName, StyleLanguage } from './uris';

/**
 * Serves the parts of a component as files of the `edit3` scheme. Because this is a real
 * file system as far as the editor is concerned, the documents are editable, can be saved, show
 * the usual modified marker and get their language from their file extension.
 *
 * Nothing is stored here. Reads come from the live source document and writes go back into it.
 */
export class PartFileSystem implements vscode.FileSystemProvider {
  readonly onDidChangeFile: vscode.Event<vscode.FileChangeEvent[]>;

  constructor(
    private readonly engine: SyncEngine,
    private readonly styleLanguage: StyleLanguage,
  ) {
    this.onDidChangeFile = engine.onDidChangeFile;
  }

  watch(): vscode.Disposable {
    // Changes are pushed by the sync engine whenever the source moves; there is nothing to poll.
    return new vscode.Disposable(() => undefined);
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    if (parsePartUri(uri)) {
      const bytes = toBytes(uri, await this.engine.read(uri));
      return { type: vscode.FileType.File, ctime: 0, mtime: this.engine.mtime(uri), size: bytes.byteLength };
    }
    // The level above a part is the .ts file itself, presented as a folder.
    const source = parseSourceFolderUri(uri);
    if (source) {
      try {
        const stat = await vscode.workspace.fs.stat(source);
        return { type: vscode.FileType.Directory, ctime: stat.ctime, mtime: stat.mtime, size: 0 };
      } catch {
        // Fall through to "not found".
      }
    }
    throw vscode.FileSystemError.FileNotFound(uri);
  }

  async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
    const source = parseSourceFolderUri(uri);
    if (!source) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    let document: vscode.TextDocument;
    try {
      document = await vscode.workspace.openTextDocument(source);
    } catch {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    const styleExtension = await this.styleLanguage.extensionFor(source);
    const entries: [string, vscode.FileType][] = [];
    for (const component of this.engine.components(document)) {
      for (const kind of partKinds(component)) {
        entries.push([partFileName(source, component, kind, styleExtension), vscode.FileType.File]);
      }
    }
    return entries;
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    return toBytes(uri, await this.engine.read(uri));
  }

  writeFile(uri: vscode.Uri, content: Uint8Array): Promise<void> {
    return this.engine.write(uri, content);
  }

  createDirectory(uri: vscode.Uri): never {
    throw vscode.FileSystemError.NoPermissions(uri);
  }

  delete(uri: vscode.Uri): never {
    throw vscode.FileSystemError.NoPermissions(uri);
  }

  rename(oldUri: vscode.Uri): never {
    throw vscode.FileSystemError.NoPermissions(oldUri);
  }
}

const UTF8_BOM = [0xef, 0xbb, 0xbf];

/**
 * Parts are always exchanged as UTF-8. If the user's settings would make the editor read the
 * bytes as something else, a byte order mark pins the encoding. The mark is added only then,
 * because it shows up in the status bar as "UTF-8 with BOM".
 */
function toBytes(uri: vscode.Uri, text: string): Uint8Array {
  const encoded = new TextEncoder().encode(text);
  const files = vscode.workspace.getConfiguration('files', uri);
  if (files.get<string>('encoding', 'utf8') === 'utf8' && !files.get<boolean>('autoGuessEncoding', false)) {
    return encoded;
  }
  const bytes = new Uint8Array(encoded.byteLength + UTF8_BOM.length);
  bytes.set(UTF8_BOM);
  bytes.set(encoded, UTF8_BOM.length);
  return bytes;
}
