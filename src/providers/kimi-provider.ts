import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getDefaultMaxTasksPerConversation, getDefaultStateDir } from "../state-store.js";
import {
  KimiWorkerClient,
  type KimiDispatchResponse,
  type KimiWorkerStatus,
} from "./kimi-worker-client.js";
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

interface KimiQueueEntry {
  taskId: string;
  isFollowup: boolean;
  promptText: string;
  permissionMode: string;
  model: string;
  autoRestartIfNoA11y: boolean;
  forceNewChat: boolean;
  maxTasksPerConversation: number;
}

export function getDefaultKimiModel(): string {
  const env = process.env.KIMI_DEFAULT_MODEL?.trim();
  return env !== undefined && env !== "" ? env : "K3.2 Flash";
}

interface KimiWorkspaceConvState {
  conversationTitle: string;
  taskCount: number;
  updatedAt: string;
}

export interface KimiWorkerLike {
  call<T>(action: string, payload?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  dispose(): void;
}

export class KimiDesktopProvider implements DesktopProvider {
  public readonly descriptor: ProviderDescriptor = {
    id: "kimi",
    displayName: "Kimi Desktop (Work Mode)",
    description:
      "Drives official Kimi Windows Desktop (Electron) in Work Mode via native UIA with local workspace mounting, clipboard protection, .kimi-task Handoff, and approval dialog safety guard.",
    capabilities: {
      workspaceMount: true,
      fileHandoff: true,
      followup: true,
      approvalGuard: true,
      silentBackground: true,
      transport: "electron-uia",
    },
  };

  private readonly worker: KimiWorkerLike;
  private readonly uiMutex: GlobalUiMutex;
  private readonly tasks = new Map<string, DelegateTaskRecord>();
  private readonly queue: KimiQueueEntry[] = [];
  private readonly maxTasksPerConversation: number;
  private readonly rotationStatePath: string;
  private workspaceConvs = new Map<string, KimiWorkspaceConvState>();
  private activeTaskId: string | null = null;
  private pumping = false;

  constructor(options: {
    uiMutex: GlobalUiMutex;
    worker?: KimiWorkerLike;
    maxTasksPerConversation?: number;
    stateDir?: string;
  }) {
    this.uiMutex = options.uiMutex;
    this.worker = options.worker ?? new KimiWorkerClient();
    this.maxTasksPerConversation = Math.max(
      0,
      options.maxTasksPerConversation ?? getDefaultMaxTasksPerConversation()
    );
    const stateDir = options.stateDir ?? getDefaultStateDir();
    this.rotationStatePath = path.join(stateDir, "kimi_conv_rotation.json");
    this.loadRotationState();
  }

  private normalizeWorkspaceKey(workspace: string): string {
    return path.win32.resolve(workspace).replace(/[\\/]+$/, "").toLowerCase();
  }

  private loadRotationState(): void {
    try {
      if (!fs.existsSync(this.rotationStatePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.rotationStatePath, "utf8")) as {
        workspaces?: Record<string, KimiWorkspaceConvState>;
      };
      if (raw.workspaces) {
        for (const [k, v] of Object.entries(raw.workspaces)) {
          this.workspaceConvs.set(k, v);
        }
      }
    } catch {
      // Ignore corrupt state file
    }
  }

  private saveRotationState(): void {
    try {
      fs.mkdirSync(path.dirname(this.rotationStatePath), { recursive: true });
      const obj: Record<string, KimiWorkspaceConvState> = {};
      for (const [k, v] of this.workspaceConvs.entries()) {
        obj[k] = v;
      }
      fs.writeFileSync(
        this.rotationStatePath,
        JSON.stringify({ version: 1, workspaces: obj }, null, 2) + "\n",
        "utf8"
      );
    } catch {
      // Best-effort persistence
    }
  }

  public ownsTask(taskId: string): boolean {
    return this.tasks.has(taskId) || taskId.startsWith("kimi-");
  }

  private generateTaskId(): string {
    const ts = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
    const rand = crypto.randomBytes(3).toString("hex");
    return `kimi-${ts}-${rand}`;
  }

  private buildHandoffPrompt(userPrompt: string, relResultPath: string, relDonePath: string): string {
    return [
      userPrompt.trim(),
      "",
      "---",
      "【本地文件交付协议（必须严格执行）】",
      `1. 请将本次任务的完整 Markdown 结果写入工作目录下的 \`${relResultPath}\`。`,
      `2. 确认 \`${relResultPath}\` 写入完成后，在工作目录下创建一个空文件 \`${relDonePath}\` 作为任务完成标记。`,
      "3. 在写入 `result.md` 之前不要提前创建 `DONE` 文件。",
    ].join("\n");
  }

