import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type PoolSlotStatus = "idle" | "leased" | "dirty" | "retired";

export interface PoolSlot {
  conv_id: string;
  mount_path: string;
  project_name: string;
  status: PoolSlotStatus;
  task_count: number;
  leased_by_task_id: string | null;
  leased_by_pid: number | null;
  created_at: string;
  last_used_at: string;
}

export function getDefaultMaxTasksPerConversation(): number {
  const raw =
    process.env.DELEGATE_MAX_TASKS_PER_CONVERSATION?.trim() ||
    process.env.GEMINIDOCK_MAX_TASKS_PER_SLOT?.trim();
  if (raw !== undefined && raw !== "") {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed; // 0 means unlimited (no auto-rotation)
    }
  }
  return 3;
}

export interface PersistedTask {
  task_id: string;
  label: string;
  status: "queued" | "running" | "completed" | "failed";
  project_name?: string;
  mount_path?: string;
  conv_id?: string | null;
  manifest_path?: string | null;
  manifest_exists?: boolean;
  manifest_bytes?: number;
  auto_confirmations?: number;
  auto_continues?: number;
  created_at: string;
  updated_at: string;
  error?: string;
}

export interface HealthState {
  paused: boolean;
  pause_reason?: string;
  paused_at?: string;
  recent_failures: Array<{ task_id: string; code: string; at: string }>;
}

export function getDefaultStateDir(): string {
  return (
    process.env.DELEGATE_STATE_DIR?.trim() ||
    process.env.GEMINIDOCK_STATE_DIR?.trim() ||
    path.join(os.homedir(), ".delegate", "state")
  );
}

function isPidAlive(pid: number | null): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

function normalizeMountKey(mountPath: string): string {
  return path.win32.resolve(mountPath).replace(/[\\/]+$/, "").toLowerCase();
}

function atomicWriteJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

function readJsonSafe<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return fallback;
  }
}

export class StateStore {
  public readonly stateDir: string;
  private readonly poolPath: string;
  private readonly tasksDir: string;
  private readonly healthPath: string;
  private readonly pausePath: string;
  private readonly failureStreakLimit: number;
  public readonly maxTasksPerSlot: number;

  constructor(options?: { stateDir?: string; failureStreakLimit?: number; maxTasksPerSlot?: number }) {
    this.stateDir = options?.stateDir ?? getDefaultStateDir();
    this.poolPath = path.join(this.stateDir, "conv_pool.json");
    this.tasksDir = path.join(this.stateDir, "tasks");
    this.healthPath = path.join(this.stateDir, "health.json");
    this.pausePath = path.join(this.stateDir, "paused.json");
    this.failureStreakLimit = options?.failureStreakLimit ?? 3;
    this.maxTasksPerSlot = Math.max(0, options?.maxTasksPerSlot ?? getDefaultMaxTasksPerConversation());
    fs.mkdirSync(this.tasksDir, { recursive: true });
  }

  // ---- Conversation Pool (Multi-project isolation & dead-lease reaping) ----

  private loadSlots(): PoolSlot[] {
    const raw = readJsonSafe<{ slots?: PoolSlot[] }>(this.poolPath, { slots: [] });
    const slots = Array.isArray(raw.slots) ? raw.slots : [];
    let mutated = false;
    for (const s of slots) {
      if (typeof s.task_count !== "number" || !Number.isFinite(s.task_count)) {
        s.task_count = 0;
        mutated = true;
      }
      if (s.status === "leased" && !isPidAlive(s.leased_by_pid)) {
        const exhausted = this.maxTasksPerSlot > 0 && s.task_count >= this.maxTasksPerSlot;
        s.status = exhausted ? "retired" : "idle";
        s.leased_by_task_id = null;
        s.leased_by_pid = null;
        mutated = true;
      }
    }
    if (mutated) this.saveSlots(slots);
    return slots;
  }

  private saveSlots(slots: PoolSlot[]): void {
    atomicWriteJson(this.poolPath, { version: 1, updated_at: new Date().toISOString(), slots });
  }

  public getPoolSlots(mountPath?: string): PoolSlot[] {
    const slots = this.loadSlots();
    if (!mountPath) return slots;
    const key = normalizeMountKey(mountPath);
    return slots.filter((s) => normalizeMountKey(s.mount_path) === key);
  }

  public acquireSlot(mountPath: string, taskId: string, maxTasksOverride?: number): PoolSlot | null {
    const slots = this.loadSlots();
    const key = normalizeMountKey(mountPath);
    const limit = Math.max(0, maxTasksOverride ?? this.maxTasksPerSlot);
    let mutated = false;

    if (limit > 0) {
      for (const s of slots) {
        if (s.status === "idle" && normalizeMountKey(s.mount_path) === key && (s.task_count ?? 0) >= limit) {
          s.status = "retired";
          mutated = true;
        }
      }
    }

    const candidate = slots.find(
      (s) =>
        s.status === "idle" &&
        normalizeMountKey(s.mount_path) === key &&
        (limit === 0 || (s.task_count ?? 0) < limit),
    );
    if (!candidate) {
      if (mutated) this.saveSlots(slots);
      return null;
    }
    candidate.status = "leased";
    candidate.task_count = (candidate.task_count ?? 0) + 1;
    candidate.leased_by_task_id = taskId;
    candidate.leased_by_pid = process.pid;
    candidate.last_used_at = new Date().toISOString();
    this.saveSlots(slots);
    return { ...candidate };
  }

