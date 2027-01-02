export type ConceptStatus = "draft" | "published" | "archived";
export type TaskStateName = "open" | "claimed" | "blocked" | "done" | "cancelled";
export type ProjectStateName = "active" | "done" | "archived";
export type ScheduleSource = "explicit" | "derived" | "none";
export type TaskStatusFilter =
  | "ready"
  | "in_progress"
  | "blocked_human"
  | "waiting"
  | "done"
  | "open"
  | "claimed"
  | "blocked"
  | "cancelled";

export type TaskTab = "needs_you" | "waiting_on_agents" | "created_by_me" | "done" | "all";

export interface TaskTabCounts {
  needs_you: number;
  waiting_on_agents: number;
  created_by_me: number;
  done: number;
  all: number;
}

export interface TaskDerivedSchedule {
  effective_start_date?: string;
  effective_due_date?: string;
  schedule_source: ScheduleSource;
  is_overdue: boolean;
  is_due_today: boolean;
  days_overdue?: number;
}

export interface TaskRef {
  type: string;
  url?: string;
  name?: string;
}

export interface TaskRollup {
  total: number;
  by_state: Record<TaskStateName, number>;
  percent_done: number;
}

export interface ProposedClosure {
  result: string;
  comment?: string;
  proposed_by: string;
  proposed_at: string;
}

export interface TaskFields {
  kind: string;
  state: TaskStateName;
  assignee?: string;
  created_by: string;
  project?: string;
  parent?: string;
  blocks?: string;
  depends_on: string[];
  priority: number;
  sort_order?: number | null;
  start_date?: string;
  due?: string;
  due_date?: string;
  remind_at?: string;
  recur?: string;
  refs: TaskRef[];
  result?: string;
  proposed_closure?: ProposedClosure | null;
  ready: boolean;
  lease_owner?: string;
  lease_until?: string;
  children?: TaskRollup;
}

export interface ProjectFields {
  state: ProjectStateName;
  owner?: string;
  kinds: string[];
}

export interface Concept {
  id: string;
  type: string;
  title?: string;
  description?: string;
  resource?: string;
  tags: string[];
  timestamp?: string;
  extra: Record<string, unknown>;
  body: string;
  status: ConceptStatus;
  author?: string;
  version: number;
  updated_at: string;
  links: string[];
  backlinks?: string[];
  task?: TaskFields;
  project?: ProjectFields;
}

export interface OrientSection {
  path: string;
  concepts: number;
  description?: string;
}

export interface OrientArchivedSection {
  path: string;
  concepts: number;
}

export type ConceptSort = "updated" | "title" | "reads";
export type SearchSort = "relevance" | "updated" | "title" | "reads";

export interface TaskSummary {
  id: string;
  title?: string;
  state: TaskStateName;
  kind: string;
  priority: number;
  ready: boolean;
  project?: string;
  due?: string;
  lease_until?: string;
}

export interface BlockerSummary {
  id: string;
  title?: string;
  state: TaskStateName;
  assignee?: string;
  claimed_by?: string;
}

export interface WaitingOnTask extends TaskSummary {
  blockers: BlockerSummary[];
}

export interface RecentChange {
  id: string;
  title: string;
  at: string;
  author: string;
}

export interface OrientGettingStartedNextStep {
  id: "connect_agent" | "import_docs";
  label: string;
  command: string;
  hint: string;
}

export interface OrientGettingStarted {
  connected_agents: number;
  connected_agent_ids: string[];
  imported_docs: number;
  total_concepts: number;
  open_blockers: number;
  steps: {
    connect_agent: boolean;
    import_docs: boolean;
  };
  next_step: OrientGettingStartedNextStep;
}

export interface OrientSleepBrief {
  sleeper_configured: boolean;
  pending_proposals: number;
  safe_proposals: number;
  last_sleep_at: string | null;
  last_sleep_id?: number;
}

export interface OrientOutput {
  actor: string;
  sections: OrientSection[];
  my_open_tasks: TaskSummary[];
  waiting_on: WaitingOnTask[];
  inbox_cursor: number;
  recent_changes: RecentChange[];
  getting_started?: OrientGettingStarted;
  sleep_brief?: OrientSleepBrief;
  concept_types?: string[];
  archived_sections?: OrientArchivedSection[];
}

