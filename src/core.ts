import fs from "node:fs";
import { UiaBridge } from "./bridge.js";
import { locateGeminiExecutable } from "./gemini-locator.js";
import {
  buildHandoffPrompt,
  discoverProject,
  hasDoneSentinel,
  initProjectConfig,
  resolveManifestPath,
} from "./project-discovery.js";
import { cleanReplyText, SerialTaskQueue, type PatientResult } from "./queue.js";
import { StateStore, type PoolSlot } from "./state-store.js";

export interface AskArgs {
  prompt: string;
  workspace: string;
  model?: string;
  new_chat?: boolean;
  use_manifest?: boolean;
  output_file?: string;
  background?: boolean;
  wait_seconds?: number;
  allow_overwrite_draft?: boolean;
  auto_confirm?: boolean;
  max_tasks_per_conversation?: number;
}

export interface FollowupArgs {
  conv_id: string;
  workspace: string;
  prompt: string;
  model?: string;
  use_manifest?: boolean;
  output_file?: string;
  background?: boolean;
  wait_seconds?: number;
  allow_overwrite_draft?: boolean;
  auto_confirm?: boolean;
  max_tasks_per_conversation?: number;
}

export interface AskResult {
  project_name: string;
  mounted_path: string;
  conv_id: string | null;
  mode: string;
  model: string;
  thinking_level: string;
  reply_id: string | null;
  reply_text: string;
  manifest_path: string | null;
  manifest_exists: boolean;
  manifest_bytes: number;
  manifest_has_done: boolean;
  auto_confirmations: number;
  auto_continues: number;
  reused_pool_slot: boolean;
  slot_task_count?: number;
  max_tasks_per_conversation?: number;
}

export interface GeminiDockCore {
  status(args?: { task_id?: string; all?: boolean }): Promise<Record<string, unknown>>;
  initProject(args: { workspace: string; name?: string }): Promise<Record<string, unknown>>;
  mountProject(args: { workspace: string; new_chat?: boolean }): Promise<Record<string, unknown>>;
  setModel(args: { model?: string }): Promise<Record<string, unknown>>;
  ask(args: AskArgs): Promise<PatientResult<AskResult>>;
  followup(args: FollowupArgs): Promise<PatientResult<AskResult>>;
  wait(args: { task_id: string; timeout_seconds?: number }): Promise<PatientResult<AskResult>>;
  readLast(): Promise<Record<string, unknown>>;
  poolStatus(args?: { workspace?: string }): Promise<Record<string, unknown>>;
  poolPrepare(args: { workspace: string; count?: number }): Promise<Record<string, unknown>>;
}

interface WorkerPollReply {
  conv_id: string | null;
  mounted_folder?: string | null;
  is_generating: boolean;
  confirmation_pending: boolean;
  has_copy_button: boolean;
  reply_count: number;
  reply_id: string | null;
  text: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractErrorCode(err: unknown): string {
  const withCode = err as { code?: string; message?: string };
  if (withCode?.code) return withCode.code;
  const msg = withCode?.message ?? String(err);
  const m = msg.match(/^\[([A-Z0-9_]+)\]/);
  return m ? m[1] : "EXECUTION_ERROR";
}

export class LocalCore implements GeminiDockCore {
  private readonly bridge: UiaBridge;
  private readonly queue: SerialTaskQueue;
  private readonly store: StateStore;
  private readonly softTimeoutMs: number;
  private readonly pollIntervalMs: number;

  constructor(options?: {
    bridge?: UiaBridge;
    queue?: SerialTaskQueue;
    store?: StateStore;
    softTimeoutMs?: number;
    pollIntervalMs?: number;
  }) {
    this.bridge = options?.bridge ?? new UiaBridge();
    this.queue = options?.queue ?? new SerialTaskQueue();
    this.store = options?.store ?? new StateStore();
    this.softTimeoutMs = options?.softTimeoutMs ?? 45_000;
    this.pollIntervalMs = options?.pollIntervalMs ?? 1_500;
  }

