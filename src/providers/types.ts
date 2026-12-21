export type BuiltinProviderId = "gemini" | "kimi" | (string & {});

export type DelegateTaskState =
  | "queued"
  | "running"
  | "needs_approval"
  | "completed"
  | "failed";

export interface ProviderCapabilities {
  /** Supports mounting a local project folder into the desktop app */
  workspaceMount: boolean;
  /** Supports writing results via local Handoff manifest / result.md + DONE */
  fileHandoff: boolean;
  /** Supports multi-turn follow-up in the same conversation */
  followup: boolean;
  /** Detects high-risk permission dialogs and halts for human confirmation */
  approvalGuard: boolean;
  /** Supports background silent/minimized operation */
  silentBackground: boolean;
  /** Desktop app framework (e.g. "electron-uia") */
  transport: "electron-uia" | "native-uia" | "custom";
}

export interface ProviderDescriptor {
  id: BuiltinProviderId;
  displayName: string;
  description: string;
  capabilities: ProviderCapabilities;
}

export interface DelegateDispatchRequest {
  provider: BuiltinProviderId;
  workspace: string;
  prompt: string;
  task_id?: string;
  model?: string;
  permission_mode?: "default" | "manual" | "auto";
  new_chat?: boolean;
  output_file?: string;
  auto_confirm?: boolean;
  auto_restart_if_no_a11y?: boolean;
  background?: boolean;
  wait_seconds?: number;
  /** Max tasks per conversation before auto-rotating to a fresh dialog (default 3) */
  max_tasks_per_conversation?: number;
}

export interface DelegateFollowupRequest {
  task_id: string;
  prompt: string;
  workspace?: string;
  output_file?: string;
  auto_confirm?: boolean;
}

export interface DelegateTaskRecord {
  task_id: string;
  provider: BuiltinProviderId;
  workspace: string;
  state: DelegateTaskState;
  round: number;
  conversation_id?: string | null;
  conversation_title?: string;
  conversation_task_count?: number;
  rotated_new_chat?: boolean;
  result_file?: string | null;
  done_file?: string | null;
  created_at: string;
  started_at?: string;
  completed_at?: string;
  error?: string;
  approval_buttons?: string[];
  raw?: Record<string, unknown>;
}

export interface ProviderStatusSnapshot {
  provider: BuiltinProviderId;
  displayName: string;
  running: boolean;
  ready: boolean;
  is_generating: boolean;
  needs_approval: boolean;
  approval_buttons: string[];
  active_task_id: string | null;
  queued_task_ids: string[];
  details?: Record<string, unknown>;
}

export interface DelegateWaitResult {
  task: DelegateTaskRecord;
  timed_out: boolean;
  needs_approval: boolean;
  result_preview?: string;
  provider_status?: ProviderStatusSnapshot;
}

export interface DelegateReadResult {
  task_id: string;
  provider: BuiltinProviderId;
  result_file: string | null;
  done_exists: boolean;
  content: string;
}

/**
 * Standard pluggable adapter interface for any Electron/Windows desktop AI app
 * (Gemini Desktop, Kimi Desktop, and future Codex / ZCode / Claude / DeepSeek harnesses).
 */
export interface DesktopProvider {
  readonly descriptor: ProviderDescriptor;

  status(taskId?: string): Promise<ProviderStatusSnapshot & { task?: DelegateTaskRecord }>;

  dispatch(req: DelegateDispatchRequest): Promise<DelegateTaskRecord>;

  followup(req: DelegateFollowupRequest): Promise<DelegateTaskRecord>;

  wait(
    taskId: string,
    options?: { timeoutSeconds?: number; pollIntervalMs?: number }
  ): Promise<DelegateWaitResult>;

  readResult(taskId: string, workspace?: string): Promise<DelegateReadResult>;

  ownsTask(taskId: string): boolean;

  close?(): Promise<void> | void;
}
