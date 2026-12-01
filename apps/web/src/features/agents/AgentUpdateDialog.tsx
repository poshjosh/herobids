import { useEffect, type CSSProperties, type ReactNode } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useIntl } from 'react-intl';
import { Button } from '../../lib/ui.js';
import { AgentUpdateNotice } from './AgentUpdateNotice.js';
import { checkOutcome, formatImageVersion, localizeUpdateError, updatePhase } from './agent-update.js';
import type { AgentUpdateController } from './useAgentUpdate.js';

const TEXT_STYLE: CSSProperties = { margin: 0, fontSize: '0.875rem', lineHeight: 1.5, color: 'var(--color-text-secondary)' };

const IDLE_NOTE_STYLE: CSSProperties = {
  ...TEXT_STYLE,
  padding: '10px 14px',
  borderRadius: '7px',
  border: '1px solid var(--color-border)',
  background: 'var(--color-surface-2)',
  color: 'var(--color-text-primary)',
};

interface AgentUpdateDialogProps {
  controller: AgentUpdateController;
  onClose: () => void;
}

/**
 * Check, confirm and follow an agent update. Shared by the detail page and the quick actions.
 * The update keeps running when the dialog closes, because its state lives in the caller's hook.
 */
export function AgentUpdateDialog({ controller, onClose }: AgentUpdateDialogProps) {
  const intl = useIntl();
  const { status, update, isStarting, isChecking, checkError, startError, action, progressNotFound, blockedMessageId, checkForUpdates, startUpdate, reset } = controller;

  // "Check for updates" asks on open. "Update" already has a fresh status and goes straight to the confirmation.
  useEffect(() => {
    if (action === 'check') void checkForUpdates();
  }, []); // Once per open: the dialog is mounted only while open.

  const phase = update ? updatePhase(update) : null;
  const outcome = status ? checkOutcome(status) : null;
  const unknownVersion = intl.formatMessage({ id: 'agents.update.versionUnknown' });
  const currentVersion = formatImageVersion(status?.currentImageRef ?? null, status?.currentImageDigest ?? null) ?? unknownVersion;
  const newVersion = formatImageVersion(status?.latestImageRef ?? null, status?.latestImageDigest ?? null) ?? unknownVersion;

  // An update that has ended is put away when the dialog closes, so the next open starts from a fresh check
  // rather than from the old result. An update still running keeps going, and the dialog can be reopened on it.
  const hasEnded = progressNotFound || (phase !== null && phase !== 'in_progress');
  const closeDialog = () => {
    if (hasEnded) reset();
    onClose();
  };

  const closeButton = (
    <Button variant="secondary" onClick={closeDialog}>{intl.formatMessage({ id: 'agents.update.close' })}</Button>
  );

  // The persistent live region announces each change of state. The details below it are read on demand.
  let live: ReactNode = null;
  let details: ReactNode = null;
  let footer: ReactNode = closeButton;

  if (update || isStarting || progressNotFound) {
    // Progress and result. A failed update offers another try, except when it needs the team to look at it.
    live = <AgentUpdateNotice controller={controller} announce={false} />;
    details = (
      <>
        <Versions current={currentVersion} next={newVersion} />
        {phase === 'in_progress' || isStarting
          ? <p style={TEXT_STYLE}>{intl.formatMessage({ id: 'agents.update.keepsRunning' })}</p>
          : null}
      </>
    );
    footer = (
      <>
        {closeButton}
        {progressNotFound || (phase === 'failed' && update?.state !== 'update_failed') || phase === 'cancelled' ? (
          <Button variant="primary" onClick={reset}>{intl.formatMessage({ id: 'agents.update.tryAgain' })}</Button>
        ) : null}
      </>
    );
  } else if (checkError !== null && !isChecking && outcome !== 'update_available') {
    // No role of its own: it sits inside the live region below.
    live = <p style={TEXT_STYLE}>{localizeUpdateError(intl, checkError, 'common.errorTitle')}</p>;
    footer = (
      <>
        {closeButton}
        <Button variant="primary" onClick={() => void checkForUpdates()}>{intl.formatMessage({ id: 'common.retry' })}</Button>
      </>
    );
  } else if (outcome === null || (isChecking && outcome !== 'update_available')) {
    live = <p style={TEXT_STYLE}>{intl.formatMessage({ id: 'agents.update.checking' })}</p>;
  } else if (outcome === 'up_to_date') {
    live = <p style={TEXT_STYLE}>{intl.formatMessage({ id: 'agents.update.upToDate' })}</p>;
    details = <Versions current={currentVersion} />;
  } else if (outcome === 'blocked' || outcome === 'unavailable') {
    live = <p style={TEXT_STYLE}>{intl.formatMessage({ id: outcome === 'blocked' ? blockedMessageId : 'agents.update.unavailable' })}</p>;
  } else {
    details = (
      <>
        <Versions current={currentVersion} next={newVersion} />
        <ul style={{ ...TEXT_STYLE, paddingInlineStart: '20px', display: 'flex', flexDirection: 'column', gap: '6px' }}>
          <li>{intl.formatMessage({ id: 'agents.update.workspaceKept' })}</li>
          <li>{intl.formatMessage({ id: 'agents.update.downtime' })}</li>
          <li>{intl.formatMessage({ id: 'agents.update.unchanged' })}</li>
        </ul>
        <p style={IDLE_NOTE_STYLE}>{intl.formatMessage({ id: 'agents.update.idleNote' })}</p>
        {startError !== null && <p role="alert" style={{ ...TEXT_STYLE, color: 'var(--color-danger)' }}>{localizeUpdateError(intl, startError, 'agent.update_handover_failed')}</p>}
      </>
    );
    footer = (
      <>
        <Button variant="secondary" onClick={closeDialog}>{intl.formatMessage({ id: 'common.cancel' })}</Button>
        <Button variant="primary" onClick={startUpdate}>{intl.formatMessage({ id: 'agents.update.confirm' })}</Button>
      </>
    );
  }

  return (
    <Dialog.Root open onOpenChange={(open) => { if (!open) closeDialog(); }}>
      <Dialog.Portal>
        {/* The modal-* classes give the dialog the same full-width mobile layout as the shared Modal. */}
        <Dialog.Overlay
          className="modal-backdrop"
          style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)', display: 'flex', alignItems: 'flex-start', justifyContent: 'center', zIndex: 50, padding: '24px', overflowY: 'auto' }}
        >
          <Dialog.Content
            className="modal-dialog"
            style={{
              background: 'var(--color-surface-1)',
              border: '1px solid var(--color-border)',
              borderRadius: '12px',
              padding: '28px',
              width: '100%',
              maxWidth: '520px',
              maxHeight: 'calc(100vh - 48px)',
              overflowY: 'auto',
              margin: 'auto 0',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', marginBottom: '16px' }}>
              <Dialog.Title style={{ margin: 0, fontWeight: 600, fontSize: '1.0625rem' }}>
                {intl.formatMessage({ id: 'agents.update.title' })}
              </Dialog.Title>
              <Dialog.Close
                aria-label={intl.formatMessage({ id: 'agents.update.close' })}
                style={{ background: 'none', border: 'none', cursor: 'pointer', padding: '4px 8px', borderRadius: '4px', color: 'var(--color-text-muted)', fontSize: '1.125rem', lineHeight: 1 }}
              >
                <span aria-hidden="true">✕</span>
              </Dialog.Close>
            </div>
            <Dialog.Description style={{ ...TEXT_STYLE, marginBottom: '16px' }}>
              {intl.formatMessage({ id: 'agents.update.description' })}
            </Dialog.Description>
            <div aria-busy={isChecking} style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
              <div role="status" aria-live="polite">{live}</div>
              {details}
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', flexWrap: 'wrap' }}>{footer}</div>
            </div>
          </Dialog.Content>
        </Dialog.Overlay>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** Current and new version side by side, wrapping on a narrow screen. */
function Versions({ current, next }: { current: string; next?: string }) {
  const intl = useIntl();
  const labelStyle: CSSProperties = { fontSize: '0.6875rem', color: 'var(--color-text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em' };
  const valueStyle: CSSProperties = { margin: 0, fontSize: '0.875rem', fontWeight: 500, color: 'var(--color-text-primary)', fontFamily: 'monospace', wordBreak: 'break-all' };
  return (
    <dl style={{ margin: 0, display: 'flex', gap: '24px', flexWrap: 'wrap' }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
        <dt style={labelStyle}>{intl.formatMessage({ id: 'agents.update.currentVersion' })}</dt>
        <dd style={valueStyle}>{current}</dd>
      </div>
      {next !== undefined && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
          <dt style={labelStyle}>{intl.formatMessage({ id: 'agents.update.newVersion' })}</dt>
          <dd style={valueStyle}>{next}</dd>
        </div>
      )}
    </dl>
  );
}
