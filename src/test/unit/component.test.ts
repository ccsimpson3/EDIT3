import * as assert from 'node:assert/strict';
import { decodePart, parseComponents } from '../../core/component';

const CARD = `import { Component, input } from '@angular/core';

@Component({
  selector: 'app-card',
  template: \`
    <div class="card">{{ title() }}</div>
  \`,
  styles: \`
    .card { padding: 1rem; }
  \`,
})
export class CardComponent {
  title = input('');
}
`;

suite('parseComponents', () => {
  test('finds the template and styles literals', () => {
    const [card] = parseComponents(CARD);
    assert.equal(card.className, 'CardComponent');
    assert.equal(card.index, 0);
    assert.equal(CARD.slice(card.anchor, card.anchor + 10), '@Component');
    assert.equal(card.template![0].literal, '`\n    <div class="card">{{ title() }}</div>\n  `');
    assert.equal(CARD.slice(card.template![0].start, card.template![0].end), card.template![0].literal);
    assert.equal(card.template![0].propertyIndent, '  ');
    assert.equal(card.template![0].indentUnit, '  ');
    assert.equal(card.styles![0].literal, '`\n    .card { padding: 1rem; }\n  `');
    assert.deepEqual(card.unsupported, []);
  });

  test('skips files without a component', () => {
    assert.deepEqual(parseComponents('export const x = 1;'), []);
    assert.deepEqual(parseComponents('// mentions @Component in a comment only\nexport const x = 1;'), []);
  });

  test('reads quoted strings and the array form of styles', () => {
    const source = `@Component({ template: '<p>hi</p>', styles: ['p { color: red; }'] }) class A {}`;
    const [a] = parseComponents(source);
    assert.equal(a.template![0].literal, "'<p>hi</p>'");
    assert.equal(a.styles![0].literal, "'p { color: red; }'");
  });

  test('ignores external templates and styles', () => {
    const source = `@Component({ templateUrl: './a.html', styleUrl: './a.css' }) class A {}`;
    const [a] = parseComponents(source);
    assert.equal(a.template, undefined);
    assert.equal(a.styles, undefined);
    assert.deepEqual(a.unsupported, []);
  });

  test('reports values it cannot project', () => {
    const source = [
      'const T = "<p></p>";',
      '@Component({ template: `<p>${T}</p>`, styles: [] }) class A {}',
      '@Component({ template: T }) class B {}',
    ].join('\n');
    const [a, b] = parseComponents(source);
    assert.equal(a.template, undefined);
    assert.deepEqual(
      a.unsupported.map(part => part.kind),
      ['template', 'styles'],
    );
    assert.match(a.unsupported[0].reason, /interpolation/);
    assert.equal(b.template, undefined);
    assert.match(b.unsupported[0].reason, /not a string literal/);
  });

  test('numbers several components in source order, including nested ones', () => {
    const source = `
@Component({ template: '<a></a>' }) class First {}
describe('x', () => {
  @Component({ template: '<b></b>' }) class Second {}
});
@Component({ template: '<c></c>' }) export class Third {}
`;
    const components = parseComponents(source);
    assert.deepEqual(
      components.map(component => [component.index, component.className, component.template![0].literal]),
      [
        [0, 'First', "'<a></a>'"],
        [1, 'Second', "'<b></b>'"],
        [2, 'Third', "'<c></c>'"],
      ],
    );
  });

  test('measures the indentation step, or admits it cannot', () => {
    const tabbed = '\t@Component({\n\t\ttemplate: `<p></p>`,\n\t})\n\tclass A {}';
    assert.equal(parseComponents(tabbed)[0].template![0].indentUnit, '\t');
    assert.equal(parseComponents(tabbed)[0].template![0].propertyIndent, '\t\t');
    const oneLine = "@Component({ template: '<p></p>' }) class A {}";
    assert.equal(parseComponents(oneLine)[0].template![0].indentUnit, undefined);
  });

  test('looks through casts and parentheses', () => {
    const [a] = parseComponents('@Component({ template: (`<p></p>` as string) }) class A {}');
    assert.equal(a.template![0].literal, '`<p></p>`');
  });

  test('does not offer an unterminated literal', () => {
    const [a] = parseComponents('@Component({ template: `<p>\n}) class A {}');
    assert.equal(a?.template, undefined);
  });

  test('survives a file that is broken elsewhere', () => {
    const source = CARD.replace("title = input('');", 'title = input(;;; {{{');
    const [card] = parseComponents(source);
    assert.equal(card.template![0].literal, '`\n    <div class="card">{{ title() }}</div>\n  `');
  });

  test('other decorators are not components', () => {
    assert.deepEqual(parseComponents("@Directive({ selector: '[x]' }) class D {} // @Component"), []);
  });
});

