/**
 * Journey 5: Agent start lifecycle
 *
 * Verifies that a user can start an agent and see it starting. Pause needs the agent to reach 'active', which only
 * happens when the worker promotes it from 'starting'. The UI has no Stop: Shutdown is hidden and only Delete uses it.
 */

import { registerUser, ensureUserAiModelSettings, seedActiveAgent } from '../helpers.js';
import { test, expect } from '@playwright/test';

const EMAIL = `j5-${Date.now()}@e2e.local`;
const PASSWORD = 'E2ePassword5!';

test.describe('Journey 5: Agent start lifecycle', () => {
  test('user can start an agent and see it starting, with no Stop offered', async ({ page, request }) => {
    await registerUser(page, EMAIL, PASSWORD, 'E2E User J5');

    const token = await page.evaluate(() => localStorage.getItem('hb_session_token'));
    if (!token) {
      test.skip(true, 'Auth token not accessible from storage (hb_session_token)');
      return;
    }

    // Ensure the user has AI model settings so the agent can start
    await ensureUserAiModelSettings(page);

    // Create agent via API
    const agentRes = await request.post('/api/agents', {
      headers: { Authorization: `Bearer ${token}` },
      data: { name: 'Start Stop Agent', prompt: 'Stay active.' },
    });
    if (!agentRes.ok()) {
      test.skip(true, 'Failed to create agent');
      return;
    }
    const { id: agentId } = await agentRes.json() as { id: string };

    // Navigate to agent details page — agent is stopped, Start button should be visible.
    // Start and Stop live on the details page; the /agents/:id page is the chat only.
    await page.goto(`/agents/${agentId}/details`);
    // The icon-only quick action also carries title="Start", so match the labelled button by text.
    const startButton = page.locator('button', { hasText: /^Start$/ });
    await expect(startButton).toBeVisible({ timeout: 5000 });

    // Start the agent via the UI button
    await startButton.click();

    // Status should transition to 'starting'
    await expect(page.getByText(/starting/i).first()).toBeVisible({ timeout: 10_000 });

    // Stop is not offered in the UI. Pause appears only once the agent is active.
    await expect(page.getByRole('button', { name: /^stop$/i })).toHaveCount(0);

    // The worker promotes a started agent to active. E2E has no worker, so the journey seeds that state.
    await seedActiveAgent(agentId);
    await page.reload();
    await expect(page.getByRole('button', { name: /^Pause$/ }).first()).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('button', { name: /^stop$/i })).toHaveCount(0);
  });
});
