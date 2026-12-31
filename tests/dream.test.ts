import { afterEach, expect, test } from "bun:test";
import { dream } from "../src/dream.js";
import { createTestRuntime } from "./helpers.js";
import type { MemoryRecord } from "../src/store.js";

const day = 86400000;
const now = Date.now() + 1000;
const controller = new AbortController();
let r: ReturnType<typeof createTestRuntime>;
afterEach(async () => { await r?.cleanup(); });

async function seed(content = "订单支付后扣减库存", extra: Partial<MemoryRecord> = {}) {
  r = createTestRuntime();
  await r.service.ready();
  const a: MemoryRecord = {
    id: "a", title: "库存扣减", category: "domain_rule", content: "订单提交时扣减库存",
    source: "auto", source_ref: "opencode-session:s/message:a", related_files: ["a.ts"],
    version: 1, created_at: 10, updated_at: 10, status: "active", review_note: null,
  };
  const b: MemoryRecord = { ...a, id: "b", content, updated_at: 20, created_at: 20,
    related_files: ["b.ts"], source_ref: "opencode-session:s/message:b", ...extra };
  for (const m of [a,b]) {
    await r.store.insert(m, await r.embedder.embed(m.content));
    await r.store.recordEvidenceTime(m.id,m.created_at);
  }
  return {a,b};
}

const run = (label: string, text = "", at = now) => dream(r, async () => JSON.stringify([label]),
  async () => [{id:"b",type:"user",text,time:{created:20}}],controller.signal,at);

test("dedup archives one version and retains both file links", async () => {
  await seed("订单提交时扣减库存");
  await run("duplicate");
  expect(await r.store.listActive()).toMatchObject([{id:"b",version:2,related_files:["a.ts","b.ts"]}]);
  expect(await r.store.listHistory("a")).toHaveLength(1);
});

test("complementary facts preserve both original clauses and re-embed", async () => {
  await seed("订单取消时释放库存");
  await run("merge");
  expect(await r.store.listActive()).toMatchObject([{content:"订单提交时扣减库存\n订单取消时释放库存"}]);
  expect(await r.store.listHistory("b")).toHaveLength(1);
});

test("explicit correction must match the newer original user message", async () => {
  const { b } = await seed();
  await run("conflict", "更正：" + b.content);
  expect(await r.store.listActive()).toMatchObject([{id:"b",content:b.content}]);
  expect(await r.store.listConflicts()).toHaveLength(0);
});

test("unsupported correction records a non-blocking conflict and never overwrites", async () => {
  await seed();
  await run("conflict", "更正：别的规则");
  expect(await r.store.listActive()).toHaveLength(2);
  expect(await r.store.listConflictSummaries()).toMatchObject([{id:"a",blocksRecall:false}]);
});

test("a complete local user correction needs no host session", async () => {
  const { b } = await seed(undefined, { source_ref: "local:user" });
  await r.store.setMeta("source.b", JSON.stringify({
    messages: [{ id: "1", role: "user", text: "更正：" + b.content }], truncated: false,
  }));
  await run("conflict");
  expect(await r.store.listActive()).toMatchObject([{ id: "b", content: b.content }]);
});

for (const patch of [{source:"manual"}, {source:"import"}, {review_note:"tentative"}] as const) {
  test("excludes " + JSON.stringify(patch), async () => {
    await seed("订单提交时扣减库存", patch);
    await dream(r, async () => { throw Error("unexpected call"); }, async () => [], controller.signal, now);
    expect(await r.store.listActive()).toHaveLength(2);
  });
}

test("stale versions and new conflicts cannot be silently archived", async () => {
  const {a,b} = await seed();
  await r.store.recordConflict(a.id,1,{title:a.title,content:"待确认",category:a.category,source_ref:"x",blocksRecall:false});
  expect(await r.service.consolidate(a,b,"merge",controller.signal)).toBe(false);
  await r.store.clearConflicts(a.id,1);
  await r.store.update({...b,content:"用户改动"},1,await r.embedder.embed("用户改动"));
  expect(await r.service.consolidate(a,b,"merge",controller.signal)).toBe(false);
  expect(await r.store.listActive()).toHaveLength(2);
});

test("daily throttle persists and unchanged rows are not replayed", async () => {
  await seed();
  let calls = 0;
  for (const at of [now,now+100,now+day]) {
    await dream(r, async () => {calls++; return '["skip"]';}, async () => [],controller.signal,at);
  }
  expect(calls).toBe(1);
});