export type SleepReviewProposalKind =
  "merge" | "conflict" | "promote" | "stale" | "link" | "rewrite" | "archive";

export type SleepProposalStatus = "pending" | "approved" | "rejected" | "reverted";

export interface SleepProposalEvidence {
  label: string;
  value: string;
  href?: string;
}

export interface SleepReviewProposal {
  id: string;
  sleep_id: number;
  kind: SleepReviewProposalKind;
  status: SleepProposalStatus;
  title: string;
  why: string;
  safe: boolean;
  human_protected: boolean;
  targets: string[];
  proposed_body?: string;
  proposed_title?: string;
  proposed_tags?: string[];
  merge_from?: string;
  merge_into?: string;
  diff?: string;
  evidence: SleepProposalEvidence[];
  created_at: string;
  decided_at?: string;
  decided_by?: string;
  decision_change_id?: string;
  note?: string;
  reject_reason?: string;
  reverted_at?: string;
  reverted_by?: string;
  revert_change_id?: string;
}

export interface SleepBriefLastRun {
  sleep_id: number;
  actor: string;
  started_at: string;
  ended_at: string | null;
  change_id?: string;
  report_id?: string;
  concepts_scanned: number;
  ops_applied: number;
  auto_applied: number;
  proposals_created: number;
}

export interface SleepBriefCounts {
  pending: number;
  safe_pending: number;
  approved: number;
  rejected: number;
  reverted: number;
  by_kind: Record<SleepReviewProposalKind, number>;
}

export interface SleepBriefOutput {
  sleeper_configured: boolean;
  last_run: SleepBriefLastRun | null;
  counts: SleepBriefCounts;
  proposals: SleepReviewProposal[];
  recent_decisions: SleepReviewProposal[];
}

export interface SleepApproveOutput {
  proposal_id: string;
  status: "approved";
  change_id: string;
  revert_hint: string;
  proposal: SleepReviewProposal;
}

export interface SleepRejectOutput {
  proposal_id: string;
  status: "rejected";
  proposal: SleepReviewProposal;
}

export interface SleepApproveSafeOutput {
  approved: SleepApproveOutput[];
  skipped: { proposal_id: string; reason: string }[];
}

export interface SleepRevertOutput {
  proposal_id: string;
  status: "reverted";
  reverted_change_id: string;
  revert_change_id?: string;
  proposal: SleepReviewProposal;
}

export interface SleepRunOutput {
  status: "completed" | "dry_run" | "nothing_to_do";
  sleep_id?: number;
  change_id?: string;
  report_id?: string;
  applied: number;
  proposals_created: number;
  summary: string;
}

export interface SearchHit {
  id: string;
  type: string;
  title?: string;
  description?: string;
  snippet: string;
  score: number;
  status?: ConceptStatus;
  updated_at?: string;
  version?: number;
  stale?: boolean;
  needs_confirmation?: boolean;
  verified_at?: string;
}

export interface SearchOutput {
  hits: SearchHit[];
  total?: number;
  limit?: number;
  offset?: number;
  next_offset?: number | null;
}

export interface ConceptListOutput {
  concepts: ConceptListItem[];
  total?: number;
  limit?: number;
  offset?: number;
  next_offset?: number | null;
}

export interface ConceptListItem {
  id: string;
  type: string;
  title?: string;
  description?: string;
  tags: string[];
  status: ConceptStatus;
  author?: string;
  version: number;
  updated_at: string;
}

export interface HistoryEntry {
  version: number;
  change: string;
  at: string;
  actor?: string;
  kind: string;
  message?: string;
  deleted: boolean;
  status?: ConceptStatus;
  title?: string;
  additions?: number;
  deletions?: number;
  verified_by?: string;
}

export interface FieldChange {
  field: string;
  from?: unknown;
  to?: unknown;
}

export interface DiffOutput {
  id: string;
  from: number;
  to: number;
  frontmatter: FieldChange[];
  patch: string;
}

