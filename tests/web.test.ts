import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveMemories } from "../src/web.js";
import { createRuntime } from "../src/runtime.js";
import { explicitAdoption } from "../src/extraction.js";

test("viewer opens read-only, checks origin and guards versioned writes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-web-"));
  const storagePath = join(dir, "store");
  mkdirSync(join(dir, ".opencode"));
  writeFileSync(
    join(dir, ".opencode", "opencode-cortex.jsonc"),
    JSON.stringify({ storagePath, databaseEncryptionEnabled: false }),
  );
  const { url, stop } = serveMemories(dir);
  try {
    expect(new URL(url).hostname).toBe("127.0.0.1");
    expect((await fetch(url)).headers.get("cache-control")).toBe("no-store");
    const data = url + "data";
    expect((await fetch(new URL("/data", url))).status).toBe(404);
    expect((await fetch(data, { method: "POST" })).status).toBe(403);
    expect((await fetch(data, { headers: { Origin: "https://example.org" } })).status).toBe(403);
    expect(await (await fetch(data)).json()).toMatchObject({ items: [] });
    expect(existsSync(storagePath)).toBe(false);
    const r = createRuntime(dir);
    try {
      const vector = new Float32Array(768);
      vector[0] = 1;
      await r.store.insert(
        {
          id: "demo",
          title: "配置发布",
          content: "先保存，再发布",
          category: "pitfall",
          related_files: [],
          source: "manual",
          source_ref: null,
          status: "active",
          review_note: null,
          version: 1,
          created_at: 1,
          updated_at: 2,
        },
        vector,
      );
      await r.store.recordRecalls(["demo"], 3);
      await r.store.archive("demo", 1, 4);
    } finally {
      await r.service.close();
    }
    expect(await (await fetch(data)).json()).toMatchObject({
      items: [
        { id: "demo", status: "archived", created_at: 1, updated_at: 4, lastRecalledAt: 3, recallCount: 1 },
      ],
    });
    const origin = new URL(url).origin;
    const post = (body: object, from = origin) =>
      fetch(url + "write", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: from },
        body: JSON.stringify(body),
      });
    const restore = { action: "unarchive", id: "demo", version: 2 };
    expect((await post(restore, "https://example.org")).status).toBe(403);
    expect((await post(restore)).status).toBe(200);
    expect((await post({ action: "delete", id: "demo", version: 2 })).status).toBe(409);
    expect((await post({ action: "delete", id: "demo", version: 3 })).status).toBe(200);
    expect(await (await fetch(url + "history?id=demo")).json()).toHaveLength(3);
    expect(
      (
        await post({
          action: "add",
          title: "test",
          category: "pitfall",
          content: "a".repeat(401),
          related_files: [],
        })
      ).status,
    ).toBe(400);
  } finally {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("explicit configuration outcomes must be unambiguous", () => {
  for (const text of ["配置成功了", "实测有效。", "已验证通过", "已生效"])
    expect(explicitAdoption(text)).toBe(true);
  for (const text of ["配置成功了吗？", "还没生效", "配置成功了，但线上不行"])
    expect(explicitAdoption(text)).toBe(false);
});

test("human edits, confirmation and history restore protect manual content", async () => {
  const { createTestRuntime } = await import("./helpers.js");
  const r = createTestRuntime();
  try {
    await r.store.insert(
      {
        id: "demo",
        title: "配置发布",
        content: "保存",
        category: "pitfall",
        related_files: [],
        source: "auto",
        source_ref: "test",
        status: "active",
        review_note: "tentative",
        version: 1,
        created_at: 1,
        updated_at: 2,
      },
      await r.embedder.embed("保存"),
    );
    await r.service.manage("confirm", "demo", 1);
    expect(await r.store.getById("demo")).toMatchObject({ source: "manual", review_note: null, version: 2 });
    await r.service.mutate(
      { action: "update", id: "demo", version: 2, title: "发布", content: "保存并发布", category: "pitfall" },
      "human",
    );
    await r.service.manage("restore", "demo", 3, 1);
    expect(await r.store.getById("demo")).toMatchObject({ source: "manual", content: "保存", version: 4 });
    await expect(r.service.manage("restore", "demo", 3, 1)).rejects.toThrow("版本冲突");
    await expect(
      r.service.mutate(
        { action: "update", id: "demo", version: 4, title: "覆盖", content: "新规则", category: "pitfall" },
        "auto",
      ),
    ).rejects.toThrow("不能修改");
  } finally {
    await r.cleanup();
  }
});