  public registerSlot(input: {
    conv_id: string;
    mount_path: string;
    project_name: string;
    status?: PoolSlotStatus;
    task_count?: number;
    max_tasks_override?: number;
    leased_by_task_id?: string | null;
  }): PoolSlot {
    const slots = this.loadSlots();
    const now = new Date().toISOString();
    const limit = Math.max(0, input.max_tasks_override ?? this.maxTasksPerSlot);
    const existing = slots.find((s) => s.conv_id === input.conv_id);
    if (existing) {
      existing.mount_path = path.win32.resolve(input.mount_path);
      existing.project_name = input.project_name;
      if (typeof input.task_count === "number") {
        existing.task_count = input.task_count;
      }
      const requestedStatus = input.status ?? "idle";
      existing.status =
        requestedStatus === "idle" && limit > 0 && (existing.task_count ?? 0) >= limit
          ? "retired"
          : requestedStatus;
      existing.leased_by_task_id = input.leased_by_task_id ?? null;
      existing.leased_by_pid = existing.status === "leased" ? process.pid : null;
      existing.last_used_at = now;
      this.saveSlots(slots);
      return { ...existing };
    }

    const initialCount = input.task_count ?? 0;
    const requestedStatus = input.status ?? "idle";
    const resolvedStatus: PoolSlotStatus =
      requestedStatus === "idle" && limit > 0 && initialCount >= limit ? "retired" : requestedStatus;

    const slot: PoolSlot = {
      conv_id: input.conv_id,
      mount_path: path.win32.resolve(input.mount_path),
      project_name: input.project_name,
      status: resolvedStatus,
      task_count: initialCount,
      leased_by_task_id: input.leased_by_task_id ?? null,
      leased_by_pid: resolvedStatus === "leased" ? process.pid : null,
      created_at: now,
      last_used_at: now,
    };
    slots.push(slot);
    this.saveSlots(slots);
    return { ...slot };
  }

  public releaseSlot(
    convId: string,
    finalStatus: "idle" | "dirty" | "retired" = "idle",
    maxTasksOverride?: number,
  ): void {
    const slots = this.loadSlots();
    const target = slots.find((s) => s.conv_id === convId);
    if (!target) return;
    const limit = Math.max(0, maxTasksOverride ?? this.maxTasksPerSlot);
    target.status =
      finalStatus === "idle" && limit > 0 && (target.task_count ?? 0) >= limit
        ? "retired"
        : finalStatus;
    target.leased_by_task_id = null;
    target.leased_by_pid = null;
    target.last_used_at = new Date().toISOString();
    this.saveSlots(slots);
  }

  // ---- Task Persistence ----

  public saveTask(task: PersistedTask): void {
    const file = path.join(this.tasksDir, `${task.task_id}.json`);
    atomicWriteJson(file, task);
  }

  public loadTask(taskId: string): PersistedTask | null {
    const file = path.join(this.tasksDir, `${taskId}.json`);
    return readJsonSafe<PersistedTask | null>(file, null);
  }

  public listTasks(limit = 30): PersistedTask[] {
    if (!fs.existsSync(this.tasksDir)) return [];
    const files = fs
      .readdirSync(this.tasksDir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        const full = path.join(this.tasksDir, f);
        return { full, mtime: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, limit);

    const out: PersistedTask[] = [];
    for (const f of files) {
      const parsed = readJsonSafe<PersistedTask | null>(f.full, null);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  // ---- Circuit Breaker ----

  public getHealth(): HealthState {
    const state = readJsonSafe<HealthState>(this.healthPath, {
      paused: false,
      recent_failures: [],
    });
    // Manual removal of paused.json resets circuit breaker
    if (state.paused && !fs.existsSync(this.pausePath)) {
      state.paused = false;
      state.pause_reason = undefined;
      state.paused_at = undefined;
      state.recent_failures = [];
      atomicWriteJson(this.healthPath, state);
    }
    return state;
  }

  public recordOutcome(taskId: string, failureCode: string | null): HealthState {
    const state = this.getHealth();
    if (!failureCode) {
      if (state.recent_failures.length > 0) {
        state.recent_failures = [];
        atomicWriteJson(this.healthPath, state);
      }
      return state;
    }

    state.recent_failures = [
      ...state.recent_failures,
      { task_id: taskId, code: failureCode, at: new Date().toISOString() },
    ].slice(-this.failureStreakLimit);

    if (
      state.recent_failures.length === this.failureStreakLimit &&
      state.recent_failures.every((f) => f.code === failureCode)
    ) {
      state.paused = true;
      state.pause_reason = `Circuit breaker tripped after ${this.failureStreakLimit} consecutive '${failureCode}' failures.`;
      state.paused_at = new Date().toISOString();
      atomicWriteJson(this.pausePath, {
        reason: state.pause_reason,
        code: failureCode,
        at: state.paused_at,
      });
    }

    atomicWriteJson(this.healthPath, state);
    return state;
  }

  public resetCircuitBreaker(): void {
    if (fs.existsSync(this.pausePath)) {
      fs.unlinkSync(this.pausePath);
    }
    atomicWriteJson(this.healthPath, { paused: false, recent_failures: [] });
  }

  // ---- Draft Backup ----

  public backupDraft(text: string): string {
    const file = path.join(this.stateDir, `draft-backup-${Date.now()}-${process.pid}.txt`);
    fs.mkdirSync(this.stateDir, { recursive: true });
    fs.writeFileSync(file, text, { encoding: "utf8", mode: 0o600 });
    return file;
  }
}
