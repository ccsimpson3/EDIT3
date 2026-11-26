import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import type { Api } from '../../extension';

const COMPONENT = `import { Component } from '@angular/core';

@Component({
  selector: 'app-card',
  template: \`
    <div class="card">
      <h2>{{ title }}</h2>
    </div>
  \`,
  styles: \`
    .card {
      padding: 1rem;
    }
  \`,
})
export class CardComponent {
  title = 'Hello';
}
`;

let api: Api;
let counter = 0;
const created: vscode.Uri[] = [];

/** Writes a fresh component file into the fixture workspace and opens it. */
async function makeComponent(content = COMPONENT): Promise<vscode.TextDocument> {
  const folder = vscode.workspace.workspaceFolders![0].uri;
  const uri = vscode.Uri.joinPath(folder, 'src', 'app', `t${++counter}.component.ts`);
  await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(content));
  created.push(uri);
  return vscode.workspace.openTextDocument(uri);
}

async function openPart(source: vscode.TextDocument, kind: 'template' | 'markup' | 'styles', index = 0) {
  const uri = await api.partUri(source.uri, index, kind);
  assert.ok(uri, `no ${kind} uri`);
  const editor = await vscode.window.showTextDocument(uri, { preview: false });
  await api.engine.whenIdle();
  return editor;
}