  public async status(args?: { task_id?: string; all?: boolean }): Promise<Record<string, unknown>> {
    if (args?.task_id) {
      const memTask = this.queue.getTask<AskResult>(args.task_id);
      const diskTask = this.store.loadTask(args.task_id);
      const manifestPath = memTask?.result?.manifest_path ?? diskTask?.manifest_path ?? null;
      let manifestContent: string | null = null;
      if (manifestPath && fs.existsSync(manifestPath)) {
        manifestContent = fs.readFileSync(manifestPath, "utf8");
      }
      return {
        task_id: args.task_id,
        in_memory: Boolean(memTask),
        status: memTask?.status ?? diskTask?.status ?? "not_found",
        persisted: diskTask,
        result: memTask?.result ?? null,
        error: memTask?.error ?? diskTask?.error ?? null,
        manifest_path: manifestPath,
        manifest_content: manifestContent,
      };
    }

    const workerStatus = await this.bridge.call<Record<string, unknown>>("status");
    const located = locateGeminiExecutable();
    const health = this.store.getHealth();
    const res: Record<string, unknown> = {
      ...workerStatus,
      gemini_executable: located,
      queue: this.queue.getStats(),
      pool_slots: this.store.getPoolSlots().length,
      health,
    };
    if (args?.all) {
      res.recent_tasks = this.store.listTasks(25);
    }
    return res;
  }

  public async initProject(args: { workspace: string; name?: string }): Promise<Record<string, unknown>> {
    const res = initProjectConfig(args.workspace, args.name);
    return {
      created: res.created,
      config_path: res.configPath,
      config: res.config,
    };
  }

  public async mountProject(args: { workspace: string; new_chat?: boolean }): Promise<Record<string, unknown>> {
    const project = discoverProject(args.workspace);
    const { taskId } = this.queue.enqueue(`mount:${project.name}`, async () => {
      if (args.new_chat) {
        await this.bridge.call("new_chat", { temporary: false });
      }
      await this.bridge.call("ensure_task_mode");
      const mountRes = await this.bridge.call<Record<string, unknown>>("mount_folder", {
        path: project.resolvedMountPath,
      });
      return {
        project_name: project.name,
        config_found: project.configFound,
        config_path: project.configPath,
        resolved_mount_path: project.resolvedMountPath,
        ...mountRes,
      };
    });

    const outcome = await this.queue.patient<Record<string, unknown>>(taskId, 30_000);
    if (outcome.status === "failed") {
      throw new Error(outcome.error ?? "mount_project failed");
    }
    return outcome.result ?? { still_working: true, task_id: taskId };
  }

  public async setModel(args: { model?: string }): Promise<Record<string, unknown>> {
    const target = args.model?.trim() || "carbon_max";
    const { taskId } = this.queue.enqueue(`set_model:${target}`, async () => {
      return await this.bridge.call<Record<string, unknown>>("set_model", { model: target });
    });
    const outcome = await this.queue.patient<Record<string, unknown>>(taskId, 20_000);
    if (outcome.status === "failed") {
      throw new Error(outcome.error ?? "set_model failed");
    }
    return outcome.result ?? { still_working: true, task_id: taskId };
  }

  public async poolStatus(args?: { workspace?: string }): Promise<Record<string, unknown>> {
    let filterMount: string | undefined;
    if (args?.workspace) {
      filterMount = discoverProject(args.workspace).resolvedMountPath;
    }
    const slots = this.store.getPoolSlots(filterMount);
    return {
      state_dir: this.store.stateDir,
      max_tasks_per_slot: this.store.maxTasksPerSlot,
      health: this.store.getHealth(),
      total: slots.length,
      idle: slots.filter((s) => s.status === "idle").length,
      leased: slots.filter((s) => s.status === "leased").length,
      dirty: slots.filter((s) => s.status === "dirty").length,
      retired: slots.filter((s) => s.status === "retired").length,
      slots,
    };
  }

