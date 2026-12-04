// The heading list of a skill text (ADR 020 §4, plan 004): what is a heading, where a section ends, the bounds.
import { describe, expect, it } from 'vitest';
import { linesOfText } from './file-text.js';
import { createHeadingScanner } from './skill-headings.js';

function scan(text: string, limits: { maxHeadings?: number; headingMaxChars?: number } = {}) {
  const scanner = createHeadingScanner({ maxHeadings: limits.maxHeadings ?? 200, headingMaxChars: limits.headingMaxChars ?? 120 });
  let total = 0;
  for (const line of linesOfText(text)) {
    scanner.push(line);
    total = line.number;
  }
  return scanner.finish(total);
}

const outline = (text: string) => scan(text).headings.map((heading) => `${heading.line}:${heading.level}:${heading.text}`);

describe('what is a heading', () => {
  it('lists one to six # and a space, with level, text and line', () => {
    expect(outline('# One\n## Two\n### Three\n#### Four\n##### Five\n###### Six\n')).toEqual([
      '1:1:One', '2:2:Two', '3:3:Three', '4:4:Four', '5:5:Five', '6:6:Six',
    ]);
  });

  it('ignores # with no space, seven or more #, an indented #, and a bare #', () => {
    expect(outline('#nospace\n####### seven\n  # indented\n\t# tabbed\n#\ntext # not at start\n# real\n')).toEqual(['7:1:real']);
  });

  it('does not support setext headings', () => {
    expect(outline('Title\n=====\n\nSub\n-----\n')).toEqual([]);
  });

  it('keeps an empty heading and strips a closing run of #', () => {
    expect(outline('# \n## Closed ##\n### C#\n#### Name ####   \n')).toEqual(['1:1:', '2:2:Closed', '3:3:C#', '4:4:Name']);
  });

  it('handles CRLF line endings', () => {
    expect(outline('# One\r\ntext\r\n## Two\r\n')).toEqual(['1:1:One', '3:2:Two']);
  });
});

describe('fenced code', () => {
  it('ignores headings inside a backtick fence', () => {
    expect(outline('# A\n```bash\n# comment\n## also\n```\n## B\n')).toEqual(['1:1:A', '6:2:B']);
  });

  it('ignores headings inside a tilde fence', () => {
    expect(outline('# A\n~~~\n# comment\n~~~\n## B\n')).toEqual(['1:1:A', '5:2:B']);
  });

  it('closes only with the same character and at least as many marks', () => {
    expect(outline('````\n# in\n```\n# still in\n~~~~\n# still in\n````\n# out\n')).toEqual(['8:1:out']);
  });

  it('does not close a fence with a line that has text after the marks', () => {
    expect(outline('```\n# in\n``` not a close\n# still in\n```\n# out\n')).toEqual(['6:1:out']);
  });

  it('lets an unclosed fence hide the rest of the text', () => {
    expect(outline('# A\n```\n# B\n# C\n')).toEqual(['1:1:A']);
  });

  it('finds fences that are indented, as in a list item', () => {
    expect(outline('1. step\n   ```sh\n# in\n   ```\n# out\n')).toEqual(['5:1:out']);
  });

  it('does not take three backticks inside one line (inline code) as a fence', () => {
    expect(outline('use ```code``` here\n```ts inline ` tick\n# B\n')).toEqual(['3:1:B']);
  });
});

describe('sections', () => {
  const text = [
    '# Top',        // 1
    'intro',        // 2
    '## First',     // 3
    'a',            // 4
    '### Deep',     // 5
    'b',            // 6
    '## Second',    // 7
    'c',            // 8
    '# Next',       // 9
    'd',            // 10
  ].join('\n') + '\n';

  it('ends a section at the next heading of the same or a higher level', () => {
    const ends = Object.fromEntries(scan(text).headings.map((heading) => [heading.text, heading.endLine]));
    expect(ends).toEqual({ Top: 8, First: 6, Deep: 6, Second: 8, Next: 10 });
  });

  it('keeps a deeper heading inside its parent section', () => {
    const first = scan(text).headings.find((heading) => heading.text === 'First');
    expect(first).toMatchObject({ line: 3, endLine: 6 });
  });

  it('ends the last section at the last line, with or without a final newline', () => {
    expect(scan('# A\nx\ny').headings[0]?.endLine).toBe(3);
    expect(scan('# A\nx\ny\n').headings[0]?.endLine).toBe(3);
  });

  it('handles a skipped level and a heading right after another', () => {
    const headings = scan('# A\n### C\n## B\n# D\n').headings;
    expect(headings.map((heading) => [heading.text, heading.endLine])).toEqual([['A', 3], ['C', 2], ['B', 3], ['D', 4]]);
  });

  it('does not end a section at a heading-looking line inside a fence', () => {
    const headings = scan('# A\n```\n# fake\n```\ntext\n').headings;
    expect(headings).toHaveLength(1);
    expect(headings[0]?.endLine).toBe(5);
  });

  it('has no headings in an empty text', () => {
    expect(scan('')).toEqual({ headings: [], truncated: false });
  });
});

describe('bounds on third-party text', () => {
  it('lists only maxHeadings headings and says so, and the listed sections still end correctly', () => {
    const text = '# A\n## B\n## C\n## D\n# E\n';
    const result = scan(text, { maxHeadings: 2 });
    expect(result.truncated).toBe(true);
    expect(result.headings.map((heading) => [heading.text, heading.endLine])).toEqual([['A', 4], ['B', 2]]);
  });

  it('does not mark a list that fits exactly', () => {
    expect(scan('# A\n# B\n', { maxHeadings: 2 }).truncated).toBe(false);
  });

  it('lists a heading whose text holds a lone carriage return or a line separator', () => {
    expect(outline('# A\rB\n## C\u2028D\n')).toEqual(['1:1:A\rB', '2:2:C\u2028D']);
  });

  it('handles a heading with a million interior spaces in linear time', () => {
    const started = performance.now();
    const [heading] = scan(`# a${' '.repeat(1_000_000)}b\n## ${' '.repeat(1_000_000)}x ${'#'.repeat(1000)}\n`).headings;
    expect(performance.now() - started).toBeLessThan(500);
    expect(heading?.text.length).toBeLessThanOrEqual(120);
  });

  it('cuts a long heading text at the limit, marked with an ellipsis, without splitting a character', () => {
    const [heading] = scan(`# ${'😀'.repeat(50)}\n`, { headingMaxChars: 20 }).headings;
    expect(Array.from(heading?.text ?? '')).toHaveLength(20);
    expect(heading?.text.endsWith('…')).toBe(true);
  });

  it('keeps memory to the list limit however many headings follow', () => {
    const text = Array.from({ length: 5000 }, (_, i) => `## H${i}\n`).join('');
    const result = scan(text, { maxHeadings: 10 });
    expect(result.headings).toHaveLength(10);
    expect(result.truncated).toBe(true);
  });
});
