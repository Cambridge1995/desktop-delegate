import fs from "node:fs";
import type { AskResult, GeminiDockCore } from "../core.js";
import type { PatientResult } from "../queue.js";
import type {
  DelegateDispatchRequest,
  DelegateFollowupRequest,
  DelegateReadResult,
  DelegateTaskRecord,
  DelegateWaitResult,
  DesktopProvider,
  ProviderDescriptor,
  ProviderStatusSnapshot,
} from "./types.js";
import type { GlobalUiMutex } from "./ui-mutex.js";

export class GeminiDesktopProvider implements DesktopProvider {
  public readonly descriptor: ProviderDescriptor = {
    id: "gemini",
    displayName: "Gemini Desktop (Task Mode + Carbon)",
    description:
      "Drives official Gemini Windows Desktop (Electron) in Task Mode with Carbon model locking, isolated project conversation pool, and DONE-terminated delivery manifests.",
    capabilities: {
      workspaceMount: true,
      fileHandoff: true,
      followup: true,
      approvalGuard: true,
      silentBackground: true,
      transport: "electron-uia",
    },
  };

  private readonly core: GeminiDockCore;
  private readonly uiMutex: GlobalUiMutex;
  private readonly tasks = new Map<string, DelegateTaskRecord>();

  constructor(options: { core: GeminiDockCore; uiMutex: GlobalUiMutex }) {
    this.core = options.core;
    this.uiMutex = options.uiMutex;
  }

  public ownsTask(taskId: string): boolean {
    return this.tasks.has(taskId) || taskId.startsWith("task-") || taskId.startsWith("gemini-");
  }

  private mapPatientToRecord(
    taskId: string,
    workspace: string,
    patient: PatientResult<AskResult>,
    existing?: DelegateTaskRecord
  ): DelegateTaskRecord {
    const result = patient.result;
    let state: DelegateTaskRecord["state"] = "running";
    if (patient.status === "completed") state = "completed";
    else if (patient.status === "failed") state = "failed";
    else if (patient.status === "queued") state = "queued";

    const rec: DelegateTaskRecord = {
      task_id: taskId,
      provider: "gemini",
      workspace,
      state,
      round: existing?.round ?? 1,
      conversation_id: result?.conv_id ?? existing?.conversation_id ?? null,
      result_file: result?.manifest_path ?? existing?.result_file ?? null,
      done_file: null,
      created_at: existing?.created_at ?? new Date().toISOString(),
      started_at: existing?.started_at ?? new Date().toISOString(),
      completed_at: state === "completed" ? new Date().toISOString() : existing?.completed_at,
      error: patient.error,
      raw: result ? (result as unknown as Record<string, unknown>) : existing?.raw,
    };
    this.tasks.set(taskId, rec);
    return rec;
  }

  public async dispatch(req: DelegateDispatchRequest): Promise<DelegateTaskRecord> {
    // Hold global transient UI mutex during background submission so Gemini and Kimi
    // never fight over foreground focus or #32770 folder dialogs at dispatch time.
    const patient = await this.uiMutex.runExclusive("gemini:dispatch", async () => {
      return this.core.ask({
        prompt: req.prompt,
        workspace: req.workspace,
        model: req.model,
        new_chat: req.new_chat,
        use_manifest: true,
        output_file: req.output_file,
        background: req.background ?? true,
        wait_seconds: req.wait_seconds,
        auto_confirm: req.auto_confirm,
        max_tasks_per_conversation: req.max_tasks_per_conversation,
      });
    });

    return this.mapPatientToRecord(patient.task_id, req.workspace, patient);
  }

  public async followup(req: DelegateFollowupRequest): Promise<DelegateTaskRecord> {
    const existing = this.tasks.get(req.task_id);
    if (!existing) {
      throw new Error(`Unknown Gemini task_id: ${req.task_id}`);
    }
    let convId = existing.conversation_id;
    if (!convId) {
      const st = await this.core.status({ task_id: req.task_id });
      const res = st.result as AskResult | null | undefined;
      convId = res?.conv_id ?? (st.persisted as { conv_id?: string } | null)?.conv_id ?? null;
    }
    if (!convId) {
      throw new Error(
        `Gemini task '${req.task_id}' does not have a resolved conv_id yet. Wait until it progresses before followup.`
      );
    }

    const patient = await this.uiMutex.runExclusive("gemini:followup", async () => {
      return this.core.followup({
        conv_id: convId!,
        workspace: req.workspace ?? existing.workspace,
        prompt: req.prompt,
        use_manifest: true,
        output_file: req.output_file,
        background: true,
        auto_confirm: req.auto_confirm,
      });
    });

    const next = this.mapPatientToRecord(patient.task_id, existing.workspace, patient, {
      ...existing,
      round: existing.round + 1,
    });
    // Also update original task_id pointer so subsequent wait/read on new task_id works seamlessly
    this.tasks.set(next.task_id, next);
    return next;
  }