test("a prompt during generation prevents all writes", async () => {
  await seed();
  const cancel = new AbortController();
  await dream(r, async () => {cancel.abort(); return '["merge"]';},async () => [],cancel.signal,now);
  expect(await r.store.listActive()).toHaveLength(2);
  expect(await r.store.getMeta("dream.cursor")).toBeNull();
  await run("merge", "", now + 3600000);
  expect(await r.store.listActive()).toHaveLength(1);
});

test("malformed output cannot change data or advance the cursor", async () => {
  await seed();
  await expect(run("delete")).rejects.toThrow();
  expect(await r.store.getMeta("dream.cursor")).toBeNull();
  expect(await r.store.listActive()).toHaveLength(2);
});

test("a mislabeled near-duplicate cannot erase a negation", async () => {
  await seed("订单提交时不扣减库存");
  await run("duplicate");
  expect(await r.store.listActive()).toHaveLength(2);
});

test("similar wording can be deduplicated without copying model prose", async () => {
  await seed("订单提交时扣减库存。");
  await run("duplicate");
  expect(await r.store.listActive()).toMatchObject([{content:"订单提交时扣减库存。"}]);
});

test("number mismatch cannot turn a duplicate into an automatic correction", async () => {
  await seed("订单提交时扣减库存 5 件");
  await run("duplicate","更正：订单提交时扣减库存 5 件");
  expect(await r.store.listActive()).toHaveLength(2);
  expect(await r.store.listConflictSummaries()).toHaveLength(1);
});

test("dry run, disabled dreaming and disabled extraction never claim a day", async () => {
  await seed();
  r.config.autoCaptureDryRun = true;
  await run("merge");
  r.config.autoCaptureDryRun = false;
  r.config.dreaming = false;
  await run("merge");
  r.config.dreaming = true;
  r.config.autoExtract.enabled = false;
  await run("merge");
  expect(await r.store.getMeta("dream.last")).toBeNull();
  expect(await r.store.listActive()).toHaveLength(2);
});

test("ties in the ten-row scan continue on the next day", async () => {
  const {b} = await seed();
  for(let i=0;i<12;i++) await r.store.insert({...b,id:"z"+i},await r.embedder.embed("x"));
  const first = await r.store.dreamCandidates(0,"",now,0.75);
  expect(first.cursor.at).toBe(20);
  const second = await r.store.dreamCandidates(first.cursor.at,first.cursor.id,now+day,0.75);
  expect(second.pairs.length).toBeGreaterThan(0);
  expect(second.cursor.at).toBe(now+day);
});

test("changed secret rules exclude old data before prompting", async () => {
  await seed();
  r.config.blockedPatterns=["订单提交"];
  await dream(r,async () => { throw Error("should not send"); }, async () => [],controller.signal,now);
  expect(await r.store.listActive()).toHaveLength(2);
});

test("oversized merge leaves both rows intact", async () => {
  await seed("库存".repeat(401));
  await run("merge");
  expect(await r.store.listActive()).toHaveLength(2);
  expect(await r.store.listHistory("b")).toHaveLength(0);
});

test("archive failure rolls back the rewrite and its history", async () => {
  await seed("订单取消时释放库存");
  const original = r.store.inTransaction.bind(r.store);
  r.store.inTransaction = fn => original(async tx => {
    tx.archive = async () => 0;
    return fn(tx);
  });
  await expect(run("merge")).rejects.toThrow("stale dream source");
  expect(await r.store.listActive()).toHaveLength(2);
  expect(await r.store.listHistory("b")).toHaveLength(0);
  expect(await r.store.getMeta("dream.cursor")).toBeNull();
});

test("equal evidence times prefer the more recently updated version", async () => {
  const {a} = await seed("订单提交时扣减库存。",{created_at:10});
  await r.store.update({...a,updated_at:30},1,await r.embedder.embed(a.content));
  await run("duplicate");
  expect(await r.store.listActive()).toMatchObject([{id:"a"}]);
});

test("even a model merge verdict cannot collapse different titles", async () => {
  await seed("订单取消后释放库存",{title:"订单取消"});
  await run("merge");
  expect(await r.store.listActive()).toHaveLength(2);
});

test("concurrent passes share a claim and a failed pass can retry", async () => {
  await seed();
  await expect(run("bad")).rejects.toThrow();
  let calls = 0;
  const generate = async () => { calls++; await Bun.sleep(20); return '["skip"]'; };
  const attempt = () => dream(r,generate,async () => [],controller.signal,now+1000);
  await Promise.all([attempt(),attempt()]);
  expect(calls).toBe(1);
  expect(await r.store.getMeta("dream.last")).toBe(String(now+1000));
});
