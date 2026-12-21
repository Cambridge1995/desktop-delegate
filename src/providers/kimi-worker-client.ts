import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");

export interface KimiWorkerStatus {
  running: boolean;
  a11yEnabled: boolean;
  hwnd?: string;
  minimized?: boolean;
  inWorkMode: boolean;
  isGenerating: boolean;
  needsApproval: boolean;
  approvalButtons: string[];
  conversationTitle: string;
  permissionMode: string;
  ready?: boolean;
  exePath?: string;
  message?: string;
}

export interface KimiDispatchResponse {
  dispatched: boolean;
  workspace: string;
  conversationTitle: string;
}

interface PendingReq {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class KimiWorkerClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private pending = new Map<string, PendingReq>();
  private reqCounter = 0;
  private serialTail: Promise<void> = Promise.resolve();
  private readonly workerExePath: string;

  constructor(workerExePath?: string) {
    this.workerExePath = workerExePath ?? path.join(REPO_ROOT, "bin", "KimiUiaWorker.exe");
  }

  private ensureProcess(): ChildProcessWithoutNullStreams {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return this.proc;
    }

    if (!fs.existsSync(this.workerExePath)) {
      throw new Error(
        `KimiUiaWorker.exe not found at ${this.workerExePath}. Run 'npm run build:worker' first.`
      );
    }

    const child = spawn(this.workerExePath, [], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed) as {
          id?: string;
          ok?: boolean;
          data?: unknown;
          error?: string;
        };
        const id = msg.id ?? "";
        const entry = this.pending.get(id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(id);
        if (msg.ok) {
          entry.resolve(msg.data);
        } else {
          entry.reject(new Error(msg.error || "Unknown Kimi UIA worker error"));
        }
      } catch {
        // Ignore non-JSON lines
      }
    });

    child.on("exit", (code) => {
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`KimiUiaWorker exited unexpectedly (code=${code ?? "null"})`));
        this.pending.delete(id);
      }
      this.proc = null;
    });

    this.proc = child;
    return child;
  }

  private runSerial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.serialTail.then(fn, fn);
    this.serialTail = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  public call<T>(
    action: string,
    payload: Record<string, unknown> = {},
    timeoutMs = 45_000
  ): Promise<T> {
    return this.runSerial<T>(async () => {
      const child = this.ensureProcess();
      const id = `kimi-req-${++this.reqCounter}`;
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`Kimi UIA worker action '${action}' timed out after ${timeoutMs}ms`));
        }, timeoutMs);

        this.pending.set(id, {
          resolve: (val) => resolve(val as T),
          reject,
          timer,
        });

        child.stdin.write(JSON.stringify({ id, action, payload }) + "\n", "utf8");
      });
    });
  }

  public dispose(): void {
    if (this.proc && !this.proc.killed) {
      this.proc.kill();
    }
    this.proc = null;
  }
}
