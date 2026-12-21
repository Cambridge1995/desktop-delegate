import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

export interface WorkerResponse<T = Record<string, unknown>> {
  id: string | null;
  ok: boolean;
  data?: T;
  error?: {
    code: string;
    message: string;
  };
}

interface PendingRequest {
  resolve: (value: WorkerResponse) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class UiaBridge {
  private readonly workerExePath: string;
  private readonly selectorsPath: string;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private seq = 0;
  private closed = false;

  constructor(options?: { workerExePath?: string; selectorsPath?: string }) {
    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    const repoRoot = path.resolve(thisDir, "..");
    this.workerExePath = options?.workerExePath ?? path.join(repoRoot, "bin", "UiaWorker.exe");
    this.selectorsPath = options?.selectorsPath ?? path.join(repoRoot, "config", "selectors.json");
  }

  private ensureStarted(): void {
    if (this.closed) {
      throw new Error("UiaBridge has been closed.");
    }
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return;
    }
    if (!fs.existsSync(this.workerExePath)) {
      throw new Error(`UiaWorker.exe not found at ${this.workerExePath}. Run 'npm run build' first.`);
    }

    const args: string[] = [];
    if (fs.existsSync(this.selectorsPath)) {
      args.push("--selectors", this.selectorsPath);
    }

    const child = spawn(this.workerExePath, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    this.proc = child;
    this.rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });

    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: WorkerResponse;
      try {
        parsed = JSON.parse(trimmed) as WorkerResponse;
      } catch {
        return;
      }
      if (parsed.id && this.pending.has(parsed.id)) {
        const p = this.pending.get(parsed.id)!;
        this.pending.delete(parsed.id);
        clearTimeout(p.timer);
        p.resolve(parsed);
      }
    });

    child.on("exit", (code, signal) => {
      const err = new Error(`UiaWorker exited unexpectedly (code=${code}, signal=${signal})`);
      for (const [id, p] of this.pending.entries()) {
        clearTimeout(p.timer);
        p.reject(err);
        this.pending.delete(id);
      }
      if (this.proc === child) {
        this.proc = null;
        this.rl?.close();
        this.rl = null;
      }
    });

    child.on("error", (err) => {
      for (const [id, p] of this.pending.entries()) {
        clearTimeout(p.timer);
        p.reject(err);
        this.pending.delete(id);
      }
    });
  }

  public async call<T = Record<string, unknown>>(
    cmd: string,
    params: Record<string, unknown> = {},
    timeoutMs = 20_000,
  ): Promise<T> {
    this.ensureStarted();
    const id = `req_${++this.seq}`;
    const payload = JSON.stringify({ id, cmd, params }) + "\n";

    const response = await new Promise<WorkerResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`UiaWorker command '${cmd}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });

      if (!this.proc || !this.proc.stdin.writable) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error("UiaWorker stdin is not writable."));
        return;
      }
      this.proc.stdin.write(payload, "utf8");
    });

    if (!response.ok) {
      const code = response.error?.code ?? "WORKER_ERROR";
      const msg = response.error?.message ?? "Unknown worker error";
      const err = new Error(`[${code}] ${msg}`);
      (err as Error & { code?: string }).code = code;
      throw err;
    }

    return (response.data ?? {}) as T;
  }

  public async close(): Promise<void> {
    this.closed = true;
    if (this.proc && this.proc.exitCode === null) {
      try {
        this.proc.stdin.write(JSON.stringify({ id: "exit", cmd: "exit", params: {} }) + "\n");
      } catch {
        // ignore
      }
      setTimeout(() => {
        if (this.proc && this.proc.exitCode === null) {
          this.proc.kill();
        }
      }, 300);
    }
    this.rl?.close();
    this.rl = null;
  }
}
