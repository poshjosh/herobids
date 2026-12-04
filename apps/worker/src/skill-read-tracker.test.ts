import { describe, expect, it } from 'vitest';
import { createSkillReadTracker } from './skill-read-tracker.js';

describe('skill read tracker', () => {
  it('remembers a read within one conversation', () => {
    const tracker = createSkillReadTracker();
    tracker.startConversation();
    expect(tracker.hasRead('web-access')).toBe(false);
    tracker.markRead('web-access');
    expect(tracker.hasRead('web-access')).toBe(true);
    expect(tracker.hasRead('file-management')).toBe(false);
  });

  it('does not carry a scout read into the judge conversation', () => {
    const tracker = createSkillReadTracker();
    tracker.startConversation(); // scout
    tracker.markRead('web-access');
    tracker.startConversation(); // judge
    expect(tracker.hasRead('web-access')).toBe(false);
  });
});