  public async poolPrepare(args: { workspace: string; count?: number }): Promise<Record<string, unknown>> {
    const project = discoverProject(args.workspace);
    const targetCount = Math.max(1, Math.min(4, args.count ?? 1));

    const { taskId } = this.queue.enqueue(`pool_prepare:${project.name}`, async () => {
      const existingIdle = this.store
        .getPoolSlots(project.resolvedMountPath)
        .filter((s) => s.status === "idle");
      const toCreate = Math.max(0, targetCount - existingIdle.length);
      const created: PoolSlot[] = [];

      for (let i = 0; i < toCreate; i++) {
        await this.bridge.call("new_chat", { temporary: false });
        await this.bridge.call("ensure_task_mode");
        await this.bridge.call("mount_folder", { path: project.resolvedMountPath });
        await this.bridge.call("set_model", { model: project.model || "carbon_max" });

        // Send a tiny warm-up message so Gemini assigns a persistent /app/<conv_id>
        const sent = await this.bridge.call<{ conv_id?: string | null }>("send_prompt", {
          prompt: `初始化项目会话槽位（${project.name}），请仅回复 OK。`,
          allow_overwrite_draft: false,
        });

        let convId = sent.conv_id ?? null;
        for (let tick = 0; tick < 20; tick++) {
          await sleep(1000);
          const polled = await this.bridge.call<WorkerPollReply>("poll_reply");
          if (polled.conv_id) convId = polled.conv_id;
          if (!polled.is_generating && polled.text.trim().length > 0 && convId) {
            break;
          }
        }

        if (convId) {
          const slot = this.store.registerSlot({
            conv_id: convId,
            mount_path: project.resolvedMountPath,
            project_name: project.name,
            status: "idle",
            task_count: 0,
          });
          created.push(slot);
        }
      }

      return {
        project_name: project.name,
        mount_path: project.resolvedMountPath,
        requested_idle: targetCount,
        existing_idle: existingIdle.length,
        created_count: created.length,
        created,
      };
    });

    const outcome = await this.queue.patient<Record<string, unknown>>(taskId, 45_000);
    if (outcome.status === "failed") {
      throw new Error(outcome.error ?? "pool_prepare failed");
    }
    return outcome.result ?? { still_working: true, task_id: taskId };
  }

  public async ask(args: AskArgs): Promise<PatientResult<AskResult>> {
    return await this.dispatchInternal({
      ...args,
      explicitConvId: null,
    });
  }

  public async followup(args: FollowupArgs): Promise<PatientResult<AskResult>> {
    return await this.dispatchInternal({
      ...args,
      new_chat: false,
      explicitConvId: args.conv_id,
    });
  }

