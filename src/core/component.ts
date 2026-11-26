/**
 * Finds the components of a source file and the regions of source that get their own tabs.
 *
 * Angular (`.ts`): `@Component({...})` decorators, with their `template` and `styles` strings.
 * React (`.tsx`, `.jsx`): function, arrow and class components, with the JSX they return, plus
 * the styled-components / Emotion blocks of the file (``styled.x`...` ``, ``css`...` ``,
 * ``keyframes`...` ``, ``createGlobalStyle`...` ``).
 *
 * This uses the TypeScript parser rather than regular expressions because the offsets it returns
 * are used to edit the user's source file. The parser also keeps producing a tree while the file
 * is syntactically broken, which is the normal state of a file somebody is typing in.
 *
 * Nothing in this file touches the VS Code API.
 */
import * as ts from 'typescript';
import { decode, Projection } from './projection';

export type PartKind = 'template' | 'markup' | 'styles';
export type Framework = 'angular' | 'react';

/** Order in which a component's tabs open. */
export const PART_KINDS: readonly PartKind[] = ['template', 'markup', 'styles'];

/** One region of source shown in a tab. */
export interface LiteralPart {
  kind: PartKind;
  /** Offset of the region (for strings, of the opening delimiter). */
  start: number;
  /** Offset just past the region. */
  end: number;
  /** Source text from `start` to `end`. */
  literal: string;
  /** `string`: a string or template literal. `raw`: source code shown as it is (JSX). */
  mode: 'string' | 'raw';
  /** `${...}` substitutions, as `[start, end)` pairs relative to `start`. */
  holes: readonly (readonly [number, number])[];
  /** The region is a styled block, where `#{...}` typed in the tab becomes a substitution. */
  interpolation: boolean;
  /** Header line shown above the region when a tab holds several, e.g. `.Button`. */
  header?: string;
  /** Indentation of the line holding the property or declaration. */
  propertyIndent: string;
  /** One indentation level, if it can be told from the surrounding code. */
  indentUnit: string | undefined;
}

/** A part that exists but cannot be shown. */
export interface UnsupportedPart {
  kind: PartKind;
  start: number;
  reason: string;
}

export interface ComponentInfo {
  /** Position among the components of the file. Index 0 is the file's main component. */
  index: number;
  framework: Framework;
  className: string | undefined;
  /** Offset where the component's declaration (or decorator) starts. */
  anchor: number;
  /** Each present kind has at least one region. */
  template?: LiteralPart[];
  markup?: LiteralPart[];
  styles?: LiteralPart[];
  unsupported: UnsupportedPart[];
}

export function partKinds(component: ComponentInfo): PartKind[] {
  return PART_KINDS.filter(kind => component[kind]?.length);
}

export function decodePart(part: LiteralPart): Projection {
  return decode(part.literal, { raw: part.mode === 'raw', holes: part.holes, interpolation: part.interpolation });
}

export function isReactFile(fileName: string): boolean {
  return /\.[jt]sx$/i.test(fileName);
}

/** Cheap test that avoids parsing files that cannot contain a component. */
export function mayContainComponent(source: string, fileName = 'component.ts'): boolean {
  return isReactFile(fileName) ? source.includes('<') || source.includes('`') : source.includes('@Component');
}

export function parseComponents(source: string, fileName = 'component.ts'): ComponentInfo[] {
  if (!mayContainComponent(source, fileName)) {
    return [];
  }
  return isReactFile(fileName) ? parseReact(source, fileName) : parseAngular(source, fileName);
}

// ---------------------------------------------------------------------------------------------
// Angular
// ---------------------------------------------------------------------------------------------

