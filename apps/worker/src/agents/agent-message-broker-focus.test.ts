// The focus handlers answer a lost write race with the retryable focus.conflict (plan 003, ADR 020 §2): a unique
// violation at the one-focus index and a deadlock PostgreSQL ended by rolling this transaction back.
import { describe, expect, it, vi } from 'vitest';
import type { Redis } from 'ioredis';
import type { AgentRepository } from '@herobids/db';
import { AgentMessageBroker, isDeadlock, isFocusWriteConflict, isUniqueViolation } from './agent-message-broker.js';
import type { InstanceEventPublisher } from './instance-event-publisher.js';

const sqlError = (code: string) => Object.assign(new Error('postgres'), { code });

describe('focus write conflict detection', () => {
  it('recognises a unique violation and a deadlock, also as the cause of a wrapped query error', () => {
    expect(isUniqueViolation(sqlError('23505'))).toBe(true);
    expect(isDeadlock(sqlError('40P01'))).toBe(true);
    expect(isFocusWriteConflict(sqlError('23505'))).toBe(true);
    expect(isFocusWriteConflict(sqlError('40P01'))).toBe(true);
    expect(isFocusWriteConflict(new Error('Failed query', { cause: sqlError('40P01') }))).toBe(true);
  });

  it('does not take another error for a conflict', () => {
    expect(isFocusWriteConflict(sqlError('23503'))).toBe(false);
    expect(isFocusWriteConflict(new Error('boom'))).toBe(false);
    expect(isFocusWriteConflict(undefined)).toBe(false);
    expect(isDeadlock(sqlError('23505'))).toBe(false);
  });
});

function envelope(type: string, payload: Record<string, unknown>): Record<string, unknown> {
  return {
    schemaVersion: 'v1',
    messageId: `msg-${Math.random()}`,
    correlationId: 'session-1',
    initiatorType: 'agent',
    initiatorId: 'agent-1',
    agentId: 'agent-1',
    type,
    createdAt: new Date().toISOString(),
    payload,
  };
}

/** A broker whose database holds one assigned skill and whose transactions fail with `failure`. */
function brokerWhoseTransactionFails(failure: unknown) {
  const publishSetFocusSkillReply = vi.fn(async () => undefined);
  const publishUpdatePromptReply = vi.fn(async () => undefined);
  const db = {
    select: () => ({
      from: () => ({
        where: async () => [{ skillId: 'skill-a', orderIndex: 0, assignmentSource: 'user_select', focusSource: null }],
      }),
    }),
    transaction: vi.fn(async () => {
      throw failure;
    }),
  };
  const agentRepo = {
    getAgent: vi.fn(async () => ({ id: 'agent-1', userId: 'user-1', toolPolicy: null })),
    isMessageDuplicate: vi.fn(async () => false),
    isActiveSession: vi.fn(async () => true),
    getActiveSession: vi.fn(async () => ({ id: 'session-1' })),
    insertMessage: vi.fn(async () => undefined),
    markMessageProcessed: vi.fn(async () => undefined),
  } as unknown as AgentRepository;
  const broker = new AgentMessageBroker(
    {} as Redis,
    agentRepo,
    {} as never,
    {} as never,
    { publishSetFocusSkillReply, publishUpdatePromptReply } as unknown as InstanceEventPublisher,
    undefined, undefined, undefined, undefined, undefined, undefined,
    db as never,
  );
  return { broker, publishSetFocusSkillReply, publishUpdatePromptReply };
}

describe.each([
  ['a unique violation', '23505'],
  ['a deadlock', '40P01'],
])('focus handlers when the write loses to %s', (_name, code) => {
  it('set_focus_skill answers focus.conflict, which the agent can retry', async () => {
    const { broker, publishSetFocusSkillReply } = brokerWhoseTransactionFails(sqlError(code));
    await broker.processInbound(envelope('agent.set_focus_skill', { skillId: 'skill-a', requestMessageId: 'req-1' }) as never);
    expect(publishSetFocusSkillReply).toHaveBeenCalledWith('req-1', expect.objectContaining({ status: 'error', errorCode: 'focus.conflict' }));
  });

  it('update_my_prompt with a focus answers focus.conflict', async () => {
    const { broker, publishUpdatePromptReply } = brokerWhoseTransactionFails(sqlError(code));
    await broker.processInbound(envelope('agent.update_prompt', { prompt: 'New job.', focusSkillId: 'skill-a', requestMessageId: 'req-2' }) as never);
    expect(publishUpdatePromptReply).toHaveBeenCalledWith('req-2', expect.objectContaining({ status: 'error', errorCode: 'focus.conflict' }));
  });
});

describe('focus handlers when the write fails for another reason', () => {
  it('set_focus_skill answers broker.internal_error', async () => {
    const { broker, publishSetFocusSkillReply } = brokerWhoseTransactionFails(sqlError('08006'));
    await broker.processInbound(envelope('agent.set_focus_skill', { skillId: 'skill-a', requestMessageId: 'req-3' }) as never);
    expect(publishSetFocusSkillReply).toHaveBeenCalledWith('req-3', expect.objectContaining({ errorCode: 'broker.internal_error' }));
  });
});
