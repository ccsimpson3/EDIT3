/**
 * Projection between a TypeScript string literal and the text shown in a virtual tab.
 *
 * The literal is what sits in the .ts file, delimiters included:
 *
 *     `
 *         <h2>{{ title }}</h2>
 *       `
 *
 * The virtual text is what an external template file would contain:
 *
 *     <h2>{{ title }}</h2>
 *
 * Going from literal to text ("decode") undoes JavaScript escapes and strips the indentation the
 * literal has only because it lives inside a decorator. Going back ("encode") re-applies both.
 * Each direction also produces an offset map, which is what lets a cursor position in the
 * virtual tab be translated to the matching position in the .ts file and back.
 *
 * Nothing in this file touches the VS Code API.
 */

export type Quote = '`' | "'" | '"';

export interface Layout {
  /** `''` marks a raw region (JSX): no delimiters and no escapes. */
  quote: Quote | '';
  /** The literal opens with a line break, so its first content line is indented like the rest. */
  lead: boolean;
  /** The closing delimiter sits on a line of its own. */
  trail: boolean;
  /** Indentation removed from every content line. `undefined` when the literal had no line to measure. */
  indent: string | undefined;
  /** Whitespace between the final line break and the closing delimiter. */
  closingIndent: string;
  /** `#{...}` in the text stands for a `${...}` substitution in the literal. */
  interpolation: boolean;
}

export interface DecodeOptions {
  /** The text is source code, not a string literal: no delimiters, no escapes. */
  raw?: boolean;
  /**
   * `${...}` substitutions in a template literal, as `[start, end)` index pairs into the literal
   * covering `${` through `}`. They are shown as `#{...}` with the expression copied verbatim.
   */
  holes?: readonly (readonly [number, number])[];
  /** Treat `#{...}` in the text as substitutions when encoding (styled-components blocks). */
  interpolation?: boolean;
}

export interface EncodeContext {
  /** Line ending used by the .ts document. */
  eol: '\n' | '\r\n';
  /** Indentation of the line that holds the `template:` / `styles:` property. */
  propertyIndent: string;
  /** One indentation level in the .ts document. */
  indentUnit: string;
}

export interface Projection {
  /** Literal source text, delimiters included. */
  readonly literal: string;
  /** Virtual text. Line breaks are always `\n`. */
  readonly text: string;
  /**
   * `map[i]` is the index in `literal` where virtual character `i` starts.
   * `map[text.length]` is the index just past the last content character.
   * The map never decreases.
   */
  readonly map: readonly number[];
  readonly layout: Layout;
}

/** Collapses `\r\n` and lone `\r` to `\n`, which is the form every virtual text is kept in. */
export function normalizeEol(text: string): string {
  return text.indexOf('\r') === -1 ? text : text.replace(/\r\n?/g, '\n');
}

// ---------------------------------------------------------------------------------------------
// decode: literal -> virtual text
// ---------------------------------------------------------------------------------------------