function parseAngular(source: string, fileName: string): ComponentInfo[] {
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const components: ComponentInfo[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      for (const decorator of ts.getDecorators(node) ?? []) {
        const metadata = componentMetadata(decorator);
        if (metadata) {
          components.push(readAngular(source, sourceFile, decorator, metadata, node.name?.text, components.length));
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return components;
}

/** Returns the object literal passed to `@Component(...)`, if this decorator is one. */
function componentMetadata(decorator: ts.Decorator): ts.ObjectLiteralExpression | undefined {
  const call = decorator.expression;
  if (!ts.isCallExpression(call)) {
    return undefined;
  }
  const callee = call.expression;
  const name = ts.isIdentifier(callee)
    ? callee.text
    : ts.isPropertyAccessExpression(callee)
      ? callee.name.text
      : undefined;
  if (name !== 'Component') {
    return undefined;
  }
  const argument = call.arguments[0];
  return argument && ts.isObjectLiteralExpression(argument) ? argument : undefined;
}

function readAngular(
  source: string,
  sourceFile: ts.SourceFile,
  decorator: ts.Decorator,
  metadata: ts.ObjectLiteralExpression,
  className: string | undefined,
  index: number,
): ComponentInfo {
  const info: ComponentInfo = {
    index,
    framework: 'angular',
    className,
    anchor: decorator.getStart(sourceFile),
    unsupported: [],
  };

  for (const property of metadata.properties) {
    if (!ts.isPropertyAssignment(property)) {
      continue;
    }
    const key = propertyName(property.name);
    if (key !== 'template' && key !== 'styles') {
      continue;
    }
    const propertyStart = property.getStart(sourceFile);
    let value = unwrap(property.initializer);

    if (key === 'styles' && ts.isArrayLiteralExpression(value)) {
      // `styles: ['...']` is the older spelling. The first entry is the one that gets a tab.
      if (value.elements.length === 0) {
        info.unsupported.push({ kind: key, start: propertyStart, reason: 'the styles array is empty' });
        continue;
      }
      value = unwrap(value.elements[0]);
    }

    if (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) {
      const start = value.getStart(sourceFile);
      const end = value.getEnd();
      const literal = source.slice(start, end);
      if (value.isUnterminated || literal.length < 2 || literal[0] !== literal[literal.length - 1]) {
        // An unterminated literal, which the parser reports while someone is mid-edit.
        info.unsupported.push({ kind: key, start: propertyStart, reason: 'the string is not terminated' });
        continue;
      }
      const propertyIndent = indentBefore(source, propertyStart);
      const decoratorIndent = indentBefore(source, info.anchor);
      info[key] = [
        {
          kind: key,
          start,
          end,
          literal,
          mode: 'string',
          holes: [],
          interpolation: false,
          propertyIndent,
          indentUnit:
            propertyIndent.length > decoratorIndent.length && propertyIndent.startsWith(decoratorIndent)
              ? propertyIndent.slice(decoratorIndent.length)
              : undefined,
        },
      ];
    } else if (ts.isTemplateExpression(value)) {
      info.unsupported.push({ kind: key, start: propertyStart, reason: 'it uses ${...} interpolation' });
    } else {
      info.unsupported.push({ kind: key, start: propertyStart, reason: 'it is not a string literal' });
    }
  }
  return info;
}

// ---------------------------------------------------------------------------------------------
// React
// ---------------------------------------------------------------------------------------------

type StyleKind = 'styled' | 'css' | 'keyframes' | 'global';

const STYLE_TAGS: Record<string, StyleKind> = {
  css: 'css',
  keyframes: 'keyframes',
  createGlobalStyle: 'global',
  injectGlobal: 'global',
};

interface ReactCandidate {
  name: string;
  anchor: number;
  jsx: ts.Expression;
  exported: 'default' | 'named' | undefined;
}

function parseReact(source: string, fileName: string): ComponentInfo[] {
  const scriptKind = /\.jsx$/i.test(fileName) ? ts.ScriptKind.JSX : ts.ScriptKind.TSX;
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKind);
  const candidates: ReactCandidate[] = [];
  const styles: LiteralPart[] = [];
  const styleProblems: UnsupportedPart[] = [];
  const headers = new Set<string>();
  let anonymous = 0;

  const consider = (name: string, fn: ts.Node, declaration: ts.Node) => {
    const jsx = jsxOf(fn);
    if (!jsx) {
      return;
    }
    const statement = ts.isVariableDeclaration(declaration) ? declaration.parent.parent : declaration;
    candidates.push({
      name,
      anchor: statement.getStart(sourceFile),
      jsx,
      exported: exportKind(statement, name, sourceFile),
    });
  };

  const addStyle = (node: ts.TaggedTemplateExpression, kind: StyleKind) => {
    const template = node.template;
    const start = template.getStart(sourceFile);
    const end = template.getEnd();
    const literal = source.slice(start, end);
    const holes: [number, number][] = [];
    if (ts.isTemplateExpression(template)) {
      let open = template.head.getEnd() - 2;
      for (const span of template.templateSpans) {
        holes.push([open - start, span.literal.getStart(sourceFile) + 1 - start]);
        open = span.literal.getEnd() - 2;
      }
    }
    const tail = ts.isTemplateExpression(template)
      ? template.templateSpans[template.templateSpans.length - 1]?.literal
      : template;
    if (!tail || tail.isUnterminated || literal.length < 2 || literal[literal.length - 1] !== '`') {
      styleProblems.push({ kind: 'styles', start, reason: 'a styled block is not terminated' });
      return;
    }
    let textOnly = literal;
    for (let k = holes.length - 1; k >= 0; k--) {
      textOnly = textOnly.slice(0, holes[k][0]) + textOnly.slice(holes[k][1]);
    }
    if (textOnly.includes('#{')) {
      styleProblems.push({
        kind: 'styles',
        start,
        reason: 'a styled block contains "#{", which the tab uses to show ${...}',
      });
      return;
    }

    const declaration =
      ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name) ? node.parent : undefined;
    const name = declaration ? (declaration.name as ts.Identifier).text : `css${++anonymous}`;
    const base = kind === 'keyframes' ? `@keyframes ${name}` : kind === 'global' ? `@layer ${name}` : `.${name}`;
    let header = base;
    for (let n = 2; headers.has(header); n++) {
      header = `${base}-${n}`;
    }
    headers.add(header);
    const line = declaration ? declaration.parent.parent : node;
    styles.push({
      kind: 'styles',
      start,
      end,
      literal,
      mode: 'string',
      holes,
      interpolation: true,
      header,
      propertyIndent: indentBefore(source, line.getStart(sourceFile)),
      indentUnit: undefined,
    });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name && isComponentName(node.name.text) && node.body) {
      consider(node.name.text, node, node);
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      isComponentName(node.name.text) &&
      node.initializer &&
      ts.isVariableDeclarationList(node.parent) &&
      ts.isVariableStatement(node.parent.parent)
    ) {
      const fn = functionOf(node.initializer);
      if (fn) {
        consider(node.name.text, fn, node);
      }
    } else if (ts.isClassDeclaration(node) && node.name && isComponentName(node.name.text)) {
      const render = node.members.find(
        member => ts.isMethodDeclaration(member) && member.body && member.name.getText(sourceFile) === 'render',
      );
      if (render) {
        consider(node.name.text, render, node);
      }
    }
    if (ts.isTaggedTemplateExpression(node)) {
      const kind = styleKind(node.tag);
      if (kind) {
        addStyle(node, kind);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  // The file's main component comes first: the default export, else the first export, else the
  // first component. It is the one that carries the file's styles.
  const defaultIndex = candidates.findIndex(c => c.exported === 'default');
  const namedIndex = candidates.findIndex(c => c.exported === 'named');
  const main = defaultIndex !== -1 ? defaultIndex : Math.max(0, namedIndex);
  const ordered = candidates.length ? [candidates[main], ...candidates.filter((_, k) => k !== main)] : [];

  const components: ComponentInfo[] = ordered.map((candidate, index) => {
    const start = candidate.jsx.getStart(sourceFile);
    const end = candidate.jsx.getEnd();
    return {
      index,
      framework: 'react',
      className: candidate.name,
      anchor: candidate.anchor,
      markup: [
        {
          kind: 'markup',
          start,
          end,
          literal: source.slice(start, end),
          mode: 'raw',
          holes: [],
          interpolation: false,
          propertyIndent: indentBefore(source, start),
          indentUnit: undefined,
        },
      ],
      unsupported: [],
    };
  });

  if (styles.length || styleProblems.length) {
    if (components.length === 0) {
      // A file of styled blocks only still gets its styles tab.
      components.push({
        index: 0,
        framework: 'react',
        className: undefined,
        anchor: styles[0]?.start ?? styleProblems[0].start,
        unsupported: [],
      });
    }
    if (styles.length) {
      components[0].styles = styles;
    }
    components[0].unsupported.push(...styleProblems);
  }
  return components;
}

function isComponentName(name: string): boolean {
  return /^[A-Z]/.test(name);
}

/** The function behind `() => ...`, `function () {}`, or a wrapper such as `memo(...)` or `forwardRef(...)`. */
function functionOf(expression: ts.Expression): ts.FunctionLikeDeclaration | undefined {
  const value = unwrap(expression);
  if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) {
    return value;
  }
  if (ts.isCallExpression(value)) {
    for (const argument of value.arguments) {
      const inner = functionOf(argument);
      if (inner) {
        return inner;
      }
    }
  }
  return undefined;
}

/** The JSX a component returns: its expression body, or its last `return <...>` at function level. */
function jsxOf(fn: ts.Node): ts.Expression | undefined {
  if (ts.isArrowFunction(fn) && !ts.isBlock(fn.body)) {
    const body = unwrapJsx(fn.body);
    return isJsx(body) ? body : undefined;
  }
  const body = (fn as ts.FunctionLikeDeclaration).body;
  if (!body || !ts.isBlock(body)) {
    return undefined;
  }
  let found: ts.Expression | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node) || ts.isClassLike(node)) {
      return; // Returns in nested functions belong to them.
    }
    if (ts.isReturnStatement(node) && node.expression) {
      const value = unwrapJsx(node.expression);
      if (isJsx(value)) {
        found = value;
      }
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(body, visit);
  return found;
}

function isJsx(node: ts.Node): node is ts.JsxElement | ts.JsxSelfClosingElement | ts.JsxFragment {
  return ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node);
}

