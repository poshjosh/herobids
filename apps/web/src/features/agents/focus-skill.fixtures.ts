import type { Skill } from '../../lib/api-client.js';

/** Test fixture: a complete `Skill` view with sensible defaults. */
export function makeSkill(overrides: Partial<Skill> & Pick<Skill, 'id' | 'name'>): Skill {
  return {
    slug: overrides.id,
    authorId: null,
    skillClass: 'capability',
    sourceKind: 'system',
    publicationStatus: 'published',
    hasStagedRevision: false,
    priceCents: 0,
    likeCount: 0,
    forkCount: 0,
    popularityScore: 0,
    trendingScore: 0,
    isLikedByViewer: false,
    isSelectable: true,
    selectabilityReason: '',
    isBackendApproved: false,
    currentRevisionId: null,
    currentRevisionVersion: null,
    description: `${overrides.name} description`,
    instructions: 'Do the thing',
    promptHint: null,
    promptTemplate: null,
    requiredTools: [],
    contextRequirements: [],
    requiredGuardrails: [],
    capabilityFamilies: [],
    suggestedTickIntervalMs: null,
    tags: [],
    dependsOn: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}
