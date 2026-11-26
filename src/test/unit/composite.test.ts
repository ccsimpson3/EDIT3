import * as assert from 'node:assert/strict';
import { decodePart, parseComponents } from '../../core/component';
import { Composite } from '../../core/composite';
import { decode, encode, findHoles } from '../../core/projection';

const SOURCE = [
  'const A = styled.div`',
  '  color: red;',
  '  margin: ${p => p.m}px;',
  '`;',
  'const B = styled.span``;',
  'export const C = () => <A />;',
  '',
].join('\n');

function view(): Composite {
  const [c] = parseComponents(SOURCE, 'c.tsx');
  return new Composite(c.styles!.map(part => ({ start: part.start, header: part.header, projection: decodePart(part) })));
}

suite('interpolation holes', () => {
  test('round-trip a styled block byte for byte', () => {
    const literal = '`\n  color: ${p => p.c};\n  ${mixin}\n  b: ${({ a }) => (a ? `x${a}` : "}")};\n`';
    const holes: [number, number][] = [];
    for (let i = literal.indexOf('${'); i !== -1; i = literal.indexOf('${', i + 1)) {
      if (literal.lastIndexOf('`x', i) === i - 2) {
        continue; // the nested template's own ${a}
      }
      let depth = 0;
      let j = i + 1;
      for (; j < literal.length; j++) {
        if (literal[j] === '{') depth++;
        if (literal[j] === '}' && --depth === 0) break;
      }
      holes.push([i, j + 1]);
    }
    const projection = decode(literal, { holes, interpolation: true });
    assert.equal(projection.text, 'color: #{p => p.c};\n#{mixin}\nb: #{({ a }) => (a ? `x${a}` : "}")};');
    const back = encode(projection.text, projection.layout, { eol: '\n', propertyIndent: '', indentUnit: '  ' });
    assert.equal(back.literal, literal);
  });

  test('new #{...} typed in the tab becomes a substitution; ${ stays text', () => {
    const layout = decode('`\n  a: 1;\n`', { interpolation: true }).layout;
    const result = encode('a: #{x};\nb: ${y};', layout, { eol: '\n', propertyIndent: '', indentUnit: '  ' });
    assert.equal(result.literal, '`\n  a: ${x};\n  b: \\${y};\n`');
  });

  test('findHoles respects nesting and quotes', () => {
    const text = 'a #{f({ b: "}" })} c #{g} d #{unclosed';
    assert.deepEqual(
      findHoles(text).map(([s, e]) => text.slice(s, e)),
      ['#{f({ b: "}" })}', '#{g}'],
    );
  });
});

suite('raw regions', () => {
  test('dedent JSX and put the indentation back', () => {
    const literal = '<div>\n      <b>{x}</b>\n    </div>';
    const projection = decode(literal, { raw: true });
    assert.equal(projection.text, '<div>\n  <b>{x}</b>\n</div>');
    const ctx = { eol: '\n' as const, propertyIndent: '    ', indentUnit: '  ' };
    assert.equal(encode(projection.text, projection.layout, ctx).literal, literal);
    assert.equal(
      encode('<div>\n  <b>{`a\\`b`}</b>\n</div>', projection.layout, ctx).literal,
      '<div>\n      <b>{`a\\`b`}</b>\n    </div>',
    );
  });

  test('a one-line region that grows lines gets the declaration indent', () => {
    const projection = decode('<b />', { raw: true });
    const ctx = { eol: '\n' as const, propertyIndent: '  ', indentUnit: '  ' };
    assert.equal(encode('<b>\n  x\n</b>', projection.layout, ctx).literal, '<b>\n      x\n    </b>');
  });
});

suite('Composite', () => {
  test('wraps each block under its header', () => {
    assert.equal(view().text, '.A {\n  color: red;\n  margin: #{p => p.m}px;\n}\n\n.B {\n}');
  });

  test('maps tab offsets into the source and back', () => {
    const v = view();
    const inTab = v.text.indexOf('red');
    const inSource = v.toSource(inTab);
    assert.equal(SOURCE.slice(inSource, inSource + 3), 'red');
    assert.equal(v.toVirtual(inSource), inTab);
    const expr = v.text.indexOf('p.m');
    assert.equal(SOURCE.slice(v.toSource(expr), v.toSource(expr) + 3), 'p.m');
    assert.equal(v.toVirtual(SOURCE.indexOf('export')), undefined);
    for (let offset = 0; offset <= v.text.length; offset++) {
      const back = v.toVirtual(v.toSource(offset));
      assert.ok(back !== undefined, `offset ${offset}`);
    }
  });

  test('splits an edited tab back into blocks', () => {
    const v = view();
    assert.deepEqual(v.split(v.text), ['color: red;\nmargin: #{p => p.m}px;', '']);
    assert.deepEqual(v.split('.A {\n  color: blue;\n}\n.B {\n  x: 1;\n}\n\n'), ['color: blue;', 'x: 1;']);
    assert.equal(v.split('.A {\n  color: blue;\n}\n'), undefined, 'missing block');
    assert.equal(v.split('.Renamed {\n}\n.B {\n}'), undefined, 'changed header');
    assert.equal(v.split('.A {\n}\n.B {\n}\nextra'), undefined, 'text after the last block');
  });

  test('a single bare region is shown as it is', () => {
    const projection = decode('`\n    <p></p>\n  `');
    const v = new Composite([{ start: 10, projection }]);
    assert.equal(v.text, '<p></p>');
    assert.deepEqual(v.split('<a></a>'), ['<a></a>']);
    assert.equal(v.toSource(0), 10 + projection.map[0]);
  });
});