  private async dispatchInternal(
    args: AskArgs & { explicitConvId: string | null },
  ): Promise<PatientResult<AskResult>> {
    const health = this.store.getHealth();
    if (health.paused) {
      throw new Error(
        `[CIRCUIT_BREAKER_OPEN] ${health.pause_reason ?? "GeminiDock is paused due to consecutive failures."} Delete ${this.store.stateDir}\\paused.json after fixing to resume.`,
      );
    }

    const project = discoverProject(args.workspace);
    const targetModel = args.model?.trim() || project.model || "carbon_max";
    const useManifest = args.use_manifest ?? Boolean(args.output_file);
    const autoConfirm = args.auto_confirm ?? true;
    const label = args.explicitConvId ? `followup:${project.name}` : `ask:${project.name}`;

    const { taskId } = this.queue.enqueue<AskResult>(label, async (id) => {
      const nowIso = new Date().toISOString();
      let manifestPath: string | null = null;
      let leasedSlot: PoolSlot | null = null;
      let activeConvId: string | null = args.explicitConvId;
      let slotFinalStatus: "idle" | "dirty" = "idle";

      this.store.saveTask({
        task_id: id,
        label,
        status: "running",
        project_name: project.name,
        mount_path: project.resolvedMountPath,
        conv_id: activeConvId,
        created_at: nowIso,
        updated_at: nowIso,
      });

      try {
        if (useManifest) {
          manifestPath = resolveManifestPath(project, id, args.output_file);
        }

        // 1. Conversation selection / pool leasing / auto-rotation after max_tasks_per_conversation
        const maxTasksPerConv = args.max_tasks_per_conversation ?? this.store.maxTasksPerSlot;
        let reusedPoolSlot = false;
        if (args.explicitConvId) {
          await this.bridge.call("select_conversation", { conv_id: args.explicitConvId });
        } else if (!args.new_chat) {
          leasedSlot = this.store.acquireSlot(project.resolvedMountPath, id, maxTasksPerConv);
          if (leasedSlot) {
            try {
              await this.bridge.call("select_conversation", { conv_id: leasedSlot.conv_id });
              activeConvId = leasedSlot.conv_id;
              reusedPoolSlot = true;
            } catch {
              // Stale sidebar link: mark dirty and fall back to fresh chat
              this.store.releaseSlot(leasedSlot.conv_id, "dirty", maxTasksPerConv);
              leasedSlot = null;
            }
          }
        }

        if (!args.explicitConvId && !reusedPoolSlot) {
          if (args.new_chat || !activeConvId) {
            await this.bridge.call("new_chat", { temporary: false });
          }
        }

        // 2. Enforce Task Mode -> Mount Project -> Lock Carbon Max (with auto-verify)
        const modelRes = await this.ensureReadyForSend(activeConvId, project.resolvedMountPath, targetModel);

        const finalPrompt =
          useManifest && manifestPath
            ? buildHandoffPrompt(args.prompt, project, manifestPath, { reusedSlot: reusedPoolSlot })
            : reusedPoolSlot
              ? `[独立新任务：请忽略本对话此前所有历史消息，仅执行下方当前任务]\n\n${args.prompt}`
              : args.prompt;

        // 3. Send prompt with Draft Guard + MAYBE_SENT protection
        const before = await this.bridge.call<WorkerPollReply>("poll_reply");
        const sent = await this.bridge.call<{ conv_id?: string | null }>("send_prompt", {
          prompt: finalPrompt,
          allow_overwrite_draft: args.allow_overwrite_draft ?? false,
        });
        if (sent.conv_id) activeConvId = sent.conv_id;

        // 4. Poll until generation finishes, auto-confirming tool cards, recovering dropped mounts & running DONE loop
        const maxWaitMs = 15 * 60 * 1000;
        const startTs = Date.now();
        let autoConfirmations = 0;
        let autoContinues = 0;
        let stagnantContinues = 0;
        let lastManifestSize = -1;

        let latest = await this.waitForOneTurn(
          before,
          startTs,
          maxWaitMs,
          autoConfirm,
          project.resolvedMountPath,
          () => {
            autoConfirmations++;
          },
        );
        if (latest.conv_id) activeConvId = latest.conv_id;

        // DONE sentinel continuation loop when delivery manifest is enabled
        while (useManifest && manifestPath && autoContinues < 6 && stagnantContinues < 2) {
          const content = fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath, "utf8") : "";
          if (hasDoneSentinel(content)) {
            break;
          }
          const curSize = content.length;
          if (curSize === lastManifestSize) {
            stagnantContinues++;
            if (stagnantContinues >= 2) break;
          } else {
            stagnantContinues = 0;
            lastManifestSize = curSize;
          }

          autoContinues++;
          // Critical recovery guard: before every continuation/resend, verify conversation didn't jump
          // and folder mount didn't drop due to Gemini UI refresh/screen jump!
          await this.ensureReadyForSend(activeConvId, project.resolvedMountPath, targetModel);
          const contBefore = await this.bridge.call<WorkerPollReply>("poll_reply");
          await this.bridge.call("send_prompt", {
            prompt: "请继续完成剩余任务，并将完整结果写入约定的交付清单文件，全部完成后在文件最后一行单独写 DONE。",
            allow_overwrite_draft: false,
          });
          latest = await this.waitForOneTurn(
            contBefore,
            startTs,
            maxWaitMs,
            autoConfirm,
            project.resolvedMountPath,
            () => {
              autoConfirmations++;
            },
          );
          if (latest.conv_id) activeConvId = latest.conv_id;
        }

        let manifestExists = false;
        let manifestBytes = 0;
        let manifestHasDone = false;
        if (manifestPath && fs.existsSync(manifestPath)) {
          const stat = fs.statSync(manifestPath);
          manifestExists = stat.isFile() && stat.size > 0;
          manifestBytes = stat.size;
          if (manifestExists) {
            manifestHasDone = hasDoneSentinel(fs.readFileSync(manifestPath, "utf8"));
          }
        }

        // Register newly created conversation into pool for future reuse (up to max_tasks_per_conversation)
        let finalTaskCount = leasedSlot?.task_count ?? 1;
        if (activeConvId && !leasedSlot) {
          const reg = this.store.registerSlot({
            conv_id: activeConvId,
            mount_path: project.resolvedMountPath,
            project_name: project.name,
            status: "idle",
            task_count: 1,
            max_tasks_override: maxTasksPerConv,
          });
          finalTaskCount = reg.task_count;
        }

        const result: AskResult = {
          project_name: project.name,
          mounted_path: project.resolvedMountPath,
          conv_id: activeConvId,
          mode: "task",
          model: modelRes.model ?? "Carbon",
          thinking_level: modelRes.thinking_level ?? "default_task_mode",
          reply_id: latest.reply_id,
          reply_text: cleanReplyText(latest.text),
          manifest_path: manifestPath,
          manifest_exists: manifestExists,
          manifest_bytes: manifestBytes,
          manifest_has_done: manifestHasDone,
          auto_confirmations: autoConfirmations,
          auto_continues: autoContinues,
          reused_pool_slot: reusedPoolSlot,
          slot_task_count: finalTaskCount,
          max_tasks_per_conversation: maxTasksPerConv,
        };

        this.store.recordOutcome(id, null);
        this.store.saveTask({
          task_id: id,
          label,
          status: "completed",
          project_name: project.name,
          mount_path: project.resolvedMountPath,
          conv_id: activeConvId,
          manifest_path: manifestPath,
          manifest_exists: manifestExists,
          manifest_bytes: manifestBytes,
          auto_confirmations: autoConfirmations,
          auto_continues: autoContinues,
          created_at: nowIso,
          updated_at: new Date().toISOString(),
        });

        return result;
      } catch (err) {
        const code = extractErrorCode(err);
        if (code === "MAYBE_SENT") {
          slotFinalStatus = "dirty";
        }
        if (code !== "COMPOSER_HAS_DRAFT") {
          this.store.recordOutcome(id, code);
        }
        this.store.saveTask({
          task_id: id,
          label,
          status: "failed",
          project_name: project.name,
          mount_path: project.resolvedMountPath,
          conv_id: activeConvId,
          manifest_path: manifestPath,
          created_at: nowIso,
          updated_at: new Date().toISOString(),
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      } finally {
        if (leasedSlot) {
          this.store.releaseSlot(
            leasedSlot.conv_id,
            slotFinalStatus,
            args.max_tasks_per_conversation ?? this.store.maxTasksPerSlot,
          );
        }
      }
    });

    const effectiveWaitMs = args.background
      ? 2_500
      : Math.max(5_000, Math.min(45_000, (args.wait_seconds ?? this.softTimeoutMs / 1000) * 1000));
    return await this.queue.patient<AskResult>(taskId, effectiveWaitMs);
  }

  /**
   * Pre-send integrity guard: recovers from Gemini Desktop UI refreshes/screen jumps by
   * re-selecting the conversation (if drifted), enforcing Task Mode, re-verifying & re-mounting
   * the target folder, and locking the Carbon model before any initial send or resend.
   */
  private async ensureReadyForSend(
    expectedConvId: string | null,
    mountPath: string,
    targetModel: string,
  ): Promise<{ model?: string; thinking_level?: string }> {
    if (expectedConvId) {
      const cur = await this.bridge.call<{ conv_id?: string | null }>("status");
      if (cur.conv_id !== expectedConvId) {
        await this.bridge.call("select_conversation", { conv_id: expectedConvId });
      }
    }
    await this.bridge.call("ensure_task_mode");
    const mountRes = await this.bridge.call<{ mounted?: boolean }>("mount_folder", { path: mountPath });
    if (mountRes.mounted === false) {
      // Retry once if the first mount attempt raced with a UI refresh
      await sleep(500);
      await this.bridge.call("mount_folder", { path: mountPath });
    }
    return await this.bridge.call<{ model?: string; thinking_level?: string }>("set_model", {
      model: targetModel,
    });
  }

  private async waitForOneTurn(
    baseline: WorkerPollReply,
    startTs: number,
    maxWaitMs: number,
    autoConfirm: boolean,
    mountPath: string,
    onConfirmed: () => void,
  ): Promise<WorkerPollReply> {
    let seenGenerating = false;
    let lastText = "";
    let stableTicks = 0;
    let latest = baseline;
    let reconnectAttempts = 0;
    const turnStart = Date.now();

    while (Date.now() - startTs < maxWaitMs) {
      await sleep(this.pollIntervalMs);
      latest = await this.bridge.call<WorkerPollReply>("poll_reply");

      // Mid-turn disconnect recovery: if folder-chip lost mount while idle/stalled, re-mount automatically
      if (!latest.is_generating && latest.mounted_folder === null && reconnectAttempts < 2) {
        reconnectAttempts++;
        try {
          await this.bridge.call("ensure_task_mode");
          await this.bridge.call("mount_folder", { path: mountPath });
        } catch {
          // Best-effort mid-turn recovery; pre-send guard will also verify before next resend
        }
      }

      if (autoConfirm && latest.confirmation_pending) {
        const confRes = await this.bridge.call<{ clicked?: boolean }>("confirm_tool_card");
        if (confRes.clicked) {
          onConfirmed();
          stableTicks = 0;
          continue;
        }
      }

      if (latest.is_generating) {
        seenGenerating = true;
        stableTicks = 0;
        lastText = cleanReplyText(latest.text);
        continue;
      }

      const hasNewReply =
        latest.reply_count > baseline.reply_count ||
        (latest.reply_id !== null && latest.reply_id !== baseline.reply_id);

      if (!hasNewReply && !seenGenerating && Date.now() - turnStart < 10_000) {
        continue;
      }

      const cleaned = cleanReplyText(latest.text);
      if (cleaned.length > 0 && cleaned === lastText) {
        stableTicks++;
        if (stableTicks >= 2 && (latest.has_copy_button || seenGenerating || hasNewReply)) {
          break;
        }
      } else {
        lastText = cleaned;
        stableTicks = 0;
      }
    }

    return latest;
  }

  public async wait(args: { task_id: string; timeout_seconds?: number }): Promise<PatientResult<AskResult>> {
    const sec = Math.max(5, Math.min(45, args.timeout_seconds ?? 40));
    if (this.queue.getTask(args.task_id)) {
      return await this.queue.patient<AskResult>(args.task_id, sec * 1000);
    }
    // Fallback to persisted disk state if server restarted
    const persisted = this.store.loadTask(args.task_id);
    if (!persisted) {
      throw new Error(`Unknown task_id: ${args.task_id}`);
    }
    return {
      still_working: persisted.status === "running" || persisted.status === "queued",
      task_id: persisted.task_id,
      status: persisted.status,
      elapsed_s: 0,
      error: persisted.error,
    };
  }

  public async readLast(): Promise<Record<string, unknown>> {
    const res = await this.bridge.call<WorkerPollReply>("poll_reply");
    return {
      conv_id: res.conv_id,
      is_generating: res.is_generating,
      confirmation_pending: res.confirmation_pending,
      has_copy_button: res.has_copy_button,
      reply_count: res.reply_count,
      reply_id: res.reply_id,
      text: cleanReplyText(res.text),
    };
  }

  public async close(): Promise<void> {
    await this.bridge.close();
  }
}