export function decode(literal: string, options: DecodeOptions = {}): Projection {
  const raw = options.raw === true;
  const quote = (raw ? '' : literal[0]) as Quote | '';
  const end = raw ? literal.length : literal.length - 1; // index of the closing delimiter
  const holes = options.holes ?? [];
  let nextHole = 0;

  // 1. Undo escapes. `src[i]` remembers where cooked character i came from.
  let cooked = '';
  const src: number[] = [];
  let i = raw ? 0 : 1;
  while (i < end) {
    const hole = holes[nextHole];
    if (hole && i === hole[0]) {
      // `${expr}` becomes `#{expr}`; the expression is code and is copied as it is.
      cooked += '#{';
      src.push(i, i + 1);
      for (let j = hole[0] + 2; j < hole[1] - 1; j++) {
        if (literal[j] === '\r') {
          if (literal[j + 1] === '\n') {
            continue;
          }
          cooked += '\n';
        } else {
          cooked += literal[j];
        }
        src.push(j);
      }
      cooked += '}';
      src.push(hole[1] - 1);
      i = hole[1];
      nextHole++;
      continue;
    }
    const ch = literal[i];
    if (!raw && ch === '\\') {
      const escape = readEscape(literal, i, end);
      for (let k = 0; k < escape.value.length; k++) {
        src.push(i);
      }
      cooked += escape.value;
      i += escape.length;
    } else if (ch === '\r') {
      // A raw line break inside a template literal. JavaScript cooks CRLF and CR to LF.
      cooked += '\n';
      src.push(i);
      i += literal[i + 1] === '\n' && i + 1 < end ? 2 : 1;
    } else {
      cooked += ch;
      src.push(i);
      i++;
    }
  }
  src.push(end);

  // `\r` can still be present if the source spelled it as an escape. The virtual text must not
  // contain it, because the editor would turn it into a line break behind our back.
  if (cooked.indexOf('\r') !== -1) {
    let cleaned = '';
    const cleanedSrc: number[] = [];
    for (let k = 0; k < cooked.length; k++) {
      if (cooked[k] === '\r') {
        if (cooked[k + 1] === '\n') {
          continue;
        }
        cleaned += '\n';
      } else {
        cleaned += cooked[k];
      }
      cleanedSrc.push(src[k]);
    }
    cleanedSrc.push(end);
    cooked = cleaned;
    src.length = 0;
    src.push(...cleanedSrc);
  }

  // 2. Work out which leading and trailing whitespace is layout rather than content.
  let bodyStart = 0;
  let bodyEnd = cooked.length;
  let lead = false;
  let trail = false;
  let closingIndent = '';
  if (quote === '`') {
    const leadMatch = /^[ \t]*\n/.exec(cooked);
    if (leadMatch) {
      lead = true;
      bodyStart = leadMatch[0].length;
    }
    const rest = cooked.slice(bodyStart);
    const trailMatch = /\n[ \t]*$/.exec(rest);
    if (trailMatch) {
      trail = true;
      bodyEnd = bodyStart + trailMatch.index;
      closingIndent = trailMatch[0].slice(1);
    } else if (lead && /^[ \t]*$/.test(rest)) {
      // An empty literal that only holds the line break before the closing delimiter.
      trail = true;
      bodyEnd = bodyStart;
      closingIndent = rest;
    }
  }

  // 3. The shared indentation of the content lines.
  const lines = cooked.slice(bodyStart, bodyEnd).split('\n');
  const firstIndented = lead ? 0 : 1;
  let indent: string | undefined;
  for (let k = firstIndented; k < lines.length; k++) {
    if (isBlank(lines[k])) {
      continue;
    }
    const whitespace = /^[ \t]*/.exec(lines[k])![0];
    indent = indent === undefined ? whitespace : commonPrefix(indent, whitespace);
  }

  // 4. Emit the virtual text, dropping that indentation, and build the offset map.
  let text = '';
  const map: number[] = [];
  let c = bodyStart;
  for (let k = 0; k < lines.length; k++) {
    const line = lines[k];
    let skip = 0;
    if (k >= firstIndented && indent) {
      if (line.startsWith(indent)) {
        skip = indent.length;
      } else if (isBlank(line)) {
        skip = line.length;
      }
    }
    for (let j = skip; j < line.length; j++) {
      map.push(src[c + j]);
    }
    text += line.slice(skip);
    c += line.length;
    if (k < lines.length - 1) {
      map.push(src[c]);
      text += '\n';
      c++;
    }
  }
  map.push(src[bodyEnd]);

  return {
    literal,
    text,
    map,
    layout: { quote, lead, trail, indent, closingIndent, interpolation: options.interpolation ?? holes.length > 0 },
  };
}

function readEscape(literal: string, at: number, end: number): { value: string; length: number } {
  if (at + 1 >= end) {
    return { value: '\\', length: 1 };
  }
  const next = literal[at + 1];
  switch (next) {
    case 'n':
      return { value: '\n', length: 2 };
    case 'r':
      return { value: '\r', length: 2 };
    case 't':
      return { value: '\t', length: 2 };
    case 'b':
      return { value: '\b', length: 2 };
    case 'f':
      return { value: '\f', length: 2 };
    case 'v':
      return { value: '\v', length: 2 };
    case '0':
      if (!/[0-9]/.test(literal[at + 2] ?? '') || at + 2 >= end) {
        return { value: '\0', length: 2 };
      }
      break;
    case 'x': {
      const hex = literal.slice(at + 2, Math.min(at + 4, end));
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        return { value: String.fromCharCode(parseInt(hex, 16)), length: 4 };
      }
      break;
    }
    case 'u': {
      if (literal[at + 2] === '{') {
        const close = literal.indexOf('}', at + 3);
        if (close !== -1 && close < end) {
          const hex = literal.slice(at + 3, close);
          if (/^[0-9a-fA-F]+$/.test(hex) && parseInt(hex, 16) <= 0x10ffff) {
            return { value: String.fromCodePoint(parseInt(hex, 16)), length: close - at + 1 };
          }
        }
      } else {
        const hex = literal.slice(at + 2, Math.min(at + 6, end));
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          return { value: String.fromCharCode(parseInt(hex, 16)), length: 6 };
        }
      }
      break;
    }
    case '\r':
      // Line continuation: backslash followed by a line break produces nothing.
      return { value: '', length: literal[at + 2] === '\n' && at + 2 < end ? 3 : 2 };
    case '\n':
    case '\u2028':
    case '\u2029':
      return { value: '', length: 2 };
  }
  // `\\`, `` \` ``, `\$`, `\'`, `\"` and every other identity escape.
  return { value: next, length: 2 };
}