function unwrapJsx(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}

function styleKind(tag: ts.Expression): StyleKind | undefined {
  if (ts.isIdentifier(tag)) {
    return STYLE_TAGS[tag.text];
  }
  let current: ts.Expression = tag;
  while (ts.isPropertyAccessExpression(current) || ts.isCallExpression(current)) {
    current = current.expression;
  }
  return ts.isIdentifier(current) && current.text === 'styled' ? 'styled' : undefined;
}

function exportKind(statement: ts.Node, name: string, sourceFile: ts.SourceFile): ReactCandidate['exported'] {
  const modifiers = ts.canHaveModifiers(statement) ? (ts.getModifiers(statement) ?? []) : [];
  if (modifiers.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) {
    return modifiers.some(m => m.kind === ts.SyntaxKind.DefaultKeyword) ? 'default' : 'named';
  }
  for (const other of sourceFile.statements) {
    if (ts.isExportAssignment(other) && !other.isExportEquals) {
      const target = unwrap(other.expression);
      if (ts.isIdentifier(target) && target.text === name) {
        return 'default';
      }
      if (ts.isCallExpression(target) && target.arguments.some(a => ts.isIdentifier(a) && a.text === name)) {
        return 'default';
      }
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// shared
// ---------------------------------------------------------------------------------------------

/** Leading whitespace of the line that contains `offset`, up to `offset`. */
function indentBefore(source: string, offset: number): string {
  const lineStart = source.lastIndexOf('\n', offset - 1) + 1;
  return /^[ \t]*/.exec(source.slice(lineStart, offset))![0];
}

function propertyName(name: ts.PropertyName): string | undefined {
  return ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)
    ? name.text
    : undefined;
}

/** Looks through parentheses, `as` casts, `satisfies` and non-null assertions. */
function unwrap(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}
