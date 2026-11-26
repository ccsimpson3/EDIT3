import * as assert from 'node:assert/strict';
import * as ts from 'typescript';
import {
  decode,
  encode,
  EncodeContext,
  LineIndex,
  minimalChange,
  normalizeEol,
  toLiteralOffset,
  toVirtualOffset,
} from '../../core/projection';

const context: EncodeContext = { eol: '\n', propertyIndent: '  ', indentUnit: '  ' };

/** Evaluates a literal the way JavaScript would, so tests can check the real string value. */
function valueOf(literal: string): string {
  const file = ts.createSourceFile('x.ts', `const x = ${literal};`, ts.ScriptTarget.Latest, false);
  const statement = file.statements[0] as ts.VariableStatement;
  const initializer = statement.declarationList.declarations[0].initializer!;
  assert.ok(
    ts.isStringLiteral(initializer) || ts.isNoSubstitutionTemplateLiteral(initializer),
    `not a plain string literal: ${literal}`,
  );
  assert.equal(initializer.getEnd(), `const x = ${literal}`.length, `literal ends early: ${literal}`);
  return normalizeEol(initializer.text);
}

suite('decode', () => {
  test('strips the layout of a block template', () => {
    const literal = '`\n    <div>\n      <b>{{ title }}</b>\n    </div>\n  `';
    const projection = decode(literal);
    assert.equal(projection.text, '<div>\n  <b>{{ title }}</b>\n</div>');
    assert.deepEqual(projection.layout, {
      quote: '`',
      lead: true,
      trail: true,
      indent: '    ',
      closingIndent: '  ',
      interpolation: false,
    });
  });

  test('leaves a one-line literal alone', () => {
    assert.equal(decode("'<p>hi</p>'").text, '<p>hi</p>');
    assert.equal(decode('"<p>hi</p>"').text, '<p>hi</p>');
    assert.equal(decode('`<p>hi</p>`').text, '<p>hi</p>');
  });

  test('handles a first line that starts right after the backtick', () => {
    const projection = decode('`<ul>\n      <li>a</li>\n    </ul>`');
    assert.equal(projection.text, '<ul>\n  <li>a</li>\n</ul>');
    assert.equal(projection.layout.lead, false);
    assert.equal(projection.layout.trail, false);
    assert.equal(projection.layout.indent, '    ');
  });

  test('cooks escapes', () => {
    assert.equal(decode('`a \\` b \\${c} \\\\d`').text, 'a ` b ${c} \\d');
    assert.equal(decode("'it\\'s'").text, "it's");
    assert.equal(decode("'a\\tb\\u0041\\x42\\u{1F600}'").text, 'a\tbAB\u{1F600}');
    assert.equal(decode("'line1\\nline2'").text, 'line1\nline2');
  });

  test('treats CRLF as one line break', () => {
    const projection = decode('`\r\n    <a></a>\r\n    <b></b>\r\n  `');
    assert.equal(projection.text, '<a></a>\n<b></b>');
  });

  test('never leaves a carriage return in the virtual text', () => {
    assert.equal(decode("'a\\r\\nb\\rc'").text, 'a\nb\nc');
  });

  test('keeps blank lines and deeper indentation', () => {
    const projection = decode('`\n    <a>\n\n        deep\n    </a>\n  `');
    assert.equal(projection.text, '<a>\n\n    deep\n</a>');
  });

  test('handles empty literals', () => {
    assert.equal(decode('``').text, '');
    assert.equal(decode("''").text, '');
    const block = decode('`\n  `');
    assert.equal(block.text, '');
    assert.equal(block.layout.lead && block.layout.trail, true);
    assert.equal(block.layout.closingIndent, '  ');
  });

  test('agrees with JavaScript on the value of one-line literals', () => {
    for (const literal of ['`a\\`b`', "'q\\'q'", '"d\\"d"', '`\\${x}`', '`back\\\\slash`', "'\\0'", "'\\x41\\u0042'"]) {
      assert.equal(decode(literal).text, valueOf(literal), literal);
    }
  });
});