// ---------------------------------------------------------------------------------------------
// encode: virtual text -> literal
// ---------------------------------------------------------------------------------------------

/**
 * Builds the literal for `text`, reusing the shape (`layout`) of the literal it replaces.
 * `text` must already be normalized with {@link normalizeEol}.
 *
 * The result is always a valid literal: every backslash, delimiter and `${` in `text` is escaped.
 */
export function encode(text: string, layout: Layout, context: EncodeContext): Projection {
  if (layout.quote === '') {
    return encodeRaw(text, layout, context);
  }
  const lines = text.split('\n');
  let { quote, lead, trail, indent, closingIndent } = layout;
  const interpolation = layout.interpolation && quote === '`';

  if (lines.length > 1 && (quote !== '`' || (!lead && !trail && indent === undefined))) {
    // A one-line literal just became multi-line. Give it the conventional block shape.
    quote = '`';
    lead = true;
    trail = true;
    indent = context.propertyIndent + context.indentUnit;
    closingIndent = context.propertyIndent;
  }
  if (indent === undefined) {
    indent = (trail ? closingIndent : context.propertyIndent) + context.indentUnit;
  }
  const resolved: Layout = { quote, lead, trail, indent, closingIndent, interpolation: layout.interpolation };
  const holes = interpolation ? findHoles(text) : [];
  let hole = 0;

  let literal: string = quote;
  const map: number[] = [];
  if (lead) {
    literal += context.eol;
  }

  if (text === '' && lead && trail) {
    // Keep an empty block literal at one line break instead of growing a blank line.
    map.push(literal.length);
    literal += closingIndent + quote;
    return { literal, text, map, layout: resolved };
  }

  let lineStart = 0;
  for (let k = 0; k < lines.length; k++) {
    const line = lines[k];
    if (k > 0) {
      map.push(literal.length);
      literal += context.eol;
    }
    if (line !== '' && (k > 0 || lead)) {
      literal += indent;
    }
    for (let j = 0; j < line.length; j++) {
      const at = lineStart + j;
      while (holes[hole] && holes[hole][1] <= at) {
        hole++;
      }
      map.push(literal.length);
      if (holes[hole] && at >= holes[hole][0]) {
        // Inside a substitution: code, copied verbatim, with `#{` turned back into `${`.
        literal += at === holes[hole][0] ? '$' : line[j];
      } else {
        literal += escapeChar(line[j], line[j + 1], quote);
      }
    }
    lineStart += line.length + 1;
  }
  map.push(literal.length);
  if (trail) {
    literal += context.eol + closingIndent;
  }
  literal += quote;
  return { literal, text, map, layout: resolved };
}

function encodeRaw(text: string, layout: Layout, context: EncodeContext): Projection {
  const indent = layout.indent ?? context.propertyIndent + context.indentUnit;
  const lines = text.split('\n');
  let literal = '';
  const map: number[] = [];
  for (let k = 0; k < lines.length; k++) {
    const line = lines[k];
    if (k > 0) {
      map.push(literal.length);
      literal += context.eol;
      if (line !== '') {
        literal += indent;
      }
    }
    for (let j = 0; j < line.length; j++) {
      map.push(literal.length);
      literal += line[j];
    }
  }
  map.push(literal.length);
  return { literal, text, map, layout: { ...layout, indent } };
}

/**
 * Finds `#{...}` substitutions in a text, as `[start, end)` pairs. Braces inside quoted strings
 * do not count. An unclosed `#{` ends the search; it and the rest stay plain text.
 */
export function findHoles(text: string): [number, number][] {
  const holes: [number, number][] = [];
  let i = text.indexOf('#{');
  while (i !== -1) {
    let depth = 1;
    let j = i + 2;
    let quote: string | undefined;
    for (; j < text.length && depth > 0; j++) {
      const ch = text[j];
      if (quote) {
        if (ch === '\\') {
          j++;
        } else if (ch === quote) {
          quote = undefined;
        }
      } else if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
      }
    }
    if (depth !== 0) {
      break;
    }
    holes.push([i, j]);
    i = text.indexOf('#{', j);
  }
  return holes;
}

