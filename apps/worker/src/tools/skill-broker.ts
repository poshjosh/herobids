// One request/reply round trip to the broker for a skill mutation (`agent.manage_skills`). Used by the
// add_skills / remove_skills tools and by skill requirement resolution at agent start, so every caller
// sees the same replies and failures.

import { randomUUID } from 'node:crypto';
import { AGENT_MESSAGE_TYPES, ManageAgentSkillsResultSchema } from '@herobids/domain';
import type { ManageAgentSkillsPayload, ToolResult } from '@herobids/domain';
import { createLogger } from '../logger.js';
import { parseBrokerDenialReply } from './tool-errors.js';

const logger = createLogger('tools:skill-broker');

/** Reply timeout of the add_skills and remove_skills tools. Requirement resolution uses its operator-configured value. */
export const SKILLS_REPLY_TIMEOUT_S = 15;

/** What a caller needs to reach the broker: the inbound stream and the reply list. */
export interface SkillBrokerChannel {
  publishToInbound(type: string, payload: Record<string, unknown>): Promise<void>;
  blpop(key: string, timeoutSeconds: number): Promise<[string, string] | null>;
}

export type SkillMutationRequest = Pick<ManageAgentSkillsPayload, 'action' | 'skillIds' | 'source' | 'requiredBy' | 'resolvedFor'>;

export type SkillMutationOutcome = ToolResult & { _brokerResult?: { skillIds: string[]; warnings: string[] } };

/** Send a skill mutation to the broker and await the reply. Throws only when the channel itself throws. */
export async function sendSkillMutation(
  channel: SkillBrokerChannel,
  request: SkillMutationRequest,
  agentId: string,
  timeoutSeconds: number = SKILLS_REPLY_TIMEOUT_S,
): Promise<SkillMutationOutcome> {
  const requestMessageId = randomUUID();

  await channel.publishToInbound(
    AGENT_MESSAGE_TYPES.MANAGE_AGENT_SKILLS,
    { ...request, requestMessageId } as Record<string, unknown>,
  );

  const reply = await channel.blpop(`agent:skills:reply:${requestMessageId}`, timeoutSeconds);

  if (!reply) {
    return {
      success: false,
      retryable: true,
      error: 'Timed out waiting for broker reply',
      errorCode: 'broker.timeout',
    };
  }

  const replyData = JSON.parse(reply[1]) as Record<string, unknown>;
  const denialResult = parseBrokerDenialReply(replyData);
  if (denialResult) return denialResult;

  const parsed = ManageAgentSkillsResultSchema.safeParse(replyData);
  if (!parsed.success) {
    logger.error({ agentId, action: request.action, parseErrors: parsed.error.issues }, 'Malformed broker reply for skill mutation');
    return {
      success: false,
      error: 'Received malformed reply from broker',
      errorCode: 'broker.malformed_reply',
    };
  }

  const result = parsed.data;

  if (result.status === 'error') {
    return {
      success: false,
      error: result.error ?? 'Skill mutation failed',
      errorCode: result.errorCode ?? 'skill.mutation_failed',
    };
  }

  return {
    success: true,
    _brokerResult: { skillIds: result.skillIds, warnings: result.warnings },
  };
}
