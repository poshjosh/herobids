import { describe, it, expect } from 'vitest';
import { parseSkillFrontmatter } from './skills.js';

describe('parseSkillFrontmatter', () => {
  it('parses valid frontmatter with allowed-tools key', () => {
    const content = `---\nallowed-tools: Bash(agent-browser:*)\n---\n# My Skill`;
    const result = parseSkillFrontmatter(content);
    expect(result['allowed-tools']).toBe('Bash(agent-browser:*)');
  });

  it('returns empty object when no frontmatter delimiters exist', () => {
    const content = `# My Skill\n\nJust a regular markdown file.`;
    const result = parseSkillFrontmatter(content);
    expect(result).toEqual({});
  });

  it('returns empty object for empty frontmatter (just delimiters)', () => {
    const content = `---\n---\n# My Skill`;
    const result = parseSkillFrontmatter(content);
    expect(result).toEqual({});
  });

  it('parses multiple key-value pairs correctly', () => {
    const content = `---\nname: My Skill\nallowed-tools: Bash(agent-browser:*)\nversion: 1.0\n---\n# Content`;
    const result = parseSkillFrontmatter(content);
    expect(result['name']).toBe('My Skill');
    expect(result['allowed-tools']).toBe('Bash(agent-browser:*)');
    expect(result['version']).toBe('1.0');
  });

  it('handles values with colons correctly (takes everything after first colon)', () => {
    const content = `---\nallowed-tools: Bash(agent-browser:*), Read(file:txt)\n---\n# Content`;
    const result = parseSkillFrontmatter(content);
    expect(result['allowed-tools']).toBe('Bash(agent-browser:*), Read(file:txt)');
  });

  it('ignores lines without a colon', () => {
    const content = `---\nallowed-tools: Bash(cmd)\njust-a-line-without-value\n---`;
    const result = parseSkillFrontmatter(content);
    expect(result['allowed-tools']).toBe('Bash(cmd)');
    expect(Object.keys(result)).toHaveLength(1);
  });

  it('trims whitespace around keys and values', () => {
    const content = `---\n  allowed-tools :  Bash(cmd)  \n---`;
    const result = parseSkillFrontmatter(content);
    expect(result['allowed-tools']).toBe('Bash(cmd)');
  });

  it('parses frontmatter with CRLF line endings', () => {
    const content = `---\r\nallowed-tools: Bash(agent-browser:*)\r\nname: My Skill\r\n---\r\n# Content`;
    const result = parseSkillFrontmatter(content);
    expect(result['allowed-tools']).toBe('Bash(agent-browser:*)');
    expect(result['name']).toBe('My Skill');
  });

  it('parses frontmatter with mixed LF and CRLF line endings', () => {
    const content = `---\r\nallowed-tools: Bash(cmd)\nname: Mixed\r\n---\n# Content`;
    const result = parseSkillFrontmatter(content);
    expect(result['allowed-tools']).toBe('Bash(cmd)');
    expect(result['name']).toBe('Mixed');
  });

  it('folds a >- block scalar description into a single line', () => {
    const content = `---\nname: crypto-trading\ndescription: >-\n  Submit trade decisions and inspect\n  trading state across the venues.\nmetadata:\n  tags:\n    - crypto\n---\n# Content`;
    const result = parseSkillFrontmatter(content);
    expect(result['description']).toBe('Submit trade decisions and inspect trading state across the venues.');
    expect(result['name']).toBe('crypto-trading');
  });

  it('folds a > block scalar and keeps blank lines as paragraph breaks', () => {
    const content = `---\ndescription: >\n  First line\n  continued.\n\n  Second paragraph.\n---`;
    const result = parseSkillFrontmatter(content);
    expect(result['description']).toBe('First line continued.\nSecond paragraph.');
  });

  it('keeps newlines in a | literal block scalar', () => {
    const content = `---\ndescription: |-\n  Line one\n  Line two\n---`;
    const result = parseSkillFrontmatter(content);
    expect(result['description']).toBe('Line one\nLine two');
  });

  it('never returns the bare block indicator as a value', () => {
    const content = `---\ndescription: >-\n  Real text\n---`;
    const result = parseSkillFrontmatter(content);
    expect(result['description']).not.toBe('>-');
    expect(result['description']).toBe('Real text');
  });
});

describe('parseSkillFrontmatter and metadata.requires', () => {
  it('leaks an indented key of a nested block as a top-level key (the quirk the metadata parser exists to avoid)', () => {
    const content = `---\nname: x\nmetadata:\n  requires: task-continuity\n---\n`;
    const result = parseSkillFrontmatter(content);
    expect(result['metadata']).toBe('');
    expect(result['requires']).toBe('task-continuity');
  });
});
