import type { CSSProperties } from 'react';
import { useIntl, type IntlShape } from 'react-intl';
import { updateFailureMessage, updatePhase, updateStageMessageId } from './agent-update.js';
import type { AgentUpdateController } from './useAgentUpdate.js';

const BASE_STYLE: CSSProperties = {
  padding: '10px 14px',
  borderRadius: '7px',
  fontSize: '0.8125rem',
  lineHeight: 1.5,
  display: 'flex',
  flexDirection: 'column',
  gap: '6px',
};

const TONE_STYLES = {
  neutral: { ...BASE_STYLE, background: 'var(--color-surface-2)', border: '1px solid var(--color-border)', color: 'var(--color-text-primary)' },
  success: { ...BASE_STYLE, background: 'var(--color-success-subtle)', border: '1px solid var(--color-success)', color: 'var(--color-success)' },
  danger: { ...BASE_STYLE, background: 'var(--color-danger-subtle)', border: '1px solid var(--color-danger)', color: 'var(--color-danger)' },
} satisfies Record<string, CSSProperties>;

/**
 * The live region while nothing is shown: it stays in the page so the first message is announced, takes no
 * room (an absolutely positioned child is not a flex item, so it adds no gap), and is not visible.
 */
const EMPTY_REGION_STYLE: CSSProperties = {
  position: 'absolute',
  width: '1px',
  height: '1px',
  overflow: 'hidden',
  clip: 'rect(0 0 0 0)',
  whiteSpace: 'nowrap',
};

interface NoticeContent {
  tone: keyof typeof TONE_STYLES;
  message: string;
  /** A second, quieter line. */
  detail?: string;
  /** The update is over, so the notice can be put away. */
  dismissible: boolean;
}

function describeNotice(controller: AgentUpdateController, intl: IntlShape): NoticeContent | null {
  const { update, isStarting, progressError, progressNotFound, pollTimedOut } = controller;

  if (progressNotFound) {
    return { tone: 'danger', message: intl.formatMessage({ id: 'agents.update.notFound' }), dismissible: true };
  }
  if (!update) {
    return isStarting
      ? { tone: 'neutral', message: intl.formatMessage({ id: 'agents.update.stage.requested' }), dismissible: false }
      : null;
  }
  switch (updatePhase(update)) {
    case 'in_progress':
      if (pollTimedOut) {
        return { tone: 'neutral', message: intl.formatMessage({ id: 'agents.update.takingLonger' }), dismissible: false };
      }
      return {
        tone: 'neutral',
        message: intl.formatMessage({ id: updateStageMessageId(update.state) }),
        detail: progressError !== null ? intl.formatMessage({ id: 'agents.update.refreshFailed' }) : undefined,
        dismissible: false,
      };
    case 'succeeded':
      return { tone: 'success', message: intl.formatMessage({ id: 'agents.update.succeeded' }), dismissible: false };
    default:
      return { tone: 'danger', message: updateFailureMessage(intl, update), dismissible: true };
  }
}

interface AgentUpdateNoticeProps {
  controller: AgentUpdateController;
  /**
   * Renders its own live region, which stays in the page even with nothing to say. A caller that already has
   * a live region around the notice sets this to false so the text is read once and regions do not nest.
   */
  announce?: boolean;
  /** Offers a button that puts a finished update away. */
  dismissible?: boolean;
}

/**
 * Progress or outcome of the update, announced politely. A failure shows a fixed message for its code, never
 * the runtime's own error text. A failure is not a separate `alert` region, because that would nest inside
 * the polite one.
 */
export function AgentUpdateNotice({ controller, announce = true, dismissible = false }: AgentUpdateNoticeProps) {
  const intl = useIntl();
  const content = describeNotice(controller, intl);

  const box = content && (
    <>
      <span>{content.message}</span>
      {content.detail !== undefined && <span style={{ color: 'var(--color-text-muted)' }}>{content.detail}</span>}
      {dismissible && content.dismissible && (
        <button
          type="button"
          onClick={controller.reset}
          style={{ alignSelf: 'flex-start', background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'inherit', textDecoration: 'underline', font: 'inherit' }}
        >
          {intl.formatMessage({ id: 'common.dismiss' })}
        </button>
      )}
    </>
  );

  if (!announce) {
    return content ? <div style={TONE_STYLES[content.tone]}>{box}</div> : null;
  }
  return (
    <div role="status" aria-live="polite" style={content ? TONE_STYLES[content.tone] : EMPTY_REGION_STYLE}>
      {box}
    </div>
  );
}
