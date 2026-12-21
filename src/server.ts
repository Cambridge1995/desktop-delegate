import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { GeminiDockCore } from "./core.js";

export interface ControlPlaneOptions {
  port?: number;
  host?: string;
  tokenPath?: string;
}

export function getDefaultPort(): number {
  const raw = process.env.GEMINIDOCK_PORT;
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed > 0 && parsed < 65536) {
      return parsed;
    }
  }
  return 8788;
}

export function getDefaultTokenPath(): string {
  return path.join(os.homedir(), ".geminidock", "token");
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8").trim();
        resolve(text ? (JSON.parse(text) as Record<string, unknown>) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

export class ControlPlaneServer {
  private readonly host: string;
  private readonly port: number;
  private readonly tokenPath: string;
  private readonly token: string;
  private server: http.Server | null = null;

  constructor(private readonly core: GeminiDockCore, options?: ControlPlaneOptions) {
    this.host = options?.host ?? "127.0.0.1";
    this.port = options?.port ?? getDefaultPort();
    this.tokenPath = options?.tokenPath ?? getDefaultTokenPath();
    this.token = crypto.randomBytes(24).toString("hex");
  }

  public getToken(): string {
    return this.token;
  }

  public getPort(): number {
    return this.port;
  }

  /**
   * Attempt to become the singleton Owner by binding 127.0.0.1:<port>.
   * Returns true if this process became Owner, false if EADDRINUSE (another Owner exists).
   */
  public async tryStart(): Promise<boolean> {
    const server = http.createServer(async (req, res) => {
      res.setHeader("Content-Type", "application/json; charset=utf-8");

      const auth = req.headers["x-geminidock-token"];
      if (auth !== this.token) {
        res.statusCode = 401;
        res.end(JSON.stringify({ ok: false, error: "Unauthorized" }));
        return;
      }

      if (req.method === "GET" && req.url === "/health") {
        res.statusCode = 200;
        res.end(JSON.stringify({ ok: true, role: "owner", pid: process.pid }));
        return;
      }

      if (req.method === "POST" && req.url === "/rpc") {
        try {
          const body = await readJsonBody(req);
          const method = String(body.method ?? "");
          const params = (body.params ?? {}) as Record<string, unknown>;
          const result = await this.dispatch(method, params);
          res.statusCode = 200;
          res.end(JSON.stringify({ ok: true, data: result }));
        } catch (err) {
          res.statusCode = 500;
          res.end(
            JSON.stringify({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        }
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: "Not Found" }));
    });

    const bound = await new Promise<boolean>((resolve, reject) => {
      server.once("error", (err: NodeJS.ErrnoException) => {
        if (err.code === "EADDRINUSE") {
          resolve(false);
        } else {
          reject(err);
        }
      });
      server.listen(this.port, this.host, () => {
        resolve(true);
      });
    });

    if (!bound) {
      server.close();
      return false;
    }

    this.server = server;
    fs.mkdirSync(path.dirname(this.tokenPath), { recursive: true });
    fs.writeFileSync(this.tokenPath, this.token, { encoding: "utf8", mode: 0o600 });
    return true;
  }

  private async dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "status":
        return await this.core.status(params as { task_id?: string; all?: boolean });
      case "initProject":
        return await this.core.initProject(params as { workspace: string; name?: string });
      case "mountProject":
        return await this.core.mountProject(params as { workspace: string; new_chat?: boolean });
      case "setModel":
        return await this.core.setModel(params as { model?: string });
      case "ask":
        return await this.core.ask(params as never);
      case "followup":
        return await this.core.followup(params as never);
      case "wait":
        return await this.core.wait(params as { task_id: string; timeout_seconds?: number });
      case "readLast":
        return await this.core.readLast();
      case "poolStatus":
        return await this.core.poolStatus(params as { workspace?: string });
      case "poolPrepare":
        return await this.core.poolPrepare(params as { workspace: string; count?: number });
      default:
        throw new Error(`Unknown RPC method: ${method}`);
    }
  }

  public async close(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }
}
