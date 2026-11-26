# Contributing

This is the developer guide. `README.md` is the Marketplace listing.

## Building and running

```bash
npm install
npm run build
```

Press F5 in VS Code to start an Extension Development Host with the fixture workspace and open `src/app/card.component.ts`. Its `.html` and `.scss` tabs open next to it automatically. Any `.tsx` component you add there behaves the same way.

To install it in your own editor: `npm run package`, then **Extensions → … → Install from VSIX**.

## React

**Markup tab.** The JSX of the component's last top-level `return` (or its arrow-function body), with the indentation it has inside the function removed. Function, arrow, `memo(...)`, `forwardRef(...)` and class components are recognised; the file's default export, else its first export, is the main component and opens with the file. Completions, hover, go to definition, references, rename, signature help, quick fixes and TypeScript errors in this tab all come from the real `.tsx` file, so local variables, props and hooks are known.

**Styles tab.** Every styled block in the file (`` styled.x`...` ``, `` styled(X)`...` ``, `` css`...` ``, `` keyframes`...` ``, `` createGlobalStyle`...` ``), shown as SCSS with one header per block:

```scss
@keyframes fade {
  from { opacity: 0; }
}

.Wrapper {
  padding: 1rem;
  color: #{p => p.tone};
}
```

The header lines (`.Wrapper {`, `@keyframes fade {`, `@layer GlobalStyle {` for global styles) are generated from the variable names and must stay as they are; if one is changed or removed, edits stop flowing until it is restored. `${...}` substitutions appear as `#{...}` with the code inside fully editable, and typing a new `#{...}` creates a new substitution. Blocks not assigned to a variable are named `.css1`, `.css2`, and so on.

## Angular

| | HTML tab | Styles tab |
|---|---|---|
| Syntax highlighting, formatting, Emmet, tag auto-close, CSS completions | built-in HTML support | built-in CSS/SCSS/Less support |
| Angular completions, hover, go to definition, references, rename, quick fixes, template errors | forwarded to the Angular Language Service through the `.ts` file | – |

Install the official **Angular Language Service** extension for the Angular features. Without it the template tab still works as a plain HTML editor.

## Ways to open the tabs

- **Automatically.** Opening a `.ts`, `.tsx` or `.jsx` file with a component opens its tabs right after it, in the background, so the source file stays in front. Closing the source tab closes them again unless they have unsaved changes. A tab you close yourself stays closed until the source file is reopened. Turn this off with `edit3.autoOpen`. Test, story and declaration files are skipped.
- **CodeLens** above each component: *Open in tabs*, *Template* or *Markup*, *Styles*.
- **Editor title button** on any file that holds a component, and *Go to Component Source* on the virtual tabs.
- **Component Parts** view in the Explorer, which lists the active component as its three files.
- **Command palette**: `Edit3: Open Component in Tabs`, `Open Template / Markup`, `Open Styles`, `Go to Component Source`.

## Settings

| Setting | Default | |
|---|---|---|
| `edit3.autoOpen` | `true` | Open and close the template and styles tabs together with the component's `.ts` tab. |
| `edit3.styleLanguage` | `auto` | Angular only. `auto` reads `inlineStyleLanguage` from the nearest `angular.json` / `project.json`; otherwise `css`, `scss`, `sass` or `less`. |
| `edit3.codeLens` | `true` | Show the links above `@Component`. |
| `edit3.forwardLanguageFeatures` | `true` | Forward Angular features into the HTML tab. |
| `edit3.saveTabsWithSource` | `true` | Clear the modified marker on the tabs when the `.ts` file is saved. |

## How it works

`src/core/` has no VS Code dependency and is covered by unit tests.

- `component.ts` finds Angular `@Component` decorators and React components and styled blocks with the TypeScript parser (bundled TypeScript 6, because TypeScript 7 ships no JavaScript API). The parser keeps working while the file is half typed.
- `projection.ts` converts between a source region and the tab text. It strips and restores indentation, cooks and re-escapes string escapes, shows `${...}` as `#{...}`, copies JSX verbatim, handles CRLF files, and keeps a per-character offset map so positions translate both ways.
- `composite.ts` lays several regions out in one tab under header lines, and splits an edited tab back into regions.

The editor side:

- `fileSystem.ts` registers the `edit3:` scheme. A part's URI is the source path used as a folder, so `edit3:/app/Card.tsx/Card.markup.tsx` is editable, saveable, and gets its language from its extension.
- `sync.ts` mirrors changes in both directions. All work for one `.ts` file runs in a single queue, edits are minimal diffs so undo and cursors behave, and a clean tab is reloaded rather than edited so it never shows as modified for changes it did not make.
- `forwarding.ts` translates each request in a template or markup tab to the matching position in the source file, asks the editor what that file's providers answer, and maps the result back. Suggestions the tab already gets on its own are filtered out so nothing shows twice. Errors in mirrored regions are copied onto the tabs.

## Limits

- Angular templates built with `${...}` interpolation, or from a constant, have no tab. The CodeLens is hidden and the commands say why.
- With `styles: [...]` only the first entry gets a tab.
- React: only the last top-level `return` of a component gets a tab; early returns stay in the `.tsx`. CSS Modules, Tailwind and separate stylesheet files have nothing to split out. A styled block that already contains the text `#{` is skipped.
- Completions that would add an import elsewhere in the source file arrive without that edit; the import is offered as a quick fix instead.
- Virtual files cannot appear inside a real folder in the Explorer, which is why the Component Parts view exists.
- Desktop VS Code only. The extension does not run in vscode.dev.

## Tests

```bash
npm run test:unit          # core logic, plain Node
npm run test:integration   # drives the extension in a real editor
```

The integration tests download VS Code stable by default. Set `VSCODE_TEST_EXECUTABLE` to an installed VS Code or VSCodium binary to use that instead. On a headless Linux machine run them under `xvfb-run -a`.