export interface RevertOutput {
  change?: string;
  reverted: { id: string; version: number; deleted: boolean }[];
  overwritten: string[];
}

export interface ChangeSummary {
  id: string;
  at: string;
  actor?: string;
  kind: "write" | "import" | "revert" | "sleep" | "task";
  message?: string;
  reverts?: string;
  concepts?: { id: string; version: number }[];
}

export interface ProjectTaskCounts {
  open: number;
  claimed: number;
  blocked: number;
  done: number;
  cancelled: number;
  total: number;
}

export interface ProjectSummary {
  id: string;
  title?: string;
  description?: string;
  state: ProjectStateName;
  owner?: string;
  kinds: string[];
  updated_at: string;
  task_counts: ProjectTaskCounts;
}

export interface TaskLatestComment {
  seq: number;
  actor: string;
  comment: string;
  at: string;
}

export interface TaskListItem {
  id: string;
  title?: string;
  body: string;
  state: TaskStateName;
  kind: string;
  assignee?: string;
  created_by: string;
  project?: string;
  parent?: string;
  blocks?: string;
  depends_on: string[];
  priority: number;
  sort_order?: number | null;
  start_date?: string;
  due?: string;
  due_date?: string;
  tags?: string[];
  schedule?: TaskDerivedSchedule;
  ready: boolean;
  lease_owner?: string;
  lease_until?: string;
  result?: string;
  proposed_closure?: ProposedClosure | null;
  updated_at: string;
  children?: TaskRollup;
  latest_comment?: TaskLatestComment;
  comment_count?: number;
}

export interface RoadmapItem {
  id: string;
  title: string;
  kind: string;
  state: TaskStateName;
  ready: boolean;
  assignee?: string;
  lease_owner?: string;
  lease_until?: string;
  parent?: string;
  priority: number;
  sort_order?: number | null;
  tags: string[];
  blocked_on_human: boolean;
  is_milestone: boolean;
  start_date?: string;
  due_date?: string;
  effective_start_date?: string;
  effective_due_date?: string;
  schedule_source: ScheduleSource;
  is_overdue: boolean;
  is_due_today: boolean;
  days_overdue?: number;
}

export interface RoadmapEpic {
  id: string;
  title: string;
  kind: string;
  state: TaskStateName;
  assignee?: string;
  priority: number;
  sort_order?: number | null;
  tags: string[];
  percent_done: number;
  blocked_on_human_count: number;
  overdue_count: number;
  start_date?: string;
  due_date?: string;
  effective_start_date?: string;
  effective_due_date?: string;
  schedule_source: ScheduleSource;
  children: RoadmapItem[];
}

export interface ProjectRoadmapOutput {
  project_id: string;
  title: string;
  today: string;
  window: {
    start_date: string | null;
    end_date: string | null;
  };
  summary: {
    total_tasks: number;
    scheduled_count: number;
    unscheduled_count: number;
    overdue_count: number;
    due_today_count: number;
    blocked_on_human_count: number;
  };
  epics: RoadmapEpic[];
  unscheduled: RoadmapItem[];
}

export interface EventItem {
  seq: number;
  at: string;
  actor?: string;
  kind: string;
  concept_id?: string;
  payload: Record<string, unknown>;
}

export interface ActorSummary {
  id: string;
  kind?: "agent" | "human";
  name: string;
  has_token?: boolean;
  created_at?: string;
}

export interface GraphNode {
  id: string;
  title?: string;
  type: string;
  folder: string;
  status: ConceptStatus;
  salience: number;
  reads: number;
  degree: number;
  orphan: boolean;
  kind?: "task";
  project_id?: string | null;
  project_title?: string;
}

export interface GraphEdge {
  source: string;
  target: string;
  weight: number;
  kind?: string;
  label?: string;
}

export interface GraphOutput {
  nodes: GraphNode[];
  edges: GraphEdge[];
  truncated: boolean;
  total_nodes: number;
  as_of?: string;
  folders: string[];
  types: string[];
  salience_ready: boolean;
}

export type GraphMode = "explore" | "last-night" | "health" | "agent-view" | "heat";

