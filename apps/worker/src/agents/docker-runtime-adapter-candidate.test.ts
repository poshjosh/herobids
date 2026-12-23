/**
 * A candidate start that errors may still have created and started the container (a lost response). With the restore
 * gate gone, a leftover candidate would start working as soon as the agent is resumed, so the error must name it
 * for the handover to discard.
 */
import { describe, expect, it, vi } from 'vitest';
import { CandidateIdentityUnknownError, DockerAgentManager, candidateContainerName } from './docker-agent-manager.js';
import { DockerRuntimeAdapter } from './docker-runtime-adapter.js';
import { RUNTIME_ERROR_CODES } from '@herobids/domain';

vi.mock('../logger.js', () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => logger };
  return { createLogger: () => logger };
});

const CONFIG = {
  dockerHost: 'http://docker-proxy:2375',
  dockerNetwork: 'herobids_default',
  agentImage: 'herobids-agent:latest',
  redisUrl: 'redis://localhost:6379',
  databaseUrl: 'postgresql://test:test@localhost:5432/test',
  agentRuntimeConfigJson: '{}',
};

describe('DockerRuntimeAdapter.startCandidate failure', () => {
  it('names the candidate container so the handover can discard a runtime that may have started', async () => {
    const agentRepo = { getAgent: vi.fn().mockResolvedValue(null) };
    const manager = new DockerAgentManager(CONFIG, agentRepo as never);
    vi.spyOn(manager, 'startCandidate').mockRejectedValue(new Error('connection reset after create'));
    const adapter = new DockerRuntimeAdapter(manager, agentRepo as never);

    const result = await adapter.startCandidate({
      agentId: 'agent-001',
      sessionId: 'session-001',
      updateShortId: 'ab12cd34',
      image: 'herobids-agent:sha-1',
      env: {},
      labels: {},
      resources: {},
    } as never);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe(RUNTIME_ERROR_CODES.LAUNCH_FAILED);
    expect(result.error.context?.['runtimeRef']).toBe(candidateContainerName('agent-001', 'ab12cd34'));
  });

  it('reports an identity failure as INSPECT_FAILED, distinct from a launch failure', async () => {
    const agentRepo = { getAgent: vi.fn().mockResolvedValue(null) };
    const manager = new DockerAgentManager(CONFIG, agentRepo as never);
    vi.spyOn(manager, 'startCandidate').mockRejectedValue(new CandidateIdentityUnknownError('identity unknown'));
    const adapter = new DockerRuntimeAdapter(manager, agentRepo as never);

    const result = await adapter.startCandidate({
      agentId: 'agent-001',
      sessionId: 'session-001',
      updateShortId: 'ab12cd34',
      image: 'herobids-agent:sha-1',
      env: {},
      labels: {},
      resources: {},
    } as never);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe(RUNTIME_ERROR_CODES.INSPECT_FAILED);
    expect(result.error.context?.['runtimeRef']).toBe(candidateContainerName('agent-001', 'ab12cd34'));
  });
});