function escapeChar(ch: string, next: string | undefined, quote: Quote): string {
  if (ch === '\\') {
    return '\\\\';
  }
  if (ch === quote) {
    return '\\' + ch;
  }
  if (ch === '$' && next === '{' && quote === '`') {
    return '\\$';
  }
  const code = ch.charCodeAt(0);
  if (code >= 0x20 && code !== 0x7f) {
    return ch;
  }
  switch (ch) {
    case '\t':
      return ch;
    case '\b':
      return '\\b';
    case '\f':
      return '\\f';
    case '\v':
      return '\\v';
    case '\0':
      return next !== undefined && /[0-9]/.test(next) ? '\\x00' : '\\0';
    default:
      return '\\x' + code.toString(16).padStart(2, '0');
  }
}

// ---------------------------------------------------------------------------------------------
// offsets and positions
// ---------------------------------------------------------------------------------------------

/** Index in the literal for an offset in the virtual text. */
export function toLiteralOffset(projection: Projection, virtualOffset: number): number {
  const clamped = Math.max(0, Math.min(virtualOffset, projection.text.length));
  return projection.map[clamped];
}

/**
 * Offset in the virtual text for an index in the literal. Indexes that fall in stripped
 * indentation or inside an escape sequence snap forward to the next virtual character.
 */
export function toVirtualOffset(projection: Projection, literalOffset: number): number {
  const map = projection.map;
  let low = 0;
  let high = map.length - 1;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (map[mid] < literalOffset) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low;
}

export interface LinePosition {
  line: number;
  character: number;
}

/** Line/character lookups over `\n`-separated text. */
export class LineIndex {
  private readonly starts: number[] = [0];
  private readonly length: number;

  constructor(text: string) {
    this.length = text.length;
    for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) {
      this.starts.push(i + 1);
    }
  }

  offsetAt(position: LinePosition): number {
    if (position.line < 0) {
      return 0;
    }
    if (position.line >= this.starts.length) {
      return this.length;
    }
    const start = this.starts[position.line];
    const lineEnd = position.line + 1 < this.starts.length ? this.starts[position.line + 1] - 1 : this.length;
    return Math.max(start, Math.min(start + position.character, lineEnd));
  }

  positionAt(offset: number): LinePosition {
    const clamped = Math.max(0, Math.min(offset, this.length));
    let low = 0;
    let high = this.starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (this.starts[mid] <= clamped) {
        low = mid;
      } else {
        high = mid - 1;
      }
    }
    return { line: low, character: clamped - this.starts[low] };
  }
}

// ---------------------------------------------------------------------------------------------
// diffing
// ---------------------------------------------------------------------------------------------

export interface TextChange {
  /** Start of the replaced span in the old text. */
  start: number;
  /** End (exclusive) of the replaced span in the old text. */
  end: number;
  /** Replacement. */
  text: string;
}

/**
 * The smallest single replacement that turns `before` into `after`: everything outside the
 * common prefix and suffix. Small edits keep the undo history, cursors and the language
 * server's incremental sync cheap. Never splits a `\r\n` pair or a surrogate pair.
 */
export function minimalChange(before: string, after: string): TextChange {
  const max = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < max && before.charCodeAt(prefix) === after.charCodeAt(prefix)) {
    prefix++;
  }
  while (prefix > 0 && splitsPair(before, prefix)) {
    prefix--;
  }
  let suffix = 0;
  while (
    suffix < max - prefix &&
    before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)
  ) {
    suffix++;
  }
  while (suffix > 0 && splitsPair(before, before.length - suffix)) {
    suffix--;
  }
  return { start: prefix, end: before.length - suffix, text: after.slice(prefix, after.length - suffix) };
}

/** True when index `at` falls between `\r` and `\n`, or between the halves of a surrogate pair. */
function splitsPair(text: string, at: number): boolean {
  if (at <= 0 || at >= text.length) {
    return false;
  }
  const previous = text.charCodeAt(at - 1);
  const current = text.charCodeAt(at);
  if (previous === 0x0d && current === 0x0a) {
    return true;
  }
  return previous >= 0xd800 && previous <= 0xdbff && current >= 0xdc00 && current <= 0xdfff;
}

function isBlank(line: string): boolean {
  return /^[ \t]*$/.test(line);
}

function commonPrefix(a: string, b: string): string {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) {
    i++;
  }
  return a.slice(0, i);
}