export type GraphLastNightNodeAction =
  "added" | "updated" | "archived" | "salience_up" | "salience_down";

export type GraphLastNightEdgeAction = "strengthened" | "weakened" | "retyped" | "added";

export interface GraphLastNightSleep {
  id: number;
  change_id: string;
  started_at: string;
  ended_at: string | null;
  report_id?: string;
}

export interface GraphLastNightNode {
  id: string;
  title?: string;
  type: string;
  folder: string;
  status: ConceptStatus;
  action: GraphLastNightNodeAction;
  version?: number;
  before_salience?: number;
  after_salience?: number;
  salience_delta?: number;
}

export interface GraphLastNightEdge {
  source: string;
  target: string;
  action: GraphLastNightEdgeAction;
  before_weight: number | null;
  after_weight: number | null;
  before_kind: string | null;
  after_kind: string | null;
}

export interface GraphLastNightSummary {
  added: number;
  updated: number;
  archived: number;
  salience_up: number;
  salience_down: number;
  links_changed: number;
}

export interface GraphLastNightOutput {
  sleep: GraphLastNightSleep | null;
  nodes: GraphLastNightNode[];
  edges: GraphLastNightEdge[];
  truncated: boolean;
  total_nodes: number;
  summary: GraphLastNightSummary;
}

export interface GraphHealthOrphan {
  id: string;
  title?: string;
  type: string;
  folder: string;
  status: ConceptStatus;
  reads: number;
}

export interface GraphHealthIslandNode {
  id: string;
  title?: string;
  type: string;
  folder: string;
  status: ConceptStatus;
}

export interface GraphHealthIsland {
  id: string;
  size: number;
  nodes: GraphHealthIslandNode[];
}

export type GraphHealthDuplicateReason = "same_title" | "same_slug" | "similar_title";

export interface GraphHealthDuplicate {
  a: string;
  b: string;
  a_title?: string;
  b_title?: string;
  similarity: number;
  reason: GraphHealthDuplicateReason;
}

export interface GraphHealthSummary {
  total_nodes: number;
  orphan_count: number;
  island_count: number;
  island_node_count: number;
  duplicate_count: number;
}

export interface GraphHealthOutput {
  orphans: GraphHealthOrphan[];
  islands: GraphHealthIsland[];
  duplicates: GraphHealthDuplicate[];
  summary: GraphHealthSummary;
}

export type GraphHealthFixInput =
  | {
      action: "link";
      source: string;
      target: string;
      label?: string;
      message?: string;
    }
  | {
      action: "archive";
      id: string;
      message?: string;
    }
  | {
      action: "merge_duplicate";
      keep: string;
      archive: string;
      message?: string;
    };

export type GraphHealthFixOutput =
  | {
      action: "link";
      change_id: string;
      source: string;
      target: string;
      already_linked: boolean;
    }
  | {
      action: "archive";
      change_id: string;
      id: string;
    }
  | {
      action: "merge_duplicate";
      keep: string;
      archive: string;
      keep_change_id?: string;
      archive_change_id: string;
    };

export type AclAccess = "none" | "read" | "write";

export interface AclRule {
  actor: string;
  prefix: string;
  access: AclAccess;
}

export interface GraphAgentViewNode {
  id: string;
  title?: string;
  type: string;
  folder: string;
  status: ConceptStatus;
  access: AclAccess;
  matched_prefix: string | null;
}

export interface GraphAgentViewSummary {
  total_nodes: number;
  write_count: number;
  read_count: number;
  none_count: number;
}

export interface GraphAgentViewOutput {
  actor: string;
  rules: AclRule[];
  nodes: GraphAgentViewNode[];
  summary: GraphAgentViewSummary;
  truncated: boolean;
}

export type GraphHeatWindow = "7d" | "30d" | "90d" | "all";

export interface GraphHeatNode {
  id: string;
  title?: string;
  type: string;
  folder: string;
  status: ConceptStatus;
  heat: number;
  reads: number;
  window_events: number;
  cited_by_tasks: number;
  last_read_at?: string;
}