suite('encode', () => {
  test('rebuilds a block template byte for byte', () => {
    const literal = '`\n    <div>\n      <b>{{ title }}</b>\n\n    </div>\n  `';
    const projection = decode(literal);
    assert.equal(encode(projection.text, projection.layout, context).literal, literal);
  });

  test('rebuilds CRLF literals when the document uses CRLF', () => {
    const literal = '`\r\n    <a></a>\r\n    <b></b>\r\n  `';
    const projection = decode(literal);
    assert.equal(encode(projection.text, projection.layout, { ...context, eol: '\r\n' }).literal, literal);
  });

  test('escapes what would break the literal', () => {
    const layout = decode('`x`').layout;
    assert.equal(encode('a ` b ${c} \\d $ {', layout, context).literal, '`a \\` b \\${c} \\\\d $ {`');
    assert.equal(encode("it's", decode("'x'").layout, context).literal, "'it\\'s'");
    assert.equal(encode('say "hi"', decode('"x"').layout, context).literal, '"say \\"hi\\""');
  });

  test('turns a one-line literal into a block when it grows a second line', () => {
    const result = encode('<p>\n  hi\n</p>', decode("'<p>hi</p>'").layout, context);
    assert.equal(result.literal, '`\n    <p>\n      hi\n    </p>\n  `');
    assert.equal(decode(result.literal).text, '<p>\n  hi\n</p>');
  });

  test('keeps an empty block literal at one line break', () => {
    const block = decode('`\n  `');
    assert.equal(encode('', block.layout, context).literal, '`\n  `');
    assert.equal(encode('<a></a>', block.layout, context).literal, '`\n    <a></a>\n  `');
  });

  test('does not indent empty lines', () => {
    const layout = decode('`\n    x\n  `').layout;
    assert.equal(encode('a\n\nb', layout, context).literal, '`\n    a\n\n    b\n  `');
  });

  test('always produces a literal whose value is the text', () => {
    const samples = [
      '',
      'plain',
      'tick ` and ${interp} and \\ backslash',
      'ends with backslash \\',
      '\\` \\${ \\\\',
      "quotes ' and \"",
      'tab\there',
      'control \b\f\v\0 chars \x01\x7f',
      'nul before digit \x005',
      'emoji \u{1F600} done',
      'two\nlines',
      '\nleading blank line',
      'trailing newline\n',
      '  indented\n    more\n  back',
      'a\n\n\nb',
      '$',
      '${',
      '`',
    ];
    const layouts = ['`x`', "'x'", '"x"', '`\n    x\n  `', '`x\n    y`', '`\n  `', '`\n    x`'].map(
      literal => decode(literal).layout,
    );
    for (const text of samples) {
      for (const layout of layouts) {
        for (const eol of ['\n', '\r\n'] as const) {
          const result = encode(text, layout, { ...context, eol });
          const label = JSON.stringify({ text, layout, eol });
          // The JavaScript value keeps the layout whitespace, so compare through decode's eyes
          // only after checking the literal parses as exactly one string.
          valueOf(result.literal);
          assert.equal(result.text, text, label);
          checkMap(result.literal, result.text, result.map, label);
        }
      }
    }
  });

  test('round-trips through decode when the text has no layout-like edges', () => {
    const layouts = ['`x`', "'x'", '`\n    x\n  `', '`x\n    y`'].map(literal => decode(literal).layout);
    for (const text of ['<a></a>', '<a>\n  <b></b>\n</a>', 'x ` ${y} \\ z', 'a\n\nb\n  c']) {
      for (const layout of layouts) {
        const encoded = encode(text, layout, context);
        const decoded = decode(encoded.literal);
        assert.equal(decoded.text, text, JSON.stringify({ text, layout }));
        assert.deepEqual(decoded.map, encoded.map, JSON.stringify({ text, layout }));
      }
    }
  });
});

/** Every virtual character must sit at its mapped index once the escape there is cooked. */
function checkMap(literal: string, text: string, map: readonly number[], label: string): void {
  assert.equal(map.length, text.length + 1, `map length: ${label}`);
  for (let i = 1; i < map.length; i++) {
    assert.ok(map[i] >= map[i - 1], `map must not decrease: ${label}`);
  }
  for (let i = 0; i < text.length; i++) {
    const at = map[i];
    const raw = literal[at];
    if (text[i] === '\n') {
      assert.ok(raw === '\n' || raw === '\r', `line break at ${i}: ${label}`);
    } else if (raw !== '\\') {
      assert.equal(raw, text[i], `character ${i}: ${label}`);
    }
  }
}

