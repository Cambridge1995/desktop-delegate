/**
 * Global transient UI mutex shared across all DesktopProviders.
 *
 * Only held during the brief 1-2s UI dispatch window (mounting folder dialog,
 * pasting prompt via clipboard, clicking Send) so multiple desktop apps never
 * collide on Windows clipboard, foreground focus, or #32770 dialogs.
 *
 * Once dispatched, the mutex is released immediately so Gemini, Kimi, and
 * future Electron harnesses execute their tasks concurrently in the background.
 */
export class GlobalUiMutex {
  private tail: Promise<void> = Promise.resolve();
  private activeOwner: string | null = null;

  public get currentOwner(): string | null {
    return this.activeOwner;
  }

  public async runExclusive<T>(owner: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });

    await prev;
    this.activeOwner = owner;
    try {
      return await fn();
    } finally {
      this.activeOwner = null;
      release();
    }
  }
}