const REACT = `import styled, { css, keyframes } from 'styled-components';

const fade = keyframes\`
  from { opacity: 0; }
\`;

const Wrapper = styled.section<{ color: string }>\`
  padding: 1rem;
  color: \${p => p.color};
  animation: \${fade} 1s;
\`;

function Badge({ text }: { text: string }) {
  return <b>{text}</b>;
}

export default function Card({ title }: { title: string }) {
  if (!title) {
    return null;
  }
  const items = [1, 2].map(n => <li key={n}>{n}</li>);
  return (
    <Wrapper color="red">
      <h2>{title}</h2>
      <ul>{items}</ul>
    </Wrapper>
  );
}
`;

suite('parseComponents (React)', () => {
  test('finds the components, main one first, and the JSX each returns', () => {
    const components = parseComponents(REACT, 'Card.tsx');
    assert.deepEqual(
      components.map(c => [c.index, c.framework, c.className]),
      [
        [0, 'react', 'Card'],
        [1, 'react', 'Badge'],
      ],
    );
    const [card, badge] = components;
    assert.equal(
      card.markup![0].literal,
      '<Wrapper color="red">\n      <h2>{title}</h2>\n      <ul>{items}</ul>\n    </Wrapper>',
    );
    assert.equal(card.markup![0].mode, 'raw');
    assert.equal(REACT.slice(card.anchor, card.anchor + 14), 'export default');
    assert.equal(badge.markup![0].literal, '<b>{text}</b>');
    assert.equal(badge.styles, undefined);
  });

  test('collects the styled blocks of the file on the main component', () => {
    const [card] = parseComponents(REACT, 'Card.tsx');
    assert.deepEqual(
      card.styles!.map(part => part.header),
      ['@keyframes fade', '.Wrapper'],
    );
    const wrapper = card.styles![1];
    assert.equal(wrapper.interpolation, true);
    assert.deepEqual(
      wrapper.holes.map(([start, end]) => wrapper.literal.slice(start, end)),
      ['${p => p.color}', '${fade}'],
    );
    assert.equal(decodePart(wrapper).text, 'padding: 1rem;\ncolor: #{p => p.color};\nanimation: #{fade} 1s;');
  });

  test('recognises arrow, memo, forwardRef and class components', () => {
    const source = [
      'export const A = () => <a />;',
      'export const B = memo(function B() { return (<b />); });',
      'export const C = forwardRef<HTMLDivElement>((props, ref) => { return <div ref={ref} />; });',
      'export class D extends React.Component { render() { return <><i /></>; } }',
      'const helper = () => <span />;',
      'export const E = () => { const x = () => <u />; return null; };',
    ].join('\n');
    const components = parseComponents(source, 'all.tsx');
    assert.deepEqual(
      components.map(c => [c.className, c.markup![0].literal]),
      [
        ['A', '<a />'],
        ['B', '<b />'],
        ['C', '<div ref={ref} />'],
        ['D', '<><i /></>'],
      ],
    );
  });

  test('handles Emotion css blocks, global styles and anonymous blocks', () => {
    const source = [
      "import { css, createGlobalStyle } from 'x';",
      'const card = css`color: red;`;',
      'const Global = createGlobalStyle`body { margin: 0; }`;',
      'export const A = () => <div css={css`margin: 0;`} />;',
    ].join('\n');
    const [a] = parseComponents(source, 'a.tsx');
    assert.deepEqual(
      a.styles!.map(part => part.header),
      ['.card', '@layer Global', '.css1'],
    );
  });

  test('skips styled blocks that already contain #{', () => {
    const [a] = parseComponents("const X = styled.div`content: '#{x}';`;\nexport const A = () => <X />;", 'a.tsx');
    assert.equal(a.styles, undefined);
    assert.match(a.unsupported[0].reason, /#\{/);
  });

  test('a file with only styled blocks still gets a styles tab', () => {
    const [only] = parseComponents('export const X = styled.div`color: red;`;', 'styles.tsx');
    assert.equal(only.className, undefined);
    assert.equal(only.styles!.length, 1);
    assert.equal(only.markup, undefined);
  });

  test('plain .ts files are still read as Angular', () => {
    assert.deepEqual(parseComponents('export const A = () => 1;', 'a.ts'), []);
  });
});
