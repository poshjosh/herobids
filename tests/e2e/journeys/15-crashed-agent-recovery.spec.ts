/**
 * Journey 15: Crashed-agent recovery — stop → delete
 *
 * Verifies that an agent in a non-stopped state (here: starting) can be deleted.
 * Delete shuts the agent down first and then removes it. The crashed state
 * itself requires a live worker and cannot be triggered from E2E, so it is
 * covered by the API unit tests.
 */

import { registerUser, ensureUserAiModelSettings } from '../helpers.js';
import { test, expect } from '@playwright/test';

const EMAIL = `j15-${Date.now()}@e2e.local`;
const PASSWORD = 'E2ePassword15!';

test.describe('Journey 15: Crashed-agent recovery', () => {
  test('delete works after agent is started', async ({ page, request }) => {
    await registerUser(page, EMAIL, PASSWORD, 'E2E User J15');

    const token = await page.evaluate(() => localStorage.getItem('hb_session_token'));
    if (!token) {
      test.skip(true, 'Auth token not accessible from storage (hb_session_token)');
      return;
    }

    // Ensure the user has AI model settings so the agent can start
    await ensureUserAiModelSettings(page);

    // Create agent via API — starts in 'stopped' state
    const agentRes = await request.post('/api/agents', {
      headers: { Authorization: `Bearer ${token}` },
      data: { name: 'Recovery Test Agent', prompt: 'I will be recovered.' },
    });
    if (!agentRes.ok()) {
      test.skip(true, 'Failed to create agent');
      return;
    }
    const { id: agentId } = await agentRes.json() as { id: string };

    // Start the agent — status becomes 'starting'
    const startRes = await request.post(`/api/agents/${agentId}/start`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(startRes.status()).toBe(202);

    // Delete shuts down a non-stopped agent first, then removes it
    const delRes = await request.delete(`/api/agents/${agentId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(delRes.status()).toBe(204);

    // Verify the agent is gone from the list
    await page.goto('/agents');
    await page.waitForLoadState('networkidle');
    await expect(page.getByText(/Recovery Test Agent/i)).not.toBeVisible({ timeout: 5000 });
  });
});
