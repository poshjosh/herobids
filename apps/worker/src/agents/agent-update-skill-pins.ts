import type { AgentRepository, AgentUpdateRow, SkillPinMove } from '@herobids/db';
import { z } from 'zod';
import { createLogger } from '../logger.js';

const logger = createLogger('agent-update-skill-pins');

/**
 * The system skill pins an image update moved are recorded in `agent_updates.meta.skillPinMoves`, so the orchestrator
 * and the startup sweep can both put them back. A restore or a leave decision stamps `skillPinsRestoredAt` /
 * `skillPinsLeftReason`, so a later pass neither repeats it nor logs it again.
 */
export type SkillPinRepository = Pick<AgentRepository, 'restoreSkillAssignments' | 'mergeAgentUpdateMeta'>;

type PinRow = Pick<AgentUpdateRow, 'id' | 'agentId' | 'meta'>;

const skillPinMovesSchema = z.array(z.object({
  skillId: z.string().min(1),
  fromRevisionId: z.string().min(1),
  toRevisionId: z.string().min(1),
}));

function errorKind(cause: unknown): string {
  return cause instanceof Error ? cause.name : typeof cause;
}

/** The moves still waiting for a decision. Empty when none were recorded, one was taken, or the meta is malformed. */
export function readOpenPinMoves(row: PinRow): SkillPinMove[] {
  const meta = row.meta;
  if (!meta || meta['skillPinsRestoredAt'] || meta['skillPinsLeftReason']) return [];
  const raw = meta['skillPinMoves'];
  if (raw === undefined) return [];
  const parsed = skillPinMovesSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  logger.warn(
    { updateId: row.id, agentId: row.agentId, issues: parsed.error.issues.length },
    'agent update has malformed recorded skill pin moves; ignoring them',
  );
  return [];
}

/**
 * Puts the recorded pins back. Call it only when the old image is (or stays) the current runtime. A skill-list save
 * made since the re-pin wins (the repository compares the revision), so a replay is safe. Never throws.
 * Returns the restored moves.
 */
export async function restoreRecordedPins(
  repository: SkillPinRepository,
  row: PinRow,
  reason: string,
): Promise<SkillPinMove[]> {
  const moves = readOpenPinMoves(row);
  if (moves.length === 0) return [];
  try {
    const restored = await repository.restoreSkillAssignments(row.agentId, moves);
    logger.info(
      { updateId: row.id, agentId: row.agentId, reason, count: restored.length, skillIds: restored.map((pin) => pin.skillId) },
      'agent update restored system skill pins',
    );
    await repository.mergeAgentUpdateMeta(row.id, { skillPinsRestoredAt: new Date().toISOString() });
    return restored;
  } catch (cause) {
    logger.warn(
      { updateId: row.id, agentId: row.agentId, reason, error: errorKind(cause) },
      'agent update could not restore system skill pins',
    );
    return [];
  }
}

/**
 * The outcome is unknown or the new image is current, so the pins stay on the current revisions. Never throws.
 * `final: false` logs without stamping the row, for an outcome the sweep may still prove (`promote_unknown`).
 */
export async function leaveRecordedPins(
  repository: SkillPinRepository,
  row: PinRow,
  reason: string,
  { final = true }: { final?: boolean } = {},
): Promise<void> {
  const moves = readOpenPinMoves(row);
  if (moves.length === 0) return;
  logger.warn(
    { updateId: row.id, agentId: row.agentId, reason, count: moves.length, skillIds: moves.map((pin) => pin.skillId) },
    'agent update left system skill pins on current revisions; operator should check the running image',
  );
  if (!final) return;
  try {
    await repository.mergeAgentUpdateMeta(row.id, { skillPinsLeftReason: reason });
  } catch (cause) {
    logger.warn({ updateId: row.id, agentId: row.agentId, error: errorKind(cause) }, 'could not record the skill pin decision');
  }
}

/**
 * Moves restored pins forward again (same compare-and-set, from and to swapped), for a rollback whose reverse handover
 * failed: the new image stays current, so it should have the newer pins. Never throws.
 */
export async function reapplyPins(
  repository: SkillPinRepository,
  row: Pick<AgentUpdateRow, 'id' | 'agentId'>,
  restored: readonly SkillPinMove[],
): Promise<void> {
  if (restored.length === 0) return;
  const forward = restored.map((pin) => ({ skillId: pin.skillId, fromRevisionId: pin.toRevisionId, toRevisionId: pin.fromRevisionId }));
  try {
    const moved = await repository.restoreSkillAssignments(row.agentId, forward);
    logger.warn(
      { updateId: row.id, agentId: row.agentId, count: moved.length, skillIds: moved.map((pin) => pin.skillId) },
      'agent update re-applied system skill pins after the rollback failed; the new image keeps running with the current revisions',
    );
    await repository.mergeAgentUpdateMeta(row.id, { skillPinsLeftReason: 'reverse_failed' });
  } catch (cause) {
    logger.warn(
      { updateId: row.id, agentId: row.agentId, error: errorKind(cause) },
      'agent update could not re-apply system skill pins after the rollback failed; the new image runs with the older pins',
    );
  }
}