/** Polls until `check` passes, so tests do not depend on exact event timing. */
async function eventually(check: () => void | Promise<void>, timeout = 5000): Promise<void> {
  const until = Date.now() + timeout;
  for (;;) {
    try {
      await check();
      return;
    } catch (error) {
      if (Date.now() > until) {
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
}

async function replaceAll(document: vscode.TextDocument, text: string): Promise<void> {
  const edit = new vscode.WorkspaceEdit();
  edit.replace(document.uri, new vscode.Range(0, 0, document.lineCount, 0), text);
  assert.ok(await vscode.workspace.applyEdit(edit));
}

async function insert(document: vscode.TextDocument, position: vscode.Position, text: string): Promise<void> {
  const edit = new vscode.WorkspaceEdit();
  edit.insert(document.uri, position, text);
  assert.ok(await vscode.workspace.applyEdit(edit));
}

suite('Edit3', () => {
  suiteSetup(async () => {
    const extension = vscode.extensions.getExtension<Api>('CharlesSimpsonIII.edit3');
    assert.ok(extension, 'extension not found');
    api = await extension.activate();
  });

  teardown(async () => {
    await api.engine.whenIdle();
    // Revert the .ts files first; their tabs follow through the mirroring.
    const dirty = vscode.workspace.textDocuments.filter(d => d.isDirty).sort(d => (d.uri.scheme === 'file' ? -1 : 1));
    for (const document of dirty) {
      if (document.isDirty && !document.isClosed) {
        await vscode.window.showTextDocument(document);
        await vscode.commands.executeCommand('workbench.action.files.revert');
        await api.engine.whenIdle();
      }
    }
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  suiteTeardown(async () => {
    for (const uri of created) {
      await vscode.workspace.fs.delete(uri).then(undefined, () => undefined);
    }
  });

  test('shows the template as plain HTML in an html document', async () => {
    const source = await makeComponent();
    const editor = await openPart(source, 'template');
    assert.equal(editor.document.languageId, 'html');
    assert.equal(editor.document.getText(), '<div class="card">\n  <h2>{{ title }}</h2>\n</div>');
    assert.equal(editor.document.isDirty, false);
    assert.match(editor.document.uri.path, /t\d+\.component\.ts\/t\d+\.component\.html$/);
  });

  test('names the styles tab after inlineStyleLanguage from angular.json', async () => {
    const source = await makeComponent();
    const editor = await openPart(source, 'styles');
    assert.equal(editor.document.languageId, 'scss');
    assert.equal(editor.document.getText(), '.card {\n  padding: 1rem;\n}');
  });

  test('typing in the tab edits the literal, with escaping and indentation', async () => {
    const source = await makeComponent();
    const tab = (await openPart(source, 'template')).document;
    await insert(tab, new vscode.Position(1, 22), '\n  <p>`${raw}` \\ ok</p>');
    await api.engine.whenIdle();
    assert.ok(
      source.getText().includes(
        '      <h2>{{ title }}</h2>\n      <p>\\`\\${raw}\\` \\\\ ok</p>\n    </div>',
      ),
      source.getText(),
    );
    assert.equal(tab.isDirty, true);
    assert.equal(source.isDirty, true);
  });

  test('editing the literal updates a clean tab without marking it modified', async () => {
    const source = await makeComponent();
    const tab = (await openPart(source, 'template')).document;
    const at = source.positionAt(source.getText().indexOf('<h2>'));
    await insert(source, at, '<hr />');
    await eventually(() => assert.equal(tab.getText(), '<div class="card">\n  <hr /><h2>{{ title }}</h2>\n</div>'));
    assert.equal(tab.isDirty, false);
  });

  test('editing the literal updates a tab that has unsaved changes', async () => {
    const source = await makeComponent();
    const tab = (await openPart(source, 'template')).document;
    await insert(tab, new vscode.Position(0, 0), '<!-- a -->');
    await api.engine.whenIdle();
    const at = source.positionAt(source.getText().indexOf('<h2>'));
    await insert(source, at, '<hr />');
    await eventually(() =>
      assert.equal(tab.getText(), '<!-- a --><div class="card">\n  <hr /><h2>{{ title }}</h2>\n</div>'),
    );
  });

  test('template and styles tabs stay in step when both are edited', async () => {
    const source = await makeComponent();
    const template = (await openPart(source, 'template')).document;
    const styles = (await openPart(source, 'styles')).document;
    await insert(template, new vscode.Position(0, 0), '<section>\n');
    await insert(styles, new vscode.Position(0, 0), 'section { margin: 0; }\n');
    await api.engine.whenIdle();
    const text = source.getText();
    assert.ok(text.includes('template: `\n    <section>\n    <div class="card">'), text);
    assert.ok(text.includes('styles: `\n    section { margin: 0; }\n    .card {'), text);
  });

  test('saving the tab saves the .ts file and leaves both clean', async () => {
    const source = await makeComponent();
    const tab = (await openPart(source, 'template')).document;
    await insert(tab, new vscode.Position(0, 0), 'Intro ');
    await api.engine.whenIdle();
    assert.ok(await tab.save());
    await api.engine.whenIdle();
    assert.equal(tab.isDirty, false);
    assert.equal(source.isDirty, false);
    const onDisk = new TextDecoder().decode(await vscode.workspace.fs.readFile(source.uri));
    assert.ok(onDisk.includes('    Intro <div class="card">'), onDisk);
  });

  test('saving the .ts file also clears the modified marker on its tabs', async () => {
    const source = await makeComponent();
    const tab = (await openPart(source, 'template')).document;
    await insert(tab, new vscode.Position(0, 0), 'Intro ');
    await api.engine.whenIdle();
    assert.ok(await source.save());
    await eventually(() => assert.equal(tab.isDirty, false));
  });

  test('a one-line template grows into a block literal', async () => {
    const source = await makeComponent(
      "import { Component } from '@angular/core';\n\n@Component({\n  selector: 'x',\n  template: '<p>hi</p>',\n})\nexport class X {}\n",
    );
    const tab = (await openPart(source, 'template')).document;
    await replaceAll(tab, "<p>\n  it's\n</p>");
    await api.engine.whenIdle();
    assert.ok(source.getText().includes("  template: `\n    <p>\n      it's\n    </p>\n  `,"), source.getText());
  });

  test('a second component in the file gets its own tab name', async () => {
    const source = await makeComponent(
      COMPONENT + "\n@Component({ selector: 'y', template: '<b>y</b>' })\nexport class Other {}\n",
    );
    const uri = await api.partUri(source.uri, 1, 'template');
    assert.match(uri!.path, /\.component\.Other\.html$/);
    const tab = (await openPart(source, 'template', 1)).document;
    assert.equal(tab.getText(), '<b>y</b>');
  });

  test('the built-in HTML completions work in the tab', async () => {
    const source = await makeComponent();
    const tab = (await openPart(source, 'template')).document;
    await insert(tab, new vscode.Position(2, 6), '\n<');
    await api.engine.whenIdle();
    const list = await vscode.commands.executeCommand<vscode.CompletionList>(
      'vscode.executeCompletionItemProvider',
      tab.uri,
      new vscode.Position(3, 1),
    );
    const labels = list.items.map(item => (typeof item.label === 'string' ? item.label : item.label.label));
    assert.ok(labels.includes('span'), labels.slice(0, 20).join(', '));
  });

  test('forwards completions from the .ts providers and maps their ranges back', async () => {
    const source = await makeComponent();
    const titleOffset = source.getText().indexOf('title }}');
    const provider = vscode.languages.registerCompletionItemProvider(
      { pattern: source.uri.fsPath },
      {
        provideCompletionItems(document, position) {
          const offset = document.offsetAt(position);
          if (offset < titleOffset || offset > titleOffset + 5) {
            return [];
          }
          const item = new vscode.CompletionItem('titleFromAngular');
          item.range = new vscode.Range(document.positionAt(titleOffset), document.positionAt(titleOffset + 5));
          return [item];
        },
      },
    );
    try {
      const tab = (await openPart(source, 'template')).document;
      const list = await vscode.commands.executeCommand<vscode.CompletionList>(
        'vscode.executeCompletionItemProvider',
        tab.uri,
        new vscode.Position(1, 14),
      );
      const item = list.items.find(candidate => candidate.label === 'titleFromAngular');
      assert.ok(item, 'forwarded item missing');
      const range = item.range as vscode.Range;
      assert.deepEqual(
        [range.start.line, range.start.character, range.end.line, range.end.character],
        [1, 9, 1, 14],
      );
    } finally {
      provider.dispose();
    }
  });

  test('mirrors template diagnostics from the .ts file onto the tab', async () => {
    const source = await makeComponent();
    const collection = vscode.languages.createDiagnosticCollection('fake-angular');
    try {
      const tab = (await openPart(source, 'template')).document;
      const start = source.getText().indexOf('title }}');
      collection.set(source.uri, [
        new vscode.Diagnostic(
          new vscode.Range(source.positionAt(start), source.positionAt(start + 5)),
          "Property 'title' does not exist",
        ),
        new vscode.Diagnostic(new vscode.Range(0, 0, 0, 6), 'outside the template'),
      ]);
      await eventually(() => {
        const mirrored = vscode.languages.getDiagnostics(tab.uri).filter(d => d.message.startsWith('Property'));
        assert.equal(mirrored.length, 1);
        assert.deepEqual(
          [mirrored[0].range.start.line, mirrored[0].range.start.character, mirrored[0].range.end.character],
          [1, 9, 14],
        );
        assert.equal(
          vscode.languages.getDiagnostics(tab.uri).some(d => d.message === 'outside the template'),
          false,
        );
      });
    } finally {
      collection.dispose();
    }
  });

  test('Open Component in Tabs opens the .ts, html and styles tabs', async () => {
    const source = await makeComponent();
    await vscode.commands.executeCommand('edit3.openAll', source.uri);
    await api.engine.whenIdle();
    const open = vscode.window.tabGroups.activeTabGroup.tabs
      .map(tab => (tab.input instanceof vscode.TabInputText ? tab.input.uri.path : ''))
      .map(path => path.slice(path.lastIndexOf('/') + 1));
    const base = source.uri.path.slice(source.uri.path.lastIndexOf('/') + 1).replace('.ts', '');
    assert.deepEqual(open, [`${base}.ts`, `${base}.html`, `${base}.scss`]);
  });

  test('templates with interpolation are left alone', async () => {
    const source = await makeComponent(
      "import { Component } from '@angular/core';\nconst T = 'x';\n@Component({ template: `<p>${T}</p>` })\nexport class X {}\n",
    );
    assert.equal(await api.partUri(source.uri, 0, 'template'), undefined);
  });

  // -------------------------------------------------------------------------------------------
  // automatic opening
  // -------------------------------------------------------------------------------------------

  function tabNames(): string[] {
    return vscode.window.tabGroups.activeTabGroup.tabs
      .map(tab => (tab.input instanceof vscode.TabInputText ? tab.input.uri.path : ''))
      .map(path => path.slice(path.lastIndexOf('/') + 1));
  }

  async function settle(): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, 100));
    await api.autoOpen.whenIdle();
    await api.engine.whenIdle();
  }

  test('opening a component opens its template and styles beside it', async () => {
    const source = await makeComponent();
    const base = source.uri.path.slice(source.uri.path.lastIndexOf('/') + 1).replace('.ts', '');
    await vscode.window.showTextDocument(source, { preview: false });
    await eventually(async () => {
      await settle();
      assert.deepEqual(tabNames(), [`${base}.ts`, `${base}.html`, `${base}.scss`]);
    });
    const active = vscode.window.tabGroups.activeTabGroup.activeTab?.input as vscode.TabInputText;
    assert.equal(active.uri.toString(), source.uri.toString(), 'the .ts tab should stay in front');
  });

  test('keeps the component in front when other files are already open', async () => {
    const other = await makeComponent('export const plain = 1;\n');
    await vscode.window.showTextDocument(other, { preview: false });
    const source = await makeComponent();
    const base = source.uri.path.slice(source.uri.path.lastIndexOf('/') + 1).replace('.ts', '');
    const otherName = other.uri.path.slice(other.uri.path.lastIndexOf('/') + 1);
    await vscode.window.showTextDocument(source, { preview: false });
    await eventually(async () => {
      await settle();
      assert.deepEqual(tabNames(), [otherName, `${base}.ts`, `${base}.html`, `${base}.scss`]);
    });
    const active = vscode.window.tabGroups.activeTabGroup.activeTab?.input as vscode.TabInputText;
    assert.equal(active.uri.toString(), source.uri.toString());
    assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), source.uri.toString());
  });

  test('works for files without the .component suffix and from a preview tab', async () => {
    const folder = vscode.workspace.workspaceFolders![0].uri;
    const uri = vscode.Uri.joinPath(folder, 'src', 'app', `plain${++counter}.ts`);
    await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(COMPONENT));
    created.push(uri);
    await vscode.window.showTextDocument(uri, { preview: true });
    await eventually(async () => {
      await settle();
      assert.deepEqual(tabNames(), [`plain${counter}.ts`, `plain${counter}.html`, `plain${counter}.scss`]);
    });
  });

  test('closing the component closes its untouched tabs', async () => {
    const source = await makeComponent();
    await vscode.window.showTextDocument(source, { preview: false });
    await eventually(async () => {
      await settle();
      assert.equal(tabNames().length, 3);
    });
    const tab = vscode.window.tabGroups.activeTabGroup.tabs.find(
      t => t.input instanceof vscode.TabInputText && t.input.uri.toString() === source.uri.toString(),
    )!;
    await vscode.window.tabGroups.close(tab);
    await eventually(async () => {
      await settle();
      assert.deepEqual(tabNames(), []);
    });
  });

  test('a tab the user closed is not reopened while the component stays open', async () => {
    const source = await makeComponent();
    await vscode.window.showTextDocument(source, { preview: false });
    await eventually(async () => {
      await settle();
      assert.equal(tabNames().length, 3);
    });
    const html = vscode.window.tabGroups.activeTabGroup.tabs.find(t => tabNamesOf(t).endsWith('.html'))!;
    await vscode.window.tabGroups.close(html);
    const other = await makeComponent("export const plain = 1;\n");
    await vscode.window.showTextDocument(other, { preview: false });
    await vscode.window.showTextDocument(source, { preview: false });
    await settle();
    assert.equal(tabNames().filter(name => name.endsWith('.html')).length, 0, tabNames().join(', '));
  });

  test('plain TypeScript files open nothing extra', async () => {
    const other = await makeComponent('export const plain = 1;\n');
    await vscode.window.showTextDocument(other, { preview: false });
    await settle();
    assert.equal(tabNames().length, 1);
  });

  test('can be turned off', async () => {
    const config = vscode.workspace.getConfiguration('edit3');
    await config.update('autoOpen', false, vscode.ConfigurationTarget.Workspace);
    try {
      const source = await makeComponent();
      await vscode.window.showTextDocument(source, { preview: false });
      await settle();
      assert.equal(tabNames().length, 1);
    } finally {
      await config.update('autoOpen', undefined, vscode.ConfigurationTarget.Workspace);
    }
  });

  // -------------------------------------------------------------------------------------------
  // React
  // -------------------------------------------------------------------------------------------

  const REACT = [
    "import styled, { keyframes } from 'styled-components';",
    '',
    'const fade = keyframes`',
    '  from { opacity: 0; }',
    '`;',
    '',
    'const Wrapper = styled.section<{ tone: string }>`',
    '  padding: 1rem;',
    '  color: ${p => p.tone};',
    '`;',
    '',
    'export default function Card({ title }: { title: string }) {',
    '  const subtitle = title.toUpperCase();',
    '  return (',
    '    <Wrapper tone="red">',
    '      <h2>{title}</h2>',
    '    </Wrapper>',
    '  );',
    '}',
    '',
  ].join('\n');

  async function makeReact(content = REACT): Promise<vscode.TextDocument> {
    const folder = vscode.workspace.workspaceFolders![0].uri;
    const uri = vscode.Uri.joinPath(folder, 'src', 'app', `Card${++counter}.tsx`);
    await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(content));
    created.push(uri);
    return vscode.workspace.openTextDocument(uri);
  }

  test('React: opening a .tsx opens its markup and styles tabs', async () => {
    const source = await makeReact();
    const base = `Card${counter}`;
    await vscode.window.showTextDocument(source, { preview: false });
    await eventually(async () => {
      await settle();
      assert.deepEqual(tabNames(), [`${base}.tsx`, `${base}.markup.tsx`, `${base}.styles.scss`]);
    });
    // Background tabs load their document only when shown, so open the documents directly.
    const markup = await vscode.workspace.openTextDocument((await api.partUri(source.uri, 0, 'markup'))!);
    const styles = await vscode.workspace.openTextDocument((await api.partUri(source.uri, 0, 'styles'))!);
    assert.equal(markup.languageId, 'typescriptreact');
    assert.equal(markup.getText(), '<Wrapper tone="red">\n  <h2>{title}</h2>\n</Wrapper>');
    assert.equal(styles.languageId, 'scss');
    assert.equal(
      styles.getText(),
      '@keyframes fade {\n  from { opacity: 0; }\n}\n\n.Wrapper {\n  padding: 1rem;\n  color: #{p => p.tone};\n}',
    );
  });

  test('React: editing the markup tab edits the JSX in place', async () => {
    const source = await makeReact();
    const markup = (await openPart(source, 'markup')).document;
    await insert(markup, new vscode.Position(1, 18), '\n  <p>{subtitle}</p>');
    await api.engine.whenIdle();
    assert.ok(
      source.getText().includes('      <h2>{title}</h2>\n      <p>{subtitle}</p>\n    </Wrapper>\n  );'),
      source.getText(),
    );
  });

  test('React: editing the styles tab edits the right block, including ${} code', async () => {
    const source = await makeReact();
    const styles = (await openPart(source, 'styles')).document;
    const text = styles.getText()
      .replace('padding: 1rem;', 'padding: 2rem;\n  &:hover { opacity: 0.8; }')
      .replace('#{p => p.tone}', '#{p => p.tone ?? "black"}')
      .replace('from { opacity: 0; }', 'from { opacity: 0.2; }');
    await replaceAll(styles, text);
    await api.engine.whenIdle();
    const out = source.getText();
    assert.ok(out.includes('const fade = keyframes`\n  from { opacity: 0.2; }\n`;'), out);
    assert.ok(
      out.includes('styled.section<{ tone: string }>`\n  padding: 2rem;\n  &:hover { opacity: 0.8; }\n  color: ${p => p.tone ?? "black"};\n`;'),
      out,
    );
  });

  test('React: a broken header line leaves the source alone', async () => {
    const source = await makeReact();
    const before = source.getText();
    const styles = (await openPart(source, 'styles')).document;
    await replaceAll(styles, styles.getText().replace('.Wrapper {', '.Renamed {').replace('1rem', '9rem'));
    await api.engine.whenIdle();
    assert.equal(source.getText(), before);
  });

  test('React: TypeScript completions from the .tsx reach the markup tab', async function () {
    this.timeout(60000);
    const source = await makeReact();
    await vscode.window.showTextDocument(source, { preview: false });
    const markup = (await openPart(source, 'markup')).document;
    // Inside `{title}` on the <h2> line: identifiers in scope should be offered.
    await eventually(async () => {
      const list = await vscode.commands.executeCommand<vscode.CompletionList>(
        'vscode.executeCompletionItemProvider',
        markup.uri,
        new vscode.Position(1, 7),
      );
      const labels = list.items.map(item => (typeof item.label === 'string' ? item.label : item.label.label));
      assert.ok(labels.includes('subtitle'), labels.slice(0, 30).join(', '));
    }, 45000);
  });

  test('React: TypeScript errors in the JSX show on the markup tab', async function () {
    this.timeout(60000);
    const source = await makeReact(REACT.replace('<h2>{title}</h2>', '<h2>{titel}</h2>'));
    await vscode.window.showTextDocument(source, { preview: false });
    const markup = (await openPart(source, 'markup')).document;
    await eventually(() => {
      const found = vscode.languages.getDiagnostics(markup.uri).filter(d => d.message.includes('titel'));
      assert.ok(found.length >= 1, JSON.stringify(vscode.languages.getDiagnostics(markup.uri).map(d => d.message)));
      assert.equal(found[0].range.start.line, 1);
      assert.equal(found[0].range.start.character, 7);
    }, 45000);
  });
});

function tabNamesOf(tab: vscode.Tab): string {
  return tab.input instanceof vscode.TabInputText ? tab.input.uri.path : '';
}
