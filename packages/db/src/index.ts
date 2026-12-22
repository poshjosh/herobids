import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema/index.js';

export type Database = ReturnType<typeof createDatabase>;

interface ClosableDatabaseClient {
  end(options?: { timeout?: number }): Promise<void>;
}

/**
 * Connection-pool options for {@link createDatabase}. A subset of the `postgres`
 * library's options, exposed so a process that runs at high fan-out (one agent
 * container per agent, thousands at scale) can cap how many Postgres connections
 * it holds. Omit the field to keep the library default.
 */
export interface CreateDatabaseOptions {
  /** Maximum connections in the pool. `postgres` default is 10. */
  max?: number;
  /** Seconds a connection may sit idle before it is closed. `postgres` default keeps it open. */
  idleTimeoutSeconds?: number;
}

export function createDatabase(connectionString: string, options: CreateDatabaseOptions = {}) {
  // Only pass through options the caller set, so an omitted field leaves the
  // library default untouched (today's behaviour for every existing caller).
  const clientOptions: { max?: number; idle_timeout?: number } = {};
  if (options.max !== undefined) {
    clientOptions.max = options.max;
  }
  if (options.idleTimeoutSeconds !== undefined) {
    clientOptions.idle_timeout = options.idleTimeoutSeconds;
  }
  const client = postgres(connectionString, clientOptions);
  return drizzle(client, { schema });
}

export async function closeDatabase(db: Database): Promise<void> {
  await (db as Database & { $client: ClosableDatabaseClient }).$client.end();
}

export * from './schema/index.js';
export * from './trading-profiles/index.js';
export * from './agents/agent-config-service.js';
export { TradingProfileReconciliationOutboxRepository } from './trading-profile-reconciliation-outbox-repository.js';
export type { DatabaseTransaction, TradingProfileReconciliationOutboxRow } from './trading-profile-reconciliation-outbox-repository.js';
export { ConnectionOwnershipRepository } from './repositories.js';
export { AlertDeliveryRepository } from './alert-delivery-repository.js';
export { PushSubscriptionRepository, toPushSubscriptionRecord } from './push-subscription-repository.js';
export type { PushSubscriptionRecord, UpsertPushSubscriptionInput } from './push-subscription-repository.js';
export { ConversationRepository, deleteUserAgentConversations, toConversationMessage } from './conversation-repository.js';
export { NotificationDeliveryRepository, EMAIL_CAP_COUNTED_STATUSES } from './notification-delivery-repository.js';
export type { RecordNotificationDeliveryInput } from './notification-delivery-repository.js';
export type { InsertAlertDelivery, DeliveryStatus } from './alert-delivery-repository.js';
export { BillingRepository } from './billing-repository.js';
export type { UpsertSubscription, BillingCustomerRow, BillingSubscriptionRow } from './billing-repository.js';
export { UsageBillingRepository } from './usage-billing-repository.js';
export type { InsertUsageEvent, InsertLedgerEntry, RecordUsageBatchInput, UsageSummaryFilters, UsageEventFilters, SpendCaps, OpenTopUpCreditInput, AccountStatus, CanSpendNowResult, BillingAccountRow, RateCardSeedItem } from './usage-billing-repository.js';
export type { AgentPauseState } from './agent-repository.js';
export { AgentRepository, isUserPauseState, setChatAddress, revokeChatAddress, normalizeChatAddress, listChatAddressesForOutput, isChatAddressBoundToOtherUser, isChatAddressClaimedByOtherUser, lockChatAddress, clearChatSuppression } from './agent-repository.js';
export type { InsertAgent, UpdateAgent, InsertAgentRuntimeSession, UpdateAgentRuntimeSession, LaunchableStartingSession, InsertAgentMessage, InsertAgentArtifact, ChatAddressScope, ChatAddressOutput, AgentUpdateRow, AgentUpdateState, SkillPinMove, InsertAgentUpdate, AgentUpdatePatch, AgentAppliedBaseline } from './agent-repository.js';
export { AGENT_UPDATE_STATES, AGENT_UPDATE_TERMINAL_STATES, AGENT_UPDATE_PRE_PROMOTION_STATES } from './agent-repository.js';
export { AGENT_API_KEY_PREFIX, generateAgentApiKey, hashAgentApiKey, isAgentApiKey } from './agent-api-key.js';
export type { GeneratedAgentApiKey } from './agent-api-key.js';
export { resolveRuntimeCapabilityDescriptor, buildRuntimeDescriptor, deriveReadiness, chooseLatest } from './agent-runtime-descriptor.js';
export type { RuntimeCapabilityDescriptor, RuntimeAssignmentRow } from './agent-runtime-descriptor.js';
export { DecisionApprovalRepository } from './decision-approval-repository.js';
export type { InsertDecisionApproval, ResolutionInfo, DecisionApprovalRow } from './decision-approval-repository.js';
export { AgentDocumentsRepository } from './agent-documents-repository.js';
export type { InsertAgentDocument, UpdateAgentDocument, DocumentSource, ExtractionStatus, DocumentLifecycleState } from './agent-documents-repository.js';
export { OutboundAttachmentAuditRepository } from './outbound-attachment-audit-repository.js';
export type { NewOutboundAttachmentAudit, OutboundRecipientKind, OutboundAuditDeliveryStatus } from './outbound-attachment-audit-repository.js';
export { loadAgentRuntimeSessions } from './agent-evidence-loaders.js';
export type { LoaderTimeFilter } from './agent-evidence-loaders.js';
export {
  NoSessionForScopeError,
  resolveScope,
  normalizeScopeKey,
  hasActiveRunForScope,
  createRun,
  markRunning,
  markSucceeded,
  markFailed,
  markRetrying,
  markTimedOut,
  getRun,
  listByAgent,
} from './agent-evaluation-repository.js';
export { EVALUATION_QUEUE_NAME } from './agent-evaluation-job.js';
export type { EvaluationJobData, ResolvedNarrativeLlmConfig } from './agent-evaluation-job.js';
export { FsEvaluationArtifactStore } from './agent-evaluation-storage-fs.js';
export { isSkillSelectableForUser, resolveSkillIdsBySlugOrId, resolveSkillAssignmentsForUser, syncAgentSkillAssignments, syncAgentSkillAssignmentsInTx, getRequirementsResolvedFor, setRequirementsResolvedForInTx, setStoredFocusInTx, getStoredFocus, CreatorFocusRemovalError } from './skill-assignment.js';
export type { SkillAssignmentResolution, SkillAssignmentSource, SyncAssignmentOptions } from './skill-assignment.js';
export { upsertExternalSkill, normalizeSourceRefToSlug, deriveSourceKind, ensureExternalSkillIds, externalSkillIdForRef, setExternalSkillCapabilityFamilies, findExternalSourceRefs } from './external-skill-catalog.js';
export type { ExternalSkillUpsert, ExternalSkillRow } from './external-skill-catalog.js';
export * from './plan-guards.js';
export * from './trading-setup/trading-provider-link.js';
export { recordAgentAuditEvent, AGENT_AUDIT_ACTIONS } from './agent-audit.js';
export type { AgentAuditAction, AgentAuditActorType, AgentAuditDetail, AgentAuditEventInput } from './agent-audit.js';