  public async dispatch(req: DelegateDispatchRequest): Promise<DelegateTaskRecord> {
    const workspace = path.resolve(req.workspace);
    fs.mkdirSync(workspace, { recursive: true });

    const taskId = req.task_id?.trim() || this.generateTaskId();
    const taskDir = path.join(workspace, ".kimi-task", taskId);
    fs.mkdirSync(taskDir, { recursive: true });

    const relResult = req.output_file?.trim() || `.kimi-task/${taskId}/result.md`;
    const resultFile = path.isAbsolute(relResult) ? relResult : path.join(workspace, relResult);
    fs.mkdirSync(path.dirname(resultFile), { recursive: true });

    const doneFile = path.join(taskDir, "DONE");
    const relDone = `.kimi-task/${taskId}/DONE`;
    try { fs.rmSync(resultFile, { force: true }); } catch {}
    try { fs.rmSync(doneFile, { force: true }); } catch {}

    const record: DelegateTaskRecord = {
      task_id: taskId,
      provider: "kimi",
      workspace,
      state: "queued",
      round: 1,
      conversation_title: "",
      result_file: resultFile,
      done_file: doneFile,
      created_at: new Date().toISOString(),
    };
    this.tasks.set(taskId, record);

    const fullPrompt = this.buildHandoffPrompt(req.prompt, relResult.replace(/\\/g, "/"), relDone);
    this.queue.push({
      taskId,
      isFollowup: false,
      promptText: fullPrompt,
      permissionMode: req.permission_mode ?? "",
      model: req.model?.trim() || getDefaultKimiModel(),
      autoRestartIfNoA11y: req.auto_restart_if_no_a11y ?? false,
      forceNewChat: Boolean(req.new_chat),
      maxTasksPerConversation: Math.max(
        0,
        req.max_tasks_per_conversation ?? this.maxTasksPerConversation
      ),
    });

    await this.pumpQueue();
    return this.tasks.get(taskId)!;
  }

  public async followup(req: DelegateFollowupRequest): Promise<DelegateTaskRecord> {
    const record = this.tasks.get(req.task_id);
    if (!record) {
      throw new Error(`Unknown Kimi task_id: ${req.task_id}`);
    }

    const nextRound = record.round + 1;
    const taskDir = path.join(record.workspace, ".kimi-task", record.task_id);
    const roundDir = path.join(taskDir, `round-${nextRound}`);
    fs.mkdirSync(roundDir, { recursive: true });

    const nextResult = path.join(roundDir, "result.md");
    const nextDone = path.join(roundDir, "DONE");
    try { fs.rmSync(nextResult, { force: true }); } catch {}
    try { fs.rmSync(nextDone, { force: true }); } catch {}

    record.round = nextRound;
    record.result_file = nextResult;
    record.done_file = nextDone;
    record.state = "queued";
    record.error = undefined;
    record.approval_buttons = undefined;
    record.completed_at = undefined;

    const relResult = `.kimi-task/${record.task_id}/round-${nextRound}/result.md`;
    const relDone = `.kimi-task/${record.task_id}/round-${nextRound}/DONE`;
    const fullPrompt = this.buildHandoffPrompt(req.prompt, relResult, relDone);

    this.queue.push({
      taskId: record.task_id,
      isFollowup: true,
      promptText: fullPrompt,
      permissionMode: "",
      model: getDefaultKimiModel(),
      autoRestartIfNoA11y: false,
      forceNewChat: false,
      maxTasksPerConversation: this.maxTasksPerConversation,
    });

    await this.pumpQueue();
    return record;
  }