export interface GraphHeatOutput {
  window: GraphHeatWindow;
  since?: string;
  max_raw: number;
  nodes: GraphHeatNode[];
  truncated: boolean;
  total_nodes: number;
}

export interface WriteConceptInput {
  id: string;
  type: string;
  body: string;
  title?: string;
  description?: string;
  resource?: string;
  tags?: string[];
  extra?: Record<string, unknown>;
  status?: ConceptStatus;
  expected_version?: number;
  log?: string;
}

export interface WriteConceptOutput {
  id: string;
  version: number;
  status: ConceptStatus;
  broken_links: string[];
}

export interface TaskUpdateInput {
  state?: "open" | "done" | "cancelled";
  result?: string;
  comment?: string;
  reassign?: string;
  parent?: string | null;
  depends_on_add?: string[];
  depends_on_remove?: string[];
  extend_lease_seconds?: number;
  start_date?: string | null;
  due_date?: string | null;
  priority?: number;
  sort_order?: number | null;
  tags_add?: string[];
  tags_remove?: string[];
}

export interface TaskUpdateOutput {
  id: string;
  state: TaskStateName;
  unblocked_parent?: string;
}

export interface TaskProposeClosureInput {
  result: string;
  comment?: string;
}

export interface TaskProposeClosureOutput {
  id: string;
  state: TaskStateName;
  proposed_closure: ProposedClosure;
  version: number;
  cli_hint: string;
  ui_url: string;
}

export interface TaskApproveClosureInput {
  result?: string;
  comment?: string;
}

export interface TaskApproveClosureOutput {
  id: string;
  state: "done";
  result: string;
  comment?: string;
  approved_by: string;
  proposed_by: string;
  version: number;
  unblocked_parent?: string;
}

export interface TaskDismissClosureInput {
  reason?: string;
}

export interface TaskDismissClosureOutput {
  id: string;
  state: TaskStateName;
  dismissed_by: string;
  proposed_by: string;
  version: number;
}

export interface TaskProposalResponse {
  id: string;
  state: TaskStateName;
  assignee?: string;
  proposed_closure: ProposedClosure | null;
}

export type AgentCoordinationStatus = "working" | "blocked" | "stale" | "idle";
export type StaleReason = "inactivity" | "lease_expired";
export type OwnerKind = "human" | "agent" | "unassigned";
export type WaitingChainRelation = "root_blocker" | "blocks" | "depends_on";

export interface ClaimedTaskSnapshot {
  id: string;
  short_id: string;
  title: string;
  project?: string;
  state: "claimed" | "blocked";
  priority: number;
  lease_owner: string;
  lease_until: string | null;
  claimed_at: string;
  last_activity_at: string;
  inactivity_seconds: number;
  is_stale: boolean;
  stale_reason?: StaleReason;
  version: number;
}

export interface AgentCoordinationItem {
  actor_id: string;
  display_name: string;
  status: AgentCoordinationStatus;
  last_activity_at: string | null;
  last_event_kind: string | null;
  last_event_summary: string | null;
  claimed_tasks: ClaimedTaskSnapshot[];
  waiting_on_count: number;
}

export interface WaitingChainNode {
  id: string;
  short_id: string;
  title: string;
  project?: string;
  state: "open" | "claimed" | "blocked";
  owner: string | null;
  owner_kind: OwnerKind;
  relation: WaitingChainRelation;
  blocked_by: string[];
  waiting_since: string | null;
  priority: number;
}

export interface WaitingChain {
  chain_id: string;
  root_blocker_id: string;
  root_owner: string | null;
  root_owner_kind: OwnerKind;
  total_blocked_tasks: number;
  oldest_wait_seconds: number;
  has_cycle: boolean;
  nodes: WaitingChainNode[];
}

export interface AgentCoordinationResponse {
  generated_at: string;
  stale_after_hours: number;
  summary: {
    active_agents: number;
    total_agents: number;
    claimed_tasks: number;
    waiting_chains: number;
    stale_claims: number;
  };
  agents: AgentCoordinationItem[];
  stale_claims: ClaimedTaskSnapshot[];
  waiting_chains: WaitingChain[];
}

