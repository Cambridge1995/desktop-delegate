import fs from "node:fs";
import type { AskArgs, AskResult, FollowupArgs, GeminiDockCore } from "./core.js";
import type { PatientResult } from "./queue.js";
import { getDefaultPort, getDefaultTokenPath } from "./server.js";

export class RemoteCore implements GeminiDockCore {
  private readonly baseUrl: string;
  private readonly tokenPath: string;

  constructor(options?: { host?: string; port?: number; tokenPath?: string }) {
    const host = options?.host ?? "127.0.0.1";
    const port = options?.port ?? getDefaultPort();
    this.baseUrl = `http://${host}:${port}`;
    this.tokenPath = options?.tokenPath ?? getDefaultTokenPath();
  }

  private readToken(): string {
    if (!fs.existsSync(this.tokenPath)) {
      throw new Error(`Control plane token not found at ${this.tokenPath}`);
    }
    return fs.readFileSync(this.tokenPath, "utf8").trim();
  }

  public async health(): Promise<{ ok: boolean; role?: string; pid?: number }> {
    const token = this.readToken();
    const res = await fetch(`${this.baseUrl}/health`, {
      method: "GET",
      headers: { "x-geminidock-token": token },
    });
    if (!res.ok) {
      throw new Error(`Owner health check failed with HTTP ${res.status}`);
    }
    return (await res.json()) as { ok: boolean; role?: string; pid?: number };
  }

  private async rpc<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const token = this.readToken();
    const res = await fetch(`${this.baseUrl}/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-geminidock-token": token,
      },
      body: JSON.stringify({ method, params }),
    });
    const body = (await res.json()) as { ok: boolean; data?: T; error?: string };
    if (!res.ok || !body.ok) {
      throw new Error(body.error ?? `Remote RPC '${method}' failed with HTTP ${res.status}`);
    }
    return body.data as T;
  }

  public status(args?: { task_id?: string; all?: boolean }): Promise<Record<string, unknown>> {
    return this.rpc("status", (args ?? {}) as Record<string, unknown>);
  }

  public initProject(args: { workspace: string; name?: string }): Promise<Record<string, unknown>> {
    return this.rpc("initProject", args as Record<string, unknown>);
  }

  public mountProject(args: { workspace: string; new_chat?: boolean }): Promise<Record<string, unknown>> {
    return this.rpc("mountProject", args as Record<string, unknown>);
  }

  public setModel(args: { model?: string }): Promise<Record<string, unknown>> {
    return this.rpc("setModel", args as Record<string, unknown>);
  }

  public ask(args: AskArgs): Promise<PatientResult<AskResult>> {
    return this.rpc("ask", args as unknown as Record<string, unknown>);
  }

  public followup(args: FollowupArgs): Promise<PatientResult<AskResult>> {
    return this.rpc("followup", args as unknown as Record<string, unknown>);
  }

  public wait(args: { task_id: string; timeout_seconds?: number }): Promise<PatientResult<AskResult>> {
    return this.rpc("wait", args as Record<string, unknown>);
  }

  public readLast(): Promise<Record<string, unknown>> {
    return this.rpc("readLast");
  }

  public poolStatus(args?: { workspace?: string }): Promise<Record<string, unknown>> {
    return this.rpc("poolStatus", (args ?? {}) as Record<string, unknown>);
  }

  public poolPrepare(args: { workspace: string; count?: number }): Promise<Record<string, unknown>> {
    return this.rpc("poolPrepare", args as Record<string, unknown>);
  }
}