  private async pumpQueue(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      if (this.activeTaskId) {
        const active = this.tasks.get(this.activeTaskId);
        if (active) {
          if (active.done_file && fs.existsSync(active.done_file)) {
            active.state = "completed";
            active.completed_at = active.completed_at ?? new Date().toISOString();
            this.activeTaskId = null;
          } else if (active.state === "completed" || active.state === "failed") {
            this.activeTaskId = null;
          }
        } else {
          this.activeTaskId = null;
        }
      }

      if (this.activeTaskId || this.queue.length === 0) return;

      const next = this.queue.shift()!;
      const record = this.tasks.get(next.taskId);
      if (!record) return;

      this.activeTaskId = record.task_id;
      record.state = "running";
      record.started_at = new Date().toISOString();

      try {
        // Acquire global transient UI mutex ONLY during the ~1-2s dispatch interaction.
        await this.uiMutex.runExclusive("kimi:dispatch", async () => {
          const ready = await this.worker.call<KimiWorkerStatus>("ensure_ready", {
            autoRestart: next.autoRestartIfNoA11y,
          });
          if (!ready.a11yEnabled) {
            throw new Error(
              ready.message ||
                "Kimi Desktop is running without --force-renderer-accessibility. Restart it with --force-renderer-accessibility."
            );
          }

          if (next.isFollowup) {
            await this.worker.call("followup_task", {
              prompt: next.promptText,
              conversationTitle: record.conversation_title ?? "",
              model: next.model,
            });
          } else {
            const wsKey = this.normalizeWorkspaceKey(record.workspace);
            const prevConv = this.workspaceConvs.get(wsKey);
            const reachedLimit = Boolean(
              next.maxTasksPerConversation > 0 &&
                prevConv &&
                prevConv.taskCount >= next.maxTasksPerConversation
            );
            const canReuse = Boolean(
              !next.forceNewChat && prevConv && prevConv.conversationTitle && !reachedLimit
            );

            if (canReuse && prevConv) {
              const isolatedPrompt = `[独立新任务：请忽略本对话此前历史消息，仅执行下方当前任务]\n\n${next.promptText}`;
              await this.worker.call("followup_task", {
                prompt: isolatedPrompt,
                conversationTitle: prevConv.conversationTitle,
                model: next.model,
              });
              prevConv.taskCount += 1;
              prevConv.updatedAt = new Date().toISOString();
              this.saveRotationState();
              record.conversation_title = prevConv.conversationTitle;
              record.conversation_task_count = prevConv.taskCount;
              record.rotated_new_chat = false;
            } else {
              const res = await this.worker.call<KimiDispatchResponse>("dispatch_task", {
                workspace: record.workspace,
                prompt: next.promptText,
                permissionMode: next.permissionMode,
                model: next.model,
                newTask: true,
              });
              const newTitle = res.conversationTitle || "";
              record.conversation_title = newTitle;
              record.conversation_task_count = 1;
              record.rotated_new_chat = Boolean(reachedLimit || next.forceNewChat);
              this.workspaceConvs.set(wsKey, {
                conversationTitle: newTitle,
                taskCount: 1,
                updatedAt: new Date().toISOString(),
              });
              this.saveRotationState();
            }
          }
        });
      } catch (err) {
        record.state = "failed";
        record.error = err instanceof Error ? err.message : String(err);
        this.activeTaskId = null;
      }
    } finally {
      this.pumping = false;
    }
  }

  public async status(
    taskId?: string
  ): Promise<ProviderStatusSnapshot & { task?: DelegateTaskRecord }> {
    await this.pumpQueue();
    const kimi = await this.worker.call<KimiWorkerStatus>("probe_status", {});

    if (this.activeTaskId) {
      const active = this.tasks.get(this.activeTaskId);
      if (active) {
        if (kimi.conversationTitle && !active.conversation_title) {
          active.conversation_title = kimi.conversationTitle;
          const wsKey = this.normalizeWorkspaceKey(active.workspace);
          const convState = this.workspaceConvs.get(wsKey);
          if (convState && !convState.conversationTitle) {
            convState.conversationTitle = kimi.conversationTitle;
            this.saveRotationState();
          }
        }
        if (active.done_file && fs.existsSync(active.done_file)) {
          active.state = "completed";
          active.completed_at = active.completed_at ?? new Date().toISOString();
          this.activeTaskId = null;
          await this.pumpQueue();
        } else if (kimi.needsApproval) {
          active.state = "needs_approval";
          active.approval_buttons = kimi.approvalButtons;
        } else if (active.state === "needs_approval" && !kimi.needsApproval) {
          active.state = "running";
          active.approval_buttons = undefined;
        }
      }
    }

    const targetId = taskId ?? this.activeTaskId ?? undefined;
    let task: DelegateTaskRecord | undefined;
    if (targetId && this.tasks.has(targetId)) {
      const rec = this.tasks.get(targetId)!;
      if (rec.done_file && fs.existsSync(rec.done_file) && rec.state !== "completed") {
        rec.state = "completed";
        rec.completed_at = rec.completed_at ?? new Date().toISOString();
      }
      task = { ...rec };
    }

    return {
      provider: "kimi",
      displayName: this.descriptor.displayName,
      running: Boolean(kimi.running),
      ready: Boolean(kimi.running && kimi.a11yEnabled),
      is_generating: Boolean(kimi.isGenerating),
      needs_approval: Boolean(kimi.needsApproval),
      approval_buttons: kimi.approvalButtons ?? [],
      active_task_id: this.activeTaskId,
      queued_task_ids: this.queue.map((q) => q.taskId),
      details: kimi as unknown as Record<string, unknown>,
      task,
    };
  }