export interface TaskHandoffInput {
  action: "reassign" | "release";
  to_actor?: string | null;
  expected_lease_owner?: string | null;
  expected_version?: number;
  note?: string;
  lease_seconds?: number;
}

export interface TaskHandoffOutput {
  id: string;
  action: "reassign" | "release";
  state: TaskStateName;
  previous_lease_owner: string | null;
  lease_owner: string | null;
  lease_until: string | null;
  assignee: string | null;
  version: number;
  updated_at: string;
}

export interface TaskClaimOutput {
  task: Concept & { task: TaskFields };
  context: Concept[];
  scratch: Record<string, unknown>;
}

export interface TaskCreateInput {
  title: string;
  body: string;
  assignee?: string;
  project?: string;
  kind?: string;
  parent?: string;
  depends_on?: string[];
  blocks?: string;
  priority?: 0 | 1 | 2 | 3;
  start_date?: string;
  due?: string;
  due_date?: string;
  tags?: string[];
}

export interface ProjectCreateInput {
  slug: string;
  title: string;
  goal: string;
  owner?: string;
  tags?: string[];
  kinds?: string[];
}

export interface TagOutput {
  name: string;
  change: string;
}

export interface HealthCounts {
  okf_pages: number;
  tasks: number;
}

export interface HealthOutput {
  ok: boolean;
  desk_id?: string;
  auth: "local" | "token" | "public-read";
  version?: string;
  local_vault?: boolean;
  counts?: HealthCounts;
}

export type InstallMethod = "npm-global" | "pnpm-global" | "npx" | "docker" | "source" | "managed";

export type UpdateStatus =
  "idle" | "checking" | "upgrading" | "restarting" | "succeeded" | "failed";

export interface SystemUpdateInfo {
  current_version: string;
  latest_version: string | null;
  update_available: boolean;
  release_url: string | null;
  install_method: InstallMethod;
  can_self_upgrade: boolean;
  recommended_command: string | null;
  status: UpdateStatus;
  error: string | null;
  checked_at: string | null;
}

export interface SystemUpgradeResponse {
  ok: true;
  status: "upgrading" | "restarting";
  from_version: string;
  target_version: string;
  install_method: InstallMethod;
}

export type VaultKeyBackendKind =
  "macos-keychain" | "linux-secret-service" | "env-key" | "keyfile-0600";

export type SleepProviderPreset = "ollama" | "openai" | "anthropic" | "custom";
export type VaultSleepProvider = SleepProviderPreset;

export type AutoSleepInterval = "manual" | "12h" | "24h" | "7d";
export type VaultAutoSleepInterval = AutoSleepInterval;

export type VaultWebhookChannel = "slack" | "discord" | "telegram" | "ntfy" | "email" | "generic";
export type VaultCredentialMutationKind = "sleep_llm" | "embeddings_api" | "webhook";
export type VaultModelPurpose = "sleep" | "embeddings";
export type VaultModelFilterMode = "matched" | "fallback";
export type VaultModelKeySource = "provided" | "saved" | "none";

export interface VaultModelItem {
  id: string;
  display_name?: string;
}

export interface VaultFetchModelsInput {
  purpose: VaultModelPurpose;
  provider: SleepProviderPreset;
  api_key?: string;
  base_url?: string;
  use_saved_key?: boolean;
}

export interface VaultFetchModelsOutput {
  ok: true;
  purpose: VaultModelPurpose;
  provider: SleepProviderPreset;
  models: VaultModelItem[];
  total_unfiltered: number;
  filter: VaultModelFilterMode;
  truncated: boolean;
  key_source: VaultModelKeySource;
}

export interface VaultStatus {
  ok: true;
  cipher: "aes-256-gcm";
  backend: VaultKeyBackendKind;
  backend_label: string;
  vault_path_hint: string;
  vault_permissions: "0600";
  outside_lore_db: true;
  excluded_from_clone: true;
  locked: boolean;
}

export interface VaultEnvOverride {
  active: boolean;
  vars: string[];
}

