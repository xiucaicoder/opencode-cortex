import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRuntime } from "../src/runtime.js";
import { MemoryService } from "../src/memory-service.js";
import { MemoryStore } from "../src/store.js";
import { formatAutoRecallBlock } from "../src/inject.js";
import { FakeEmbedder } from "./helpers.js";

function fixture(encrypted = false) {
  const root = mkdtempSync(join(tmpdir(), "cortex-shared-"));
  const services: MemoryService[] = [];
  function open(name: string, legacy = false) {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    const runtime = createRuntime(dir, { storagePath: join(root, "data"), databaseEncryptionEnabled: encrypted,
      databaseEncryptionKey: encrypted ? "ab".repeat(32) : undefined, embeddingModel: "fake-embedder",
      embeddingDtype: "q8", embeddingDimensions: 768 });
    const { config, project } = runtime;
    const store = legacy ? new MemoryStore({
      dbPath: join(root, "data", "projects", project.key + ".db"), dimensions: 768, model: "fake-embedder",
      dtype: "q8", pooling: "cls", encryption: encrypted ? { cipher: config.databaseEncryptionCipher, hexkey: "ab".repeat(32) } : null,
    }) : runtime.store;
    const service = new MemoryService(config, project, store, new FakeEmbedder());
    services.push(service);
    return { service, store, project };
  }
  return { open, root, async close() {
    for (const service of services) await service.close();
    rmSync(root, { recursive: true, force: true });
  } };
}

const entry = { title: "网关续期", category: "pitfall", content: "网关续期先检查材料", related_files: ["src/config.ts"] };
const job = { session_id: "same", token: "token", due: 10, retries: 0, model: null };

test("shared search ranks local hits first, but isolates writes, file matches, overviews and idle jobs", async () => {
  const f = fixture();
  try {
    const a = f.open("orders"), b = f.open("payments");
    expect(a.project.dbPath).toBe(b.project.dbPath);
    expect(a.project.key).not.toBe(b.project.key);
    await Promise.all([a.service.ready(), b.service.ready()]);
    const first = await a.service.mutate({ action: "add", ...entry });
    const remote = await b.service.searchForAutoRecall(entry.title);
    expect(remote[0]).toMatchObject({ id: first.id, project_name: "orders" });
    expect(formatAutoRecallBlock(remote).block).toContain("来源:orders");
    expect(await b.service.recallByFile("src/config.ts")).toEqual([]);
    expect(await b.service.search(entry.title, 5, true)).toEqual([]);
    await expect(b.service.mutate({ action: "update", id: first.id, version: 1, ...entry }, "auto")).rejects.toThrow("来源项目");
    const second = await b.service.mutate({ action: "add", ...entry });
    expect((await b.service.search(entry.title)).map(h => h.id)).toEqual([second.id, first.id]);
    expect((await a.service.search(entry.title))[0]?.id).toBe(first.id);
    expect((await b.service.listTitles(1))[0]?.id).toBe(second.id);
    expect((await b.service.recallByFile("src/config.ts")).map(h => h.id)).toEqual([second.id]);
    await a.service.setOverview("orders only");
    expect(await b.service.getOverview()).toBe("");
    await a.store.setMeta("dream.last", "100");
    expect(await b.store.getMeta("dream.last")).toBeNull();
    await a.store.enqueue(job);
    await b.store.enqueue({ ...job, token: "b" });
    await a.service.setSessionState("same", "msg-a", 1);
    expect((await b.service.getSessionState("same")).last_extracted_message_id).toBeNull();
    await b.store.removeJob("same");
    expect(await a.store.pendingJobs()).toEqual([job]);
    expect(await b.store.pendingJobs()).toEqual([]);
  } finally { await f.close(); }
});