  public async wait(
    taskId: string,
    options?: { timeoutSeconds?: number; pollIntervalMs?: number }
  ): Promise<DelegateWaitResult> {
    const rec = this.tasks.get(taskId);
    if (!rec) {
      throw new Error(`Unknown Kimi task_id: ${taskId}`);
    }

    const timeoutMs = (options?.timeoutSeconds ?? 300) * 1000;
    const pollMs = options?.pollIntervalMs ?? 2500;
    const deadline = Date.now() + timeoutMs;
    let idleWithResultCount = 0;

    while (Date.now() < deadline) {
      const st = await this.status(taskId);
      const current = this.tasks.get(taskId)!;

      if (current.state === "completed" || (current.done_file && fs.existsSync(current.done_file))) {
        current.state = "completed";
        current.completed_at = current.completed_at ?? new Date().toISOString();
        if (this.activeTaskId === taskId) {
          this.activeTaskId = null;
          await this.pumpQueue();
        }
        const preview =
          current.result_file && fs.existsSync(current.result_file)
            ? fs.readFileSync(current.result_file, "utf8").slice(0, 600)
            : undefined;
        return {
          task: { ...current },
          timed_out: false,
          needs_approval: false,
          result_preview: preview,
          provider_status: st,
        };
      }

      if (current.state === "failed") {
        return {
          task: { ...current },
          timed_out: false,
          needs_approval: false,
          provider_status: st,
        };
      }

      // Safety boundary: never auto-approve high-risk permission prompts.
      if (st.needs_approval) {
        current.state = "needs_approval";
        current.approval_buttons = st.approval_buttons;
        return {
          task: { ...current },
          timed_out: false,
          needs_approval: true,
          provider_status: st,
        };
      }

      if (
        current.state === "running" &&
        !st.is_generating &&
        current.result_file &&
        fs.existsSync(current.result_file) &&
        fs.statSync(current.result_file).size > 0
      ) {
        idleWithResultCount++;
        if (idleWithResultCount >= 2) {
          current.state = "completed";
          current.completed_at = new Date().toISOString();
          if (this.activeTaskId === taskId) {
            this.activeTaskId = null;
            await this.pumpQueue();
          }
          const preview = fs.readFileSync(current.result_file, "utf8").slice(0, 600);
          return {
            task: { ...current },
            timed_out: false,
            needs_approval: false,
            result_preview: preview,
            provider_status: st,
          };
        }
      } else {
        idleWithResultCount = 0;
      }

      await new Promise((r) => setTimeout(r, pollMs));
    }

    const finalSt = await this.status(taskId);
    return {
      task: { ...this.tasks.get(taskId)! },
      timed_out: true,
      needs_approval: finalSt.needs_approval,
      provider_status: finalSt,
    };
  }

  public async readResult(taskId: string, workspace?: string): Promise<DelegateReadResult> {
    const rec = this.tasks.get(taskId);
    let resultFile: string;
    let doneFile: string;

    if (rec && rec.result_file && rec.done_file) {
      resultFile = rec.result_file;
      doneFile = rec.done_file;
    } else if (workspace) {
      const taskDir = path.join(path.resolve(workspace), ".kimi-task", taskId);
      resultFile = path.join(taskDir, "result.md");
      doneFile = path.join(taskDir, "DONE");
    } else {
      throw new Error(
        `Unknown Kimi task_id '${taskId}'. Provide 'workspace' if reading from a previous session.`
      );
    }

    if (!fs.existsSync(resultFile)) {
      throw new Error(`Kimi result file not found yet: ${resultFile}`);
    }

    return {
      task_id: taskId,
      provider: "kimi",
      result_file: resultFile,
      done_exists: fs.existsSync(doneFile),
      content: fs.readFileSync(resultFile, "utf8"),
    };
  }

  public close(): void {
    this.worker.dispose();
  }
}
