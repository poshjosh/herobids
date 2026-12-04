// The heading list of a skill text (ADR 020 §4, plan 004). A heading is a line of one to six `#` and a space, outside
// fenced code blocks; a section runs from its heading to the line before the next heading of the same or a higher
// level. Skill text from a third-party repository is untrusted, so the list and each heading's text are bounded.

import { countCodePoints, sliceCodePoints, type LineInfo } from './file-text.js';

export interface SkillHeading {
  /** 1-based line number of the heading, the `startLine` that reads its section. */
  line: number;
  /** 1 to 6: the number of `#`. */
  level: number;
  text: string;
  /** Last line of the section: the line before the next heading of the same or a higher level, or the last line. */
  endLine: number;
}

export interface HeadingScan {
  headings: SkillHeading[];
  /** More headings exist than `maxHeadings`; the rest are not listed (their sections still end the listed ones). */
  truncated: boolean;
}

export interface HeadingScannerLimits {
  maxHeadings: number;
  headingMaxChars: number;
}

export interface HeadingScanner {
  push(line: LineInfo): void;
  finish(totalLines: number): HeadingScan;
}

// `[\s\S]` and not `.`: a lone carriage return or U+2028 inside the text must not hide the heading.
const HEADING = /^(#{1,6}) ([\s\S]*)$/;
const FENCE_OPEN = /^[ \t]*(`{3,}|~{3,})([\s\S]*)$/;
const FENCE_CLOSE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;
const ELLIPSIS = '…';

interface Fence {
  char: string;
  length: number;
}

const HASH = 0x23;
const isBlank = (code: number): boolean => code === 0x20 || code === 0x09;

/**
 * Heading text: trimmed, an optional closing run of `#` removed (it must follow a space or tab, or be the whole text),
 * cut at the limit with a marked ellipsis. Linear in the line length: the line is untrusted and can be very long, so
 * no regex backtracks over it.
 */
function headingText(raw: string, maxChars: number): string {
  let text = raw.trim();
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === HASH) end--;
  if (end < text.length && (end === 0 || isBlank(text.charCodeAt(end - 1)))) text = text.slice(0, end).trimEnd();
  if (countCodePoints(text) <= maxChars) return text;
  return `${sliceCodePoints(text, 0, Math.max(maxChars - 1, 0)).trimEnd()}${ELLIPSIS}`;
}

/** A line that opens a fence, or undefined. A backtick fence cannot have a backtick in its info string (inline code). */
function openingFence(text: string): Fence | undefined {
  const match = FENCE_OPEN.exec(text);
  const marker = match?.[1];
  if (!match || marker === undefined) return undefined;
  const char = marker.charAt(0);
  if (char === '`' && (match[2] ?? '').includes('`')) return undefined;
  return { char, length: marker.length };
}

function closesFence(text: string, fence: Fence): boolean {
  const marker = FENCE_CLOSE.exec(text)?.[1];
  return marker !== undefined && marker.charAt(0) === fence.char && marker.length >= fence.length;
}

/** Feed it every line of the text, in order, then call `finish` with the number of lines. Memory is O(maxHeadings). */
export function createHeadingScanner(limits: HeadingScannerLimits): HeadingScanner {
  const headings: SkillHeading[] = [];
  // Listed headings whose section has not ended yet, shallowest first. At most six: one per level.
  const open: SkillHeading[] = [];
  let truncated = false;
  let fence: Fence | undefined;

  function closeSections(level: number, beforeLine: number): void {
    while (open.length > 0 && (open[open.length - 1]?.level ?? 0) >= level) {
      const section = open.pop();
      if (section) section.endLine = beforeLine - 1;
    }
  }

  return {
    push(line) {
      const text = line.text.replace(/\r?\n$/, '');
      if (fence) {
        if (closesFence(text, fence)) fence = undefined;
        return;
      }
      const opening = openingFence(text);
      if (opening) {
        fence = opening;
        return;
      }
      const match = HEADING.exec(text);
      const marks = match?.[1];
      if (!match || marks === undefined) return;
      const level = marks.length;
      closeSections(level, line.number);
      if (headings.length >= limits.maxHeadings) {
        truncated = true;
        return;
      }
      const heading: SkillHeading = {
        line: line.number,
        level,
        text: headingText(match[2] ?? '', limits.headingMaxChars),
        endLine: line.number,
      };
      headings.push(heading);
      open.push(heading);
    },
    finish(totalLines) {
      for (const section of open) section.endLine = totalLines;
      open.length = 0;
      return { headings, truncated };
    },
  };
}