  public async status(
    taskId?: string
  ): Promise<ProviderStatusSnapshot & { task?: DelegateTaskRecord }> {
    if (taskId) {
      const st = await this.core.status({ task_id: taskId });
      const existing = this.tasks.get(taskId);
      const statusStr = String(st.status ?? "not_found");
      let state: DelegateTaskRecord["state"] = existing?.state ?? "running";
      if (statusStr === "completed") state = "completed";
      else if (statusStr === "failed") state = "failed";
      else if (statusStr === "queued") state = "queued";

      const resultObj = st.result as AskResult | null | undefined;
      const task: DelegateTaskRecord = {
        task_id: taskId,
        provider: "gemini",
        workspace: existing?.workspace ?? "",
        state,
        round: existing?.round ?? 1,
        conversation_id: resultObj?.conv_id ?? existing?.conversation_id ?? null,
        result_file: (st.manifest_path as string | null) ?? existing?.result_file ?? null,
        created_at: existing?.created_at ?? new Date().toISOString(),
        completed_at: state === "completed" ? new Date().toISOString() : existing?.completed_at,
        error: (st.error as string | undefined) ?? existing?.error,
        raw: resultObj ? (resultObj as unknown as Record<string, unknown>) : existing?.raw,
      };
      this.tasks.set(taskId, task);

      const overall = await this.core.status({});
      return {
        provider: "gemini",
        displayName: this.descriptor.displayName,
        running: Boolean(overall.pid || overall.ready || overall.running || overall.window_found),
        ready: Boolean(overall.ready ?? overall.a11y_ready ?? false),
        is_generating: Boolean(overall.is_generating ?? false),
        needs_approval: Boolean(overall.confirmation_pending ?? false),
        approval_buttons: overall.confirmation_pending ? ["confirmation_card"] : [],
        active_task_id:
          ((overall.queue as { running_task_id?: string | null } | undefined)?.running_task_id) ??
          null,
        queued_task_ids: [],
        details: overall,
        task,
      };
    }

    const overall = await this.core.status({});
    return {
      provider: "gemini",
      displayName: this.descriptor.displayName,
      running: Boolean(overall.pid || overall.ready || overall.running || overall.window_found),
      ready: Boolean(overall.ready ?? overall.a11y_ready ?? false),
      is_generating: Boolean(overall.is_generating ?? false),
      needs_approval: Boolean(overall.confirmation_pending ?? false),
      approval_buttons: overall.confirmation_pending ? ["confirmation_card"] : [],
      active_task_id:
        ((overall.queue as { running_task_id?: string | null } | undefined)?.running_task_id) ??
        null,
      queued_task_ids: [],
      details: overall,
    };
  }

  public async wait(
    taskId: string,
    options?: { timeoutSeconds?: number; pollIntervalMs?: number }
  ): Promise<DelegateWaitResult> {
    const existing = this.tasks.get(taskId);
    const totalTimeoutSec = options?.timeoutSeconds ?? 300;
    const deadline = Date.now() + totalTimeoutSec * 1000;

    let lastPatient: PatientResult<AskResult> | null = null;
    while (Date.now() < deadline) {
      const remainingSec = Math.max(5, Math.min(40, Math.ceil((deadline - Date.now()) / 1000)));
      lastPatient = await this.core.wait({
        task_id: taskId,
        timeout_seconds: remainingSec,
      });

      const rec = this.mapPatientToRecord(
        taskId,
        existing?.workspace ?? "",
        lastPatient,
        this.tasks.get(taskId)
      );

      if (rec.state === "completed" || rec.state === "failed") {
        let preview: string | undefined;
        if (rec.result_file && fs.existsSync(rec.result_file)) {
          preview = fs.readFileSync(rec.result_file, "utf8").slice(0, 600);
        } else if (lastPatient.result?.reply_text) {
          preview = lastPatient.result.reply_text.slice(0, 600);
        }
        return {
          task: rec,
          timed_out: false,
          needs_approval: false,
          result_preview: preview,
        };
      }
    }

    const finalRec = this.tasks.get(taskId) ?? {
      task_id: taskId,
      provider: "gemini",
      workspace: existing?.workspace ?? "",
      state: "running",
      round: 1,
      created_at: new Date().toISOString(),
    };

    return {
      task: finalRec,
      timed_out: true,
      needs_approval: false,
    };
  }

  public async readResult(taskId: string): Promise<DelegateReadResult> {
    const st = await this.core.status({ task_id: taskId });
    const manifestPath = (st.manifest_path as string | null) ?? null;
    const manifestContent = (st.manifest_content as string | null) ?? null;
    const resultObj = st.result as AskResult | null | undefined;

    if (manifestContent !== null) {
      return {
        task_id: taskId,
        provider: "gemini",
        result_file: manifestPath,
        done_exists: Boolean(resultObj?.manifest_has_done ?? true),
        content: manifestContent,
      };
    }

    if (resultObj?.reply_text) {
      return {
        task_id: taskId,
        provider: "gemini",
        result_file: manifestPath,
        done_exists: Boolean(resultObj.manifest_has_done),
        content: resultObj.reply_text,
      };
    }

    throw new Error(`No result or manifest available yet for Gemini task '${taskId}'.`);
  }
}