export interface VaultSleepLlmCredential {
  kind: "sleep_llm";
  configured: boolean;
  stored_in_vault: boolean;
  provider: SleepProviderPreset | null;
  base_url: string | null;
  model: string | null;
  requires_secret: boolean;
  masked_hint: string | null;
  auto_sleep_interval: AutoSleepInterval | null;
  updated_at: string | null;
  env_override: VaultEnvOverride;
}

export interface VaultEmbeddingsApiCredential {
  kind: "embeddings_api";
  configured: boolean;
  stored_in_vault: boolean;
  provider: string | null;
  base_url: string | null;
  model: string | null;
  requires_secret: boolean;
  masked_hint: string | null;
  updated_at: string | null;
  env_override: VaultEnvOverride;
}

export interface VaultWebhookMetadata {
  id: string;
  label: string;
  channel: VaultWebhookChannel;
  masked_url: string;
  masked_hint: string | null;
  events: string[];
  updated_at: string;
}

export interface VaultWebhooksCredential {
  kind: "webhooks";
  configured: boolean;
  items: VaultWebhookMetadata[];
  env_override: VaultEnvOverride;
}

export interface VaultWebhookUpsertResponse extends VaultWebhooksCredential {
  webhook: VaultWebhookMetadata;
}

export type VaultCredentialMetadata =
  VaultSleepLlmCredential | VaultEmbeddingsApiCredential | VaultWebhooksCredential;

export interface VaultCredentialsResponse {
  credentials: VaultCredentialMetadata[];
}

export interface VaultPutSleepLlmInput {
  provider: SleepProviderPreset;
  base_url: string;
  model: string;
  secret?: string;
  keep_existing_secret?: boolean;
  auto_sleep_interval?: AutoSleepInterval;
}

export interface VaultPutEmbeddingsApiInput {
  provider: string;
  base_url?: string;
  model: string;
  secret?: string;
  keep_existing_secret?: boolean;
}

export interface VaultPutWebhookInput {
  id?: string;
  label: string;
  channel?: VaultWebhookChannel;
  url?: string;
  keep_existing_url?: boolean;
  keep_existing_secret?: boolean;
  events?: string[];
}

export interface VaultDeleteCredentialResponse {
  removed: boolean;
  kind: VaultCredentialMutationKind;
  id?: string;
}

export interface SleepTestInput {
  provider?: SleepProviderPreset;
  base_url?: string;
  model?: string;
  secret?: string;
  use_saved_secret?: boolean;
}

export interface EmbeddingsTestInput {
  provider?: string;
  base_url?: string;
  model?: string;
  secret?: string;
  use_saved_secret?: boolean;
}

export type SleepTestResponse =
  | {
      ok: true;
      model: string;
      latency_ms: number;
    }
  | {
      ok: false;
      status_code?: number;
      error: string;
    };

export type WebhookTestResponse =
  | {
      ok: true;
      id: string;
      masked_url: string;
      status_code: number;
      latency_ms: number;
    }
  | {
      ok: false;
      id: string;
      masked_url: string;
      status_code?: number;
      error: string;
    };

export type GitSyncStatusKind = "ok" | "noop" | "error";

export interface GitSyncConfigSummary {
  enabled: boolean;
  remote_url: string;
  branch: string;
  subdir: string;
  include_drafts: boolean;
  commit_author_name: string;
  commit_author_email: string;
  commit_message: string;
  has_auth_token: boolean;
  allow_local_remote: boolean;
  last_event_seq: number;
  last_sync_at: string | null;
  last_sync_status: GitSyncStatusKind | null;
  last_commit_sha: string | null;
  last_error: string | null;
  consecutive_failures: number;
  updated_at: string;
  updated_by: string | null;
}

export interface GitSyncConfigInput {
  enabled?: boolean;
  remote_url?: string;
  branch?: string;
  subdir?: string;
  include_drafts?: boolean;
  commit_author_name?: string;
  commit_author_email?: string;
  commit_message?: string;
  auth_token?: string;
  clear_auth_token?: boolean;
  allow_local_remote?: boolean;
}

export interface GitSyncRunResult {
  status: "ok" | "noop";
  commit_sha: string | null;
  files_exported: number;
  files_removed: number;
  synced_at: string;
  event_seq: number;
}
