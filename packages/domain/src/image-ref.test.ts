import { describe, expect, it } from 'vitest';
import { isPinnedImageRef } from './image-ref.js';

describe('isPinnedImageRef', () => {
  it('accepts a digest ref and a non-latest tag, including a registry with a port', () => {
    expect(isPinnedImageRef('ghcr.io/org/agent@sha256:' + 'a'.repeat(64))).toBe(true);
    expect(isPinnedImageRef('ghcr.io/org/agent:sha-0123abc')).toBe(true);
    expect(isPinnedImageRef('registry.local:5000/agent:1.2.3')).toBe(true);
  });

  it('rejects an untagged ref, a latest tag and an empty tag', () => {
    expect(isPinnedImageRef('ghcr.io/org/agent')).toBe(false);
    expect(isPinnedImageRef('registry.local:5000/agent')).toBe(false);
    expect(isPinnedImageRef('ghcr.io/org/agent:latest')).toBe(false);
    expect(isPinnedImageRef('ghcr.io/org/agent:')).toBe(false);
  });
});
