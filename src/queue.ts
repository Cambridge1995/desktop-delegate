export type TaskStatus = "queued" | "running" | "completed" | "failed";

export interface TaskRecord<T = unknown> {
  id: string;
  label: string;
  status: TaskStatus;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  result?: T;
  error?: string;
}

export interface PatientResult<T> {
  still_working: boolean;
  task_id: string;
  status: TaskStatus;
  elapsed_s: number;
  result?: T;
  error?: string;
}

/**
 * Clean extracted reply text while preserving code block indentation and line endings.
 */
export function cleanReplyText(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(/\r\n/g, "\n")
    .replace(/\uFFFC/g, "") // Object replacement character from UIA TextPattern
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Serial task queue guaranteeing single-writer execution across all MCP clients.
 */
export class SerialTaskQueue {
  private tail: Promise<void> = Promise.resolve();
  private seq = 0;
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly completions = new Map<string, Promise<void>>();
  private activeTaskId: string | null = null;

  public getStats(): {
    active_task_id: string | null;
    queued_count: number;
    total_tasks: number;
  } {
    let queued = 0;
    for (const t of this.tasks.values()) {
      if (t.status === "queued") queued++;
    }
    return {
      active_task_id: this.activeTaskId,
      queued_count: queued,
      total_tasks: this.tasks.size,
    };
  }

  public getTask<T = unknown>(taskId: string): TaskRecord<T> | undefined {
    return this.tasks.get(taskId) as TaskRecord<T> | undefined;
  }

  public enqueue<T>(label: string, fn: (taskId: string) => Promise<T>): { taskId: string; done: Promise<void> } {
    const taskId = `task_${Date.now()}_${++this.seq}`;
    const record: TaskRecord<T> = {
      id: taskId,
      label,
      status: "queued",
      createdAt: Date.now(),
    };
    this.tasks.set(taskId, record);

    const run = this.tail.then(async () => {
      record.status = "running";
      record.startedAt = Date.now();
      this.activeTaskId = taskId;
      try {
        record.result = await fn(taskId);
        record.status = "completed";
      } catch (err) {
        record.error = err instanceof Error ? err.message : String(err);
        record.status = "failed";
      } finally {
        record.finishedAt = Date.now();
        if (this.activeTaskId === taskId) {
          this.activeTaskId = null;
        }
      }
    });

    this.tail = run.catch(() => undefined);
    this.completions.set(taskId, run);
    return { taskId, done: run };
  }

  /**
   * Wait up to softTimeoutMs (default 45s) for a queued/running task to finish.
   * Never cancels the underlying task if the soft timeout fires (prevents MCP 60s timeout).
   */
  public async patient<T>(taskId: string, softTimeoutMs = 45_000): Promise<PatientResult<T>> {
    const record = this.tasks.get(taskId) as TaskRecord<T> | undefined;
    const done = this.completions.get(taskId);
    if (!record || !done) {
      throw new Error(`Unknown task_id: ${taskId}`);
    }

    if (record.status !== "completed" && record.status !== "failed") {
      await Promise.race([
        done,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, softTimeoutMs);
          timer.unref?.();
        }),
      ]);
    }

    const elapsedS = Math.round(((Date.now() - record.createdAt) / 1000) * 10) / 10;
    if (record.status === "completed") {
      return {
        still_working: false,
        task_id: taskId,
        status: "completed",
        elapsed_s: elapsedS,
        result: record.result,
      };
    }
    if (record.status === "failed") {
      return {
        still_working: false,
        task_id: taskId,
        status: "failed",
        elapsed_s: elapsedS,
        error: record.error ?? "Task failed",
      };
    }
    return {
      still_working: true,
      task_id: taskId,
      status: record.status,
      elapsed_s: elapsedS,
    };
  }
}
