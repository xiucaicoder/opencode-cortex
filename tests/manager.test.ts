import { explicitAdoption, parseExtractionItems } from "../src/extraction.js";
import { expect, test } from "bun:test";
import { createTestRuntime } from "./helpers.js";
import { managerRequest, trackExtraction } from "../src/manager.js";
import { dream } from "../src/dream.js";
import { reportText, filterEntries, listOffset, sourceSession, experienceText, type Filter } from "../src/management-ui.js";

test("native management uses the existing connection, protects versions and retains multiline data", async () => {
  const r = createTestRuntime();
  const call = async (action: string, data = {}) => JSON.parse(await managerRequest(r, JSON.stringify({ action, ...data })));
  try {
    const entry = { title: "操作流程", content: "先保存\n再发布", related_files: ["src/demo.ts"], category: "pitfall" };
    expect((await call("add", entry)).error).toBeUndefined();
    const [m] = (await call("list")).value;
    expect(m).toMatchObject({ ...entry, source: "manual", version: 1 });
    const id = m.id;
    expect((await call("update", { ...entry, id, version: 1, content: "修改内容" })).error).toBeUndefined();
    expect((await call("delete", { id, version: 1 })).error).toContain("版本冲突");
    expect((await call("delete", { id, version: 2 })).error).toBeUndefined();
    expect((await r.store.getById(id))?.status).toBe("archived");
    expect((await call("unarchive", { id, version: 3 })).error).toBeUndefined();
    expect((await call("history", { id })).value).toHaveLength(3);
    expect((await call("restore", { id, version: 4, revision: 1 })).error).toBeUndefined();
    expect((await r.store.getById(id))?.content).toBe(entry.content);
    expect((await call("add", { ...entry, content: "x".repeat(401) })).error).toBeTruthy();
    expect((await call("unknown")).error).toBeTruthy();
  } finally { await r.cleanup(); }
});

test("report scopes metrics to local day and persists Dreaming results without storing titles", async () => {
  const r = createTestRuntime();
  try {
    const now = Date.now();
    const yesterday = new Date(now).setHours(-1);
    await r.store.recordActivity("ok", { added: 32 }, yesterday);
    await trackExtraction(r.store, "old", { status: "ok", added: 32 }, yesterday);
    await r.store.recordActivity("hit", {}, now);
    await r.store.recordActivity("ok", { added: 1 }, now);
    await trackExtraction(r.store, "session-test", { status: "ok", candidates: 4, added: 1, lastTitle: "not-stored",
      rejected: { not_adopted: 2 } }, now);
    await dream(r, async () => "[]", async () => [], new AbortController().signal, now);
    const report = JSON.parse(await managerRequest(r, '{"action":"report"}')).value;
    expect(report).toMatchObject({ added: 1, hits: 1, daily: { candidates: 4, written: 1,
      rejected: { not_adopted: 2, other: 1 } }, dream: { at: now, pairs: 0, changed: 0 }, next: now + 86400000 });
    expect(report.daily.recent).toHaveLength(1);
    expect(JSON.stringify(report)).not.toContain("not-stored");
    expect(reportText(report)).toContain("未写入 3");
    expect(reportText(report)).toContain("未获确认且证据不足 ×2");
  } finally { await r.cleanup(); }
});

test("explicit configuration outcomes must be unambiguous", () => {
  for (const text of ["配置成功了", "实测有效。", "已验证通过", "已生效"])
    expect(explicitAdoption(text)).toBe(true);
  for (const text of ["配置成功了吗？", "还没生效", "配置成功了，但线上不行"])
    expect(explicitAdoption(text)).toBe(false);
});

test("human edits, confirmation and history restore protect manual content", async () => {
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
    const confirmed = await managerRequest(r, JSON.stringify({ action: "confirm", id: "demo", version: 1 }));
    expect(JSON.parse(confirmed).error).toBeUndefined();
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

test("memory browser filters preserve update order, isolate archives and search within a view", async () => {
  const r = createTestRuntime();
  try {
    const entry = { title: "操作流程", content: "先保存\n再发布", related_files: ["src/Demo.ts"], category: "pitfall" };
    await managerRequest(r, JSON.stringify({ action: "add", ...entry }));
    const [m] = (await managerRequest(r, '{"action":"list"}').then(JSON.parse)).value;
    const items = [
      { ...m, id: "a", lastRecalledAt: 10, review_note: "tentative" },
      { ...m, id: "b", lastRecalledAt: 20, kind: "script", title: "导出", conflict: true },
      { ...m, id: "c", lastRecalledAt: 30, status: "archived" },
    ];
    const ids = (filter: Filter, q?: string) => filterEntries(items, filter, q).map(row => row.id);
    expect(ids("recalled")).toEqual(["b", "a"]);
    expect(ids("active", " demo.TS ")).toEqual(["a", "b"]);
    expect(ids("experience", "再发布")).toEqual(["a"]);
    expect(ids("script", "导出")).toEqual(["b"]);
    expect(ids("tentative", "导出")).toEqual([]);
    expect(ids("conflict")).toEqual(["b"]);
    expect(ids("archived")).toEqual(["c"]);
    expect(ids("knowledge")).toEqual([]);
  } finally { await r.cleanup(); }
});

test("continuous list keeps selection visible across scrolling, resizing and filtering", () => {
  expect(listOffset(0, 9, 177, 9)).toBe(1);
  expect(listOffset(1, 10, 177, 9)).toBe(2);
  expect(listOffset(2, 1, 177, 9)).toBe(1);
  expect(listOffset(168, 176, 177, 12)).toBe(165);
  expect(listOffset(168, 0, 0, 9)).toBe(0);
});

test("experience sections and links only display information available in the original", () => {
  expect(experienceText("步骤：保存。验证：回读")).toBe("步骤\n保存。\n\n验证\n回读");
  expect(experienceText("只知道入口")).toBe("只知道入口");
  expect(sourceSession("opencode-session:ses_test123/message:msg_abc")).toBe("ses_test123");
  expect(sourceSession("opencode-session:../../path/message:msg_abc")).toBeUndefined();
  expect(sourceSession(null)).toBeUndefined();
});

test("idle extraction distinguishes facts from experience and cannot invent script attachments", () => {
  const draft = { action: "add", title: "限制", category: "pitfall", content: "只支持文本" };
  const { items } = parseExtractionItems(JSON.stringify(["knowledge", "experience", "script"].map(kind => ({ ...draft, kind }))), 3);
  expect(items.map(m => m.kind)).toEqual(["knowledge", "experience", undefined]);
});
