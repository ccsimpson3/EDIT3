/**
 * One tab can show several regions of the source. A React file's styles tab holds every styled
 * block of the file, each wrapped in a header line so the editor reads it as SCSS:
 *
 *     .Wrapper {
 *       padding: 1rem;
 *       color: #{p => p.color};
 *     }
 *
 *     @keyframes fade {
 *       from { opacity: 0; }
 *     }
 *
 * The header and the closing brace are generated; the lines between them are the block. A tab
 * with a single region and no header (every Angular tab, a React markup tab) is just that region.
 *
 * Offsets here are absolute offsets in the source document. Nothing in this file touches the
 * VS Code API.
 */
import { Projection, toVirtualOffset } from './projection';

export interface CompositeSection {
  /** Offset of the region's literal in the source document. */
  start: number;
  /** Header line without the trailing ` {`, or `undefined` for a bare region. */
  header?: string;
  projection: Projection;
}

const BODY_INDENT = '  ';

export class Composite {
  readonly text: string;
  /** Source offset for every tab offset, `text.length + 1` entries. */
  private readonly sourceAt: number[];
  /** Per section, tab offset for every offset of its own text. */
  private readonly tabAt: number[][];

  constructor(readonly sections: readonly CompositeSection[]) {
    if (sections.length === 1 && sections[0].header === undefined) {
      const { start, projection } = sections[0];
      this.text = projection.text;
      this.sourceAt = projection.map.map(offset => start + offset);
      this.tabAt = [projection.map.map((_, index) => index)];
      return;
    }

    let text = '';
    const sourceAt: number[] = [];
    const tabAt: number[][] = [];
    const emit = (chars: string, source: number) => {
      text += chars;
      for (let k = 0; k < chars.length; k++) {
        sourceAt.push(source);
      }
    };

    sections.forEach((section, index) => {
      const { start, projection } = section;
      const sourceOf = (offset: number) => start + projection.map[offset];
      const body = projection.text;
      if (index > 0) {
        emit('\n\n', sourceOf(0));
      }
      emit(`${section.header ?? ''} {\n`, sourceOf(0));
      const own: number[] = [];
      let atLineStart = true;
      for (let j = 0; j < body.length; j++) {
        if (atLineStart && body[j] !== '\n') {
          emit(BODY_INDENT, sourceOf(j));
        }
        own.push(text.length);
        emit(body[j], sourceOf(j));
        atLineStart = body[j] === '\n';
      }
      own.push(text.length);
      tabAt.push(own);
      if (body.length > 0) {
        emit('\n', sourceOf(body.length));
      }
      emit('}', sourceOf(body.length));
    });
    const last = sections[sections.length - 1];
    sourceAt.push(last ? last.start + last.projection.map[last.projection.text.length] : 0);

    this.text = text;
    this.sourceAt = sourceAt;
    this.tabAt = tabAt;
  }

  /** Source offset for a tab offset. Generated characters map to the edge of their region. */
  toSource(offset: number): number {
    return this.sourceAt[Math.max(0, Math.min(offset, this.text.length))];
  }

  /** Tab offset for a source offset, or `undefined` if it lies outside every region. */
  toVirtual(sourceOffset: number): number | undefined {
    for (let k = 0; k < this.sections.length; k++) {
      const { start, projection } = this.sections[k];
      const relative = sourceOffset - start;
      if (relative >= 0 && relative <= projection.literal.length) {
        return this.tabAt[k][toVirtualOffset(projection, relative)];
      }
    }
    return undefined;
  }

  /**
   * Splits an edited tab back into the text of each region. Returns `undefined` when the header
   * lines no longer match the regions in order, since the edit can then not be attributed.
   */
  split(text: string): string[] | undefined {
    if (this.sections.length === 1 && this.sections[0].header === undefined) {
      return [text];
    }
    const lines = text.split('\n');
    const result: string[] = [];
    let i = 0;
    const skipBlank = () => {
      while (i < lines.length && lines[i].trim() === '') {
        i++;
      }
    };
    for (const section of this.sections) {
      skipBlank();
      if (i >= lines.length || lines[i].trimEnd() !== `${section.header ?? ''} {`) {
        return undefined;
      }
      i++;
      const body: string[] = [];
      while (i < lines.length && lines[i].trimEnd() !== '}') {
        body.push(dedent(lines[i]));
        i++;
      }
      if (i >= lines.length) {
        return undefined;
      }
      i++;
      result.push(body.length === 1 && body[0] === '' ? '' : body.join('\n'));
    }
    skipBlank();
    return i === lines.length ? result : undefined;
  }
}

function dedent(line: string): string {
  if (line.startsWith(BODY_INDENT)) {
    return line.slice(BODY_INDENT.length);
  }
  if (line.startsWith('\t')) {
    return line.slice(1);
  }
  return line.startsWith(' ') ? line.slice(1) : line;
}
