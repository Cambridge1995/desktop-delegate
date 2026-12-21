import type {
  BuiltinProviderId,
  DelegateDispatchRequest,
  DelegateFollowupRequest,
  DelegateReadResult,
  DelegateTaskRecord,
  DelegateWaitResult,
  DesktopProvider,
  ProviderDescriptor,
  ProviderStatusSnapshot,
} from "./types.js";
import { GlobalUiMutex } from "./ui-mutex.js";

/**
 * Multi-provider Desktop Delegate Orchestrator.
 *
 * Manages a pluggable registry of Electron/Windows desktop AI providers
 * (Gemini, Kimi, and future Codex / ZCode / Claude / DeepSeek harnesses),
 * coordinates transient UI dispatch via GlobalUiMutex, and runs execution
 * & waiting concurrently across distinct desktop apps.
 */
export class DelegateOrchestrator {
  public readonly uiMutex: GlobalUiMutex;
  private readonly providers = new Map<string, DesktopProvider>();
  private readonly taskToProvider = new Map<string, string>();

  constructor(uiMutex?: GlobalUiMutex) {
    this.uiMutex = uiMutex ?? new GlobalUiMutex();
  }

  public register(provider: DesktopProvider): void {
    this.providers.set(provider.descriptor.id, provider);
  }

  public listProviders(): ProviderDescriptor[] {
    return Array.from(this.providers.values()).map((p) => p.descriptor);
  }

  public getProvider(id: BuiltinProviderId): DesktopProvider {
    const p = this.providers.get(id);
    if (!p) {
      const available = Array.from(this.providers.keys()).join(", ");
      throw new Error(`Unknown provider '${id}'. Registered providers: [${available}]`);
    }
    return p;
  }

  private resolveProviderForTask(taskId: string, explicitProvider?: BuiltinProviderId): DesktopProvider {
    if (explicitProvider) {
      return this.getProvider(explicitProvider);
    }
    const mapped = this.taskToProvider.get(taskId);
    if (mapped && this.providers.has(mapped)) {
      return this.providers.get(mapped)!;
    }
    for (const p of this.providers.values()) {
      if (p.ownsTask(taskId)) {
        return p;
      }
    }
    throw new Error(
      `Could not resolve provider for task_id '${taskId}'. Specify 'provider' explicitly.`
    );
  }

  public async dispatch(req: DelegateDispatchRequest): Promise<DelegateTaskRecord> {
    const provider = this.getProvider(req.provider);
    const rec = await provider.dispatch(req);
    this.taskToProvider.set(rec.task_id, provider.descriptor.id);
    return rec;
  }

  /**
   * Dispatches multiple tasks across different desktop providers (e.g., Gemini + Kimi).
   * Transient UI interactions are automatically serialized by GlobalUiMutex (~1-2s each),
   * while actual task execution runs concurrently in the background across providers.
   */
  public async dispatchBatch(
    requests: DelegateDispatchRequest[]
  ): Promise<{
    dispatched: DelegateTaskRecord[];
    failed: Array<{ index: number; provider: string; error: string }>;
  }> {
    const dispatched: DelegateTaskRecord[] = [];
    const failed: Array<{ index: number; provider: string; error: string }> = [];

    // Submit sequentially through each provider (each holds GlobalUiMutex briefly and returns immediately)
    for (let i = 0; i < requests.length; i++) {
      const req = requests[i]!;
      try {
        const rec = await this.dispatch({ ...req, background: req.background ?? true });
        dispatched.push(rec);
      } catch (err) {
        failed.push({
          index: i,
          provider: req.provider,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return { dispatched, failed };
  }

  public async status(options?: {
    provider?: BuiltinProviderId;
    task_id?: string;
  }): Promise<{
    providers: Record<string, ProviderStatusSnapshot & { task?: DelegateTaskRecord }>;
    task?: DelegateTaskRecord;
  }> {
    if (options?.task_id) {
      const p = this.resolveProviderForTask(options.task_id, options.provider);
      const snap = await p.status(options.task_id);
      return {
        providers: { [p.descriptor.id]: snap },
        task: snap.task,
      };
    }

    if (options?.provider) {
      const p = this.getProvider(options.provider);
      const snap = await p.status();
      return { providers: { [p.descriptor.id]: snap } };
    }

    const entries = await Promise.all(
      Array.from(this.providers.entries()).map(async ([id, p]) => {
        try {
          const snap = await p.status();
          return [id, snap] as const;
        } catch (err) {
          return [
            id,
            {
              provider: id,
              displayName: p.descriptor.displayName,
              running: false,
              ready: false,
              is_generating: false,
              needs_approval: false,
              approval_buttons: [],
              active_task_id: null,
              queued_task_ids: [],
              details: { error: err instanceof Error ? err.message : String(err) },
            } satisfies ProviderStatusSnapshot,
          ] as const;
        }
      })
    );

    return { providers: Object.fromEntries(entries) };
  }

  public async wait(options: {
    task_id?: string;
    task_ids?: string[];
    provider?: BuiltinProviderId;
    timeout_seconds?: number;
    poll_interval_ms?: number;
  }): Promise<{ results: DelegateWaitResult[]; all_completed: boolean; any_needs_approval: boolean }> {
    const ids = options.task_ids?.length
      ? options.task_ids
      : options.task_id
        ? [options.task_id]
        : [];
    if (ids.length === 0) {
      throw new Error("Either task_id or task_ids must be provided.");
    }

    // Wait concurrently across all providers!
    const results = await Promise.all(
      ids.map(async (id) => {
        const p = this.resolveProviderForTask(id, options.provider);
        return p.wait(id, {
          timeoutSeconds: options.timeout_seconds,
          pollIntervalMs: options.poll_interval_ms,
        });
      })
    );

    return {
      results,
      all_completed: results.every((r) => r.task.state === "completed"),
      any_needs_approval: results.some((r) => r.needs_approval),
    };
  }

  public async readResult(options: {
    task_id: string;
    provider?: BuiltinProviderId;
    workspace?: string;
  }): Promise<DelegateReadResult> {
    const p = this.resolveProviderForTask(options.task_id, options.provider);
    return p.readResult(options.task_id, options.workspace);
  }

  public async followup(req: DelegateFollowupRequest & { provider?: BuiltinProviderId }): Promise<DelegateTaskRecord> {
    const p = this.resolveProviderForTask(req.task_id, req.provider);
    const rec = await p.followup(req);
    this.taskToProvider.set(rec.task_id, p.descriptor.id);
    return rec;
  }

  public async close(): Promise<void> {
    for (const p of this.providers.values()) {
      if (p.close) {
        await p.close();
      }
    }
  }
}
