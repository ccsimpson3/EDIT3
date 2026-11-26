# Changelog

## 0.3.0

- React support for `.tsx` and `.jsx`: a markup tab for the JSX a component returns, with TypeScript completions, navigation and errors forwarded from the real file, and a styles tab holding the file's styled-components / Emotion blocks as SCSS, with `${...}` shown and edited as `#{...}`.
- Renamed to Edit3. Settings, commands and the virtual file scheme now use the `edit3` prefix.

## 0.2.0

- Template and styles tabs open automatically next to a component's `.ts` file and close with it (`edit3.autoOpen`).
- The editor title button now appears for any `.ts` file with an inline component, including Angular 20 style names without the `.component` suffix.

## 0.1.0

First version: template and styles tabs with two-way sync, saving, Angular feature forwarding, CodeLens and the Component Parts view.