suite('offset maps', () => {
  test('map virtual offsets into the literal and back', () => {
    const literal = '`\n    <div>\n      <b>x</b>\n    </div>\n  `';
    const projection = decode(literal);
    checkMap(literal, projection.text, projection.map, 'block');
    for (let offset = 0; offset <= projection.text.length; offset++) {
      const inLiteral = toLiteralOffset(projection, offset);
      assert.equal(toVirtualOffset(projection, inLiteral), offset, `offset ${offset}`);
    }
    // The `<` of `<b>`.
    const virtual = projection.text.indexOf('<b>');
    assert.equal(literal.slice(toLiteralOffset(projection, virtual)).startsWith('<b>'), true);
  });

  test('snap positions inside stripped indentation to the next character', () => {
    const literal = '`\n    <a></a>\n  `';
    const projection = decode(literal);
    assert.equal(toVirtualOffset(projection, 0), 0);
    assert.equal(toVirtualOffset(projection, 3), 0);
    assert.equal(toVirtualOffset(projection, literal.length), projection.text.length);
  });

  test('account for escapes', () => {
    const literal = '`a\\`b\\${c}`';
    const projection = decode(literal);
    assert.equal(projection.text, 'a`b${c}');
    checkMap(literal, projection.text, projection.map, 'escapes');
    assert.equal(toLiteralOffset(projection, 2), literal.indexOf('b'));
    assert.equal(toVirtualOffset(projection, literal.indexOf('c')), projection.text.indexOf('c'));
  });
});

suite('LineIndex', () => {
  test('converts both ways', () => {
    const index = new LineIndex('ab\n\ncde');
    assert.deepEqual(index.positionAt(0), { line: 0, character: 0 });
    assert.deepEqual(index.positionAt(2), { line: 0, character: 2 });
    assert.deepEqual(index.positionAt(3), { line: 1, character: 0 });
    assert.deepEqual(index.positionAt(4), { line: 2, character: 0 });
    assert.deepEqual(index.positionAt(7), { line: 2, character: 3 });
    assert.deepEqual(index.positionAt(99), { line: 2, character: 3 });
    for (let offset = 0; offset <= 7; offset++) {
      assert.equal(index.offsetAt(index.positionAt(offset)), offset);
    }
    assert.equal(index.offsetAt({ line: 0, character: 99 }), 2);
    assert.equal(index.offsetAt({ line: 9, character: 0 }), 7);
  });
});

suite('minimalChange', () => {
  function apply(before: string, after: string): string {
    const change = minimalChange(before, after);
    return before.slice(0, change.start) + change.text + before.slice(change.end);
  }

  test('finds the changed middle', () => {
    assert.deepEqual(minimalChange('hello world', 'hello brave world'), { start: 6, end: 6, text: 'brave ' });
    assert.deepEqual(minimalChange('abc', 'abc'), { start: 3, end: 3, text: '' });
    assert.deepEqual(minimalChange('abcd', 'ad'), { start: 1, end: 3, text: '' });
  });

  test('always reproduces the target', () => {
    const samples = ['', 'a', 'aa', 'aaa', 'abc', 'abcabc', 'a\r\nb', 'a\r\n\r\nb', 'x\u{1F600}y', 'x\u{1F601}y'];
    for (const before of samples) {
      for (const after of samples) {
        assert.equal(apply(before, after), after, JSON.stringify({ before, after }));
      }
    }
  });

  test('does not split a CRLF pair or a surrogate pair', () => {
    const crlf = minimalChange('a\r\nb', 'a\rb');
    assert.notEqual(crlf.start, 2);
    const emoji = minimalChange('x\u{1F600}y', 'x\u{1F601}y');
    assert.equal(emoji.start, 1);
    assert.equal(emoji.end, 3);
  });
});
