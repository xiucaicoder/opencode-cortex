import { randomUUID } from "node:crypto";
import type { CortexConfig } from "./config.js";
import { failureBackoffMs, type ExtractionOutcome } from "./extraction.js";
import { log } from "./logger.js";
import type { ExtractionJob, MemoryStore } from "./store.js";

/** One worker per project runtime. A newer idle replaces the token, so
 * finishing an old request cannot acknowledge a newer turn. */
export class ExtractionQueue {
  private jobs = new Map<string, ExtractionJob>();
  private timer?: ReturnType<typeof setTimeout>;
  private worker?: Promise<void>;
  private closed = false;

  constructor(
    private store: MemoryStore,
    private config: CortexConfig["autoExtract"],
    private run: (job: ExtractionJob) => Promise<ExtractionOutcome>
  ) {}

  async restore(): Promise<void> {
    if (!this.config.enabled) return;
    for (const job of await this.store.pendingJobs()) this.jobs.set(job.session_id, job);
    this.arm();
  }

  pause(id: string): void {
    this.jobs.delete(id);
    this.arm();
  }

  async remove(id: string): Promise<void> {
    this.pause(id);
    await this.store.removeJob(id);
  }

  async idle(id: string, model: string | null): Promise<void> {
    if (this.closed || !this.config.enabled) return;
    const job = { session_id: id, token: randomUUID(), model, retries: 0,
      due: Date.now() + this.config.debounceSeconds * 1000 };
    this.jobs.set(id, job);
    try {
      await this.store.enqueue(job);
    } finally {
      this.arm();
    }
  }

  private arm(): void {
    clearTimeout(this.timer);
    if (this.closed || this.worker || !this.jobs.size) return;
    const job = [...this.jobs.values()].reduce((a,b) => a.due <= b.due ? a : b);
    this.timer = setTimeout(() => {
      if (this.jobs.get(job.session_id) !== job || this.closed) return;
      this.worker = this.process(job).catch(() => {
        log("extraction queue storage failure");
        job.due = Date.now() + 60_000;
      }).finally(() => {
        this.worker = undefined;
        this.arm();
      });
    }, Math.min(2147483647, Math.max(0, job.due - Date.now())));
    this.timer.unref?.();
  }

  private async process(job: ExtractionJob): Promise<void> {
    const id = job.session_id;
    let result: ExtractionOutcome;
    try {
      result = await this.run(job);
    } catch {
      result = { status: "failed", reason: "session" };
    }
    if (result.status !== "skipped") {
      await this.store.recordActivity(result.dryRun ? "dry" : result.status, result)
        .catch(() => log("extraction metrics unavailable"));
    }
    if (this.closed || this.jobs.get(id) !== job) return;
    let next = result.retryAt;
    if (result.hasMore) {
      job.retries = 0;
      next = Date.now();
    } else if (result.status === "failed") {
      const limit = this.config.failureBackoffMinutes.length || 1;
      if (job.retries < limit) {
        job.retries++;
        next = Date.now() + Math.max(1000, failureBackoffMs(this.config, result.attempts ?? job.retries));
      } else {
        log("extraction retries exhausted", { session_id: id, reason: result.reason });
      }
    }
    if (next !== undefined) {
      job.due = next;
      if (await this.store.reschedule(job)) return;
    } else {
      await this.store.removeJob(id, job.token);
    }
    if (this.jobs.get(id) === job) this.jobs.delete(id);
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.timer);
    await this.worker;
  }
}
