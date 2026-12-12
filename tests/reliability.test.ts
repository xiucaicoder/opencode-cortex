import { expect, test } from "bun:test";
import { createTestRuntime } from "./helpers.js";
import { ExtractionQueue } from "../src/extraction-queue.js";
import { runAutoExtraction } from "../src/extraction.js";
import { MemoryStore } from "../src/store.js";

async function eventually(done: () => Promise<boolean>) {
  for (let i = 0; i < 150; i++) {
    if (await done()) return;
    await Bun.sleep(20);
  }
  throw Error("queue did not settle");
}

const conclusion = "订单导出任务在高峰期单次拉取超过 5000 条会触发慢查询锁表，必须按天分批导出。";
for (const reply of ["再看看其他原因", "对，但是这个还没确认", "好的？", "按这个改？", "对", "好的，按这个改"]) {
  test("ground assistant conclusion against adjacent reply " + reply, async () => {
    const r = createTestRuntime();
    const expected = ["对", "好的，按这个改"].includes(reply);
    try {
      const messages = [
        { id: "u", type: "user", text: "帮我看看订单导出是如何导致锁表的，排查一下这个问题并给出建议。" },
        { id: "a", type: "assistant", text: conclusion },
      ];
      const deps = {
        service: r.service, getMessages: async () => messages, readPrompt: () => "extract",
        generate: async () => JSON.stringify([{ action: "add", title: "导出分批", category: "pitfall",
          content: conclusion, evidence_quote: conclusion, confidence: "confirmed" }]),
      };
      if (expected) {
        expect(await runAutoExtraction("s", r.config, deps)).toMatchObject({ status: "ok", added: 0 });
      }
      messages.push({ id: "reply", type: "user", text: reply });
      expect(await runAutoExtraction("s", r.config, deps)).toMatchObject({ status: "ok", added: expected ? 1 : 0 });
      if (expected) expect((await r.service.listActive())[0]?.tentative).toBe(true);
    } finally { await r.cleanup(); }
  });
}

test("restart restores pending work and drains intermediate batches without another idle", async () => {
  const r = createTestRuntime();
  const first = new ExtractionQueue(r.store, r.config.autoExtract, async () => { throw Error(); });
  let calls = 0;
  const second = new ExtractionQueue(r.store, r.config.autoExtract, async () => {
    calls++;
    if (calls === 1) return { status: "skipped", reason: "no_user_text", hasMore: true };
    if (calls === 2) return { status: "ok", hasMore: true, added: 2 };
    return { status: "ok", updated: 1, skippedItems: 2, duplicates: 1 };
  });
  try {
    await first.idle("s", null);
    await first.close();
    const job = (await r.store.pendingJobs())[0]!;
    await r.store.reschedule({ ...job, due: Date.now() });
    await second.restore();
    await eventually(async () => !(await r.store.pendingJobs()).length);
    expect(calls).toBe(3);
    expect(await r.store.activityStats()).toMatchObject({ successful: 2, added: 2, updated: 1, duplicates: 1 });
  } finally { await second.close(); await r.cleanup(); }
});

test("transient error retries without user activity", async () => {
  const r = createTestRuntime();
  let calls = 0;
  const queue = new ExtractionQueue(r.store, { ...r.config.autoExtract, debounceSeconds: 0,
    failureBackoffMinutes: [0] }, async () => ++calls === 1 ? { status: "failed" } : { status: "ok" });
  try {
    await queue.idle("s", null);
    await eventually(async () => !(await r.store.pendingJobs()).length);
    expect(calls).toBe(2);
    expect(await r.store.activityStats()).toMatchObject({ failed: 1, successful: 1 });
  } finally { await queue.close(); await r.cleanup(); }
});

test("pause, deletion and stale acknowledgments preserve newer idle", async () => {
  const r = createTestRuntime();
  let calls = 0;
  const queue = new ExtractionQueue(r.store, { ...r.config.autoExtract, debounceSeconds: 0 },
    async () => { calls++; return { status: "ok" }; });
  try {
    await queue.idle("s", null);
    queue.pause("s");
    const job = (await r.store.pendingJobs())[0]!;
    await Bun.sleep(30);
    expect(calls).toBe(0);
    await r.store.enqueue({ ...job, token: "new" });
    await r.store.removeJob("s", job.token);
    expect(await r.store.reschedule(job)).toBe(false);
    expect((await r.store.pendingJobs())[0]?.token).toBe("new");
    await queue.remove("s");
    expect(await r.store.pendingJobs()).toHaveLength(0);
  } finally { await queue.close(); await r.cleanup(); }
});

test("read-only stats use a rolling seven-day window and nearest-rank P95", async () => {
  const r = createTestRuntime();
  const reader = new MemoryStore({ dbPath: r.dbPath, dimensions: 768, model: "fake-embedder",
    dtype: "q8", pooling: "cls", encryption: null, readOnly: true });
  try {
    const now = Date.now();
    await r.store.recordActivity("ok", { added: 9 }, now - 8 * 86400000);
    for (let i = 1; i <= 20; i++) await r.store.recordActivity(i === 1 ? "miss" : "hit", { ms: i }, now);
    await r.service.close();
    expect(await reader.activityStats(now)).toMatchObject({ hits: 19, misses: 1, added: 0, mean: 11, p95: 19 });
  } finally { await reader.close(); await r.cleanup(); }
});

test("exhausting retries stops the timer without advancing the checkpoint", async () => {
  const r = createTestRuntime();
  const queue = new ExtractionQueue(r.store, { ...r.config.autoExtract, debounceSeconds: 0,
    failureBackoffMinutes: [0] }, async () => ({ status: "failed", reason: "generate" }));
  try {
    await r.service.setSessionState("s", "previous", 10);
    await queue.idle("s", null);
    await eventually(async () => !(await r.store.pendingJobs()).length);
    expect((await r.store.activityStats())?.failed).toBe(2);
    expect((await r.service.getSessionState("s")).last_extracted_message_id).toBe("previous");
  } finally { await queue.close(); await r.cleanup(); }
});

test("a question cannot become confirmed just because the model quotes a fragment", async () => {
  const r = createTestRuntime();
  try {
    const result = await runAutoExtraction("s", r.config, {
      service: r.service, readPrompt: () => "extract",
      getMessages: async () => [{ id: "m", type: "user", text: "是不是" + conclusion + "？" }],
      generate: async () => JSON.stringify([{ action: "add", title: "导出分批", category: "pitfall",
        content: conclusion, evidence_quote: conclusion, confidence: "confirmed", evidence_index: 1 }]),
    });
    expect(result).toMatchObject({ status: "ok", added: 0, skippedItems: 1 });
  } finally { await r.cleanup(); }
});
