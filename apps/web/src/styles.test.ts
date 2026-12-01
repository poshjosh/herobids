import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const stylesheet = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');

describe('agent summary card actions', () => {
  it('are revealed when a control inside the card has keyboard focus, not only on hover', () => {
    const rule = stylesheet.match(/([^{}]*\.agent-summary-card:focus-within \.agent-summary-actions[^{]*)\{([^}]*)\}/);

    expect(rule).not.toBeNull();
    expect(rule![1]).toContain('.agent-summary-card:hover .agent-summary-actions');
    expect(rule![2]).toMatch(/opacity:\s*1\b/);
  });
});
