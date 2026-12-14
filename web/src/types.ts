export type JsonObject = Record<string, unknown>;
export type Session = {
  authenticated: boolean;
  username?: string;
  csrf_token: string;
};
export type Host = {
  id: string;
  name: string;
  platform: string;
  online: boolean;
  version?: string;
  last_seen_at?: string;
  last_sync_at?: string | null;
  sync_error?: string | null;
  capabilities?: string[];
  runtime_id?: string | null;
};
export type ThreadOwnership = {
  state: "managed" | "available" | "external" | "unknown";
  owners: { pid: number; name: string; started_at?: string | number | null }[];
  can_terminate: boolean;
  owner_token: string | null;
  owner_kind?: "candidate" | "lock_holder";
  reason?: string;
  release_error?: string | null;
};
export type ExecutionSettings = {
  model?: string;
  effort?: string;
  approval_policy?: string;
  sandbox_mode?: string;
  approvals_reviewer?: string;
  network_access?: boolean;
  service_tier?: "default" | "fast" | null;
};
export type RememberSettings = {
  model?: "selected" | "default";
  permissions?: "selected" | "default";
};
export type NativeExecutionSettings = Omit<
  {
    [Key in keyof ExecutionSettings]?: ExecutionSettings[Key] | null;
  },
  "approval_policy" | "service_tier"
> & {
  approval_policy?: string | JsonObject | null;
  readonly service_tier?: string | null;
};
export type RuntimeModel = {
  id: string;
  model: string;
  displayName: string;
  description?: string;
  hidden?: boolean;
  isDefault?: boolean;
  defaultReasoningEffort?: string;
  supportedReasoningEfforts?: {
    reasoningEffort: string;
    description?: string;
  }[];
  inputModalities?: string[];
  serviceTiers?: { id: string; name: string; description?: string }[];
  additionalSpeedTiers?: string[];
};
export type RuntimeCapabilities = {
  models: RuntimeModel[];
  defaults: NativeExecutionSettings;
  constraints?: {
    approval_policies?: string[];
    sandbox_modes?: string[];
    approvals_reviewers?: string[];
  };
  supported?: Record<string, unknown>;
  service_tiers?: string[];
  cwd?: string;
  runtime_id?: string;
  fetched_at?: string;
};
export type Thread = {
  id: string;
  host_id: string;
  project_id?: string | null;
  imported?: boolean;
  history_loaded?: boolean;
  history_stale?: boolean;
  native_updated_at?: number | null;
  history_native_updated_at?: number | null;
  history_synced_at?: string | null;
  history_cursor?: string | null;
  history_complete?: boolean;
  history_generation?: string | null;
  native_id?: string;
  title: string;
  display_title?: string | null;
  pinned?: boolean;
  archived?: boolean;
  cwd: string;
  status: string;
  active_turn_id?: string;
  last_error?: string | null;
  created_at: string;
  updated_at: string;
  last_activity_at?: string;
  execution_settings?: ExecutionSettings;
  effective_settings?: NativeExecutionSettings;
  settings_revision?: number;
  effective_settings_revision?: number;
};
export type Asset = {
  id: string;
  name: string;
  mime: string;
  size: number;
  url: string;
  source_path?: string;
  sourcePath?: string;
};
export type Reference = {
  kind: "task" | "web";
  title?: string;
  thread_id?: string;
  item_id?: string;
  url?: string;
  excerpt?: string;
  snapshot_id?: string;
};
export type Item = {
  id: string;
  native_id: string;
  thread_id: string;
  turn_id?: string;
  type: string;
  data: JsonObject & { _assets?: Asset[]; _references?: Reference[] };
  created_at?: string;
  position?: number;
};
export type Project = {
  id: string;
  host_id: string;
  name: string;
  cwd: string;
  thread_count: number;
  created_at: string;
  updated_at: string;
  last_activity_at?: string;
  execution_settings?: ExecutionSettings;
  recent_settings?: ExecutionSettings;
};
export type DesktopRegistration = {
  status:
    "registered" | "already_registered" | "pending" | "unavailable" | "error";
  reason?: string;
  refresh_required?: boolean;
};
export type ThreadPage = {
  threads: Thread[];
  has_more?: boolean;
  next_offset?: number | null;
};
export type DirectoryListing = {
  path: string;
  parent: string | null;
  home: string;
  locations: { name: string; path: string }[];
  directories: { name: string; path: string }[];
  truncated: boolean;
};
export type Interaction = {
  id: string;
  thread_id: string | null;
  method: string;
  params: JsonObject;
  status: string;
};
export type PendingInteraction = {
  id: string;
  thread_id: string | null;
  host_id: string;
  thread_title: string;
  host_name: string;
  method: string;
  created_at: string;
  question_count: number;
  blocking: boolean;
};
export type InteractionPage = {
  interactions: PendingInteraction[];
  total: number;
  has_more: boolean;
  next_offset: number | null;
};
export type ThreadDetail = {
  thread: Thread;
  forked_from?: { thread_id: string; item_id: string; title: string } | null;
  items: Item[];
  interactions: Interaction[];
  message_queue?: MessageQueueState;
  has_more_items?: boolean;
  next_before_position?: number | null;
};
export type QueuedMessage = {
  id: string;
  text: string;
  assets: Asset[];
  references: Reference[];
  revision: number;
  created_at: string;
  updated_at: string;
};
export type MessageQueueState = {
  messages: QueuedMessage[];
  paused: boolean;
  reason?: string;
};
export type Command = {
  id: string;
  kind: string;
  status: string;
  result?: unknown;
  error?: string;
};
export type HubEvent = {
  type: "event";
  id: number;
  thread_id: string | null;
  method: string;
  params: JsonObject;
};
export type StreamItem = {
  id: string;
  text: string;
  kind: "message" | "command" | "reasoning";
};
export type MessagePayload = {
  text: string;
  asset_ids: string[];
  references: Reference[];
  client_request_id: string;
};
