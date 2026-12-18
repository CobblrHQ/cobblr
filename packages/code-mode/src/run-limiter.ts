// How often one connection may run scripts, and how many run at once on the
// server. A script is bounded by its own limits; this bounds a loop of
// scripts, which is what an injected record that says "run this again" is.

export interface RunLimiterOptions {
  /** Runs one connection may start in a window. */
  perWindow: number;
  windowMs: number;
  /** Runs one connection may have going at once. */
  perConnection: number;
  /** Runs the whole process may have going at once: each is a process. */
  overall: number;
}

export const DEFAULT_RUN_LIMITS: RunLimiterOptions = { perWindow: 20, windowMs: 60_000, perConnection: 2, overall: 8 };

export type Entry = { ok: true; leave: () => void } | { ok: false; message: string };

export class RunLimiter {
  private readonly opts: RunLimiterOptions;
  private readonly starts = new Map<string, number[]>();
  private readonly running = new Map<string, number>();
  private total = 0;
  private readonly now: () => number;

  constructor(opts: Partial<RunLimiterOptions> = {}, now: () => number = Date.now) {
    this.opts = { ...DEFAULT_RUN_LIMITS, ...opts };
    this.now = now;
  }

  enter(key: string): Entry {
    const t = this.now();
    const recent = (this.starts.get(key) ?? []).filter((s) => t - s < this.opts.windowMs);
    if (recent.length >= this.opts.perWindow) {
      const wait = Math.max(1, Math.ceil((recent[0]! + this.opts.windowMs - t) / 1000));
      this.starts.set(key, recent);
      return { ok: false, message: `Too many scripts from this connection: ${this.opts.perWindow} a minute. Try again in ${wait} second${wait === 1 ? "" : "s"}, and read more per script.` };
    }
    if ((this.running.get(key) ?? 0) >= this.opts.perConnection) {
      return { ok: false, message: `This connection already has ${this.opts.perConnection} scripts running. Wait for one to finish.` };
    }
    if (this.total >= this.opts.overall) {
      return { ok: false, message: "The server is running as many scripts as it allows. Try again in a moment." };
    }
    recent.push(t);
    this.starts.set(key, recent);
    this.running.set(key, (this.running.get(key) ?? 0) + 1);
    this.total++;
    let left = false;
    return {
      ok: true,
      leave: () => {
        if (left) return;
        left = true;
        this.total--;
        const n = (this.running.get(key) ?? 1) - 1;
        if (n <= 0) this.running.delete(key);
        else this.running.set(key, n);
      },
    };
  }
}