for (const encrypted of [false, true]) test("legacy merge preserves colliding IDs, script, history, stats and session ownership, encrypted=" + encrypted, async () => {
  const f = fixture(encrypted);
  try {
    for (const name of ["a", "b"]) {
      const old = f.open(name, true);
      await old.service.importRecord({ ...entry, id: "12345678" });
      await old.service.mutate({ ...entry, action: "update", id: "12345678", version: 1, title: name }, "human");
      await old.store.setMeta("script.12345678", JSON.stringify({ path: name + ".py", code: "print(1)" }));
      await old.store.setMeta("source.12345678", JSON.stringify({
        messages: [{ id: "1", role: "user", text: name }], truncated: false,
      }));
      await old.store.recordRecalls(["12345678"]);
      await old.service.setOverview(name);
      await old.store.enqueue({ ...job, token: name });
      await old.service.setSessionState("same", "msg-" + name, 1);
      await old.service.close();
    }
    const { store, service } = f.open("a");
    const rows = await service.listActive();
    expect(store.migrationFailures).toBe(0);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map(m => m.id)).size).toBe(2);
    for (const m of rows) {
      expect(m.project_name).toBe(m.title);
      expect((await service.script(m.id)).path).toBe(m.title + ".py");
      expect((await service.getSourceSnapshot(m.id))?.messages[0]?.text).toBe(m.title);
      expect((await service.listHistory(m.id))[0]?.title).toBe(entry.title);
      expect((await service.getRecallStats()).get(m.id)?.recallCount).toBe(1);
    }
    expect(await service.getOverview()).toBe("a");
    expect((await service.search("网关续期")).length).toBe(2);
    expect((await store.pendingJobs()).map(j => j.token)).toEqual(["a"]);
    expect((await service.getSessionState("same")).last_extracted_message_id).toBe("msg-a");
    expect(await service.createDailyBackup()).toBe(true);
    await service.close();
    const reopened = f.open("b");
    expect(await reopened.service.listActive()).toHaveLength(2);
    expect(await reopened.service.getOverview()).toBe("b");
    expect((await reopened.store.pendingJobs())[0]?.token).toBe("b");
  } finally { await f.close(); }
});

test("an incompatible legacy store is retained, reported and retried without duplicating other projects", async () => {
  const f = fixture();
  try {
    for (const name of ["good", "bad"]) {
      const old = f.open(name, true);
      await old.service.mutate({ action: "add", ...entry }, "human");
      if (name === "bad") await old.store.setMeta("embedding_model", "different");
      await old.service.close();
    }
    const initial = f.open("good");
    expect(await initial.service.listActive()).toHaveLength(1);
    expect(initial.store.migrationFailures).toBe(1);
    await initial.service.close();
    const { connect } = await import("@tursodatabase/database");
    const db = await connect(join(f.root, "data", "projects", f.open("bad").project.key + ".db"));
    try {
      expect(await db.all("SELECT id FROM memories")).toHaveLength(1);
      await db.run("UPDATE project_meta SET value='fake-embedder' WHERE key='embedding_model'");
    } finally { await db.close(); }
    const retry = f.open("good");
    expect((await retry.service.listActive()).map(m => m.project_name).sort()).toEqual(["bad", "good"]);
    expect(retry.store.migrationFailures).toBe(0);
  } finally { await f.close(); }
});

test("Dreaming and expiry cannot change another project's memories", async () => {
  const f = fixture();
  try {
    const a = f.open("orders"), b = f.open("payments");
    for (const runtime of [a, b]) {
      await runtime.service.mutate({ action: "add", ...entry }, "auto");
    }
    expect((await a.store.dreamCandidates(0, "", Date.now() + 1000, 0)).pairs).toHaveLength(0);
    await a.store.insert({ ...entry, category: "pitfall", id: "tentative", source: "auto", source_ref: null,
      status: "active", review_note: "tentative", version: 1, created_at: 1, updated_at: 1 }, await new FakeEmbedder().embed("x"));
    expect(await b.store.archiveStaleTentative(100, 200)).toBe(0);
    expect(await a.store.archiveStaleTentative(100, 200)).toBe(1);
  } finally { await f.close(); }
});
