import { test, expect } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "@opencode/plugin/promise/plugin";
import { LEARN_PROMPT } from "../src/learning.js";
import { registerMemoryTools } from "../src/tools.js";
import type { RawSessionMessage } from "../src/extraction.js";
import { createTestRuntime } from "./helpers.js";

const user = { type: "user", id: "u", text: "请写一个检查脚本并运行验证。" };
const filePath = "scripts/check.py";
const code = 'import pathlib\npathlib.Path("should-not-run.txt").write_text("x")\nprint("检查通过")';
const tool = (name: string, input: object, text: string, status = "completed") => ({
  type: "tool", name, state: { status, input, content: [{ type: "text", text }] },
});
const assistant = (...content: object[]) => ({ type: "assistant", id: "a", content });
const scriptArgs = {
  action: "learn", kind: "script", title: "检查脚本", content: "用途：检查环境。参数：无。依赖：Python。验证：运行输出检查通过。副作用：只读。",
  script_path: filePath, evidence_quote: "检查通过",
};

async function fixture(messages: RawSessionMessage[]) {
  const r = createTestRuntime();
  r.config.toolMutate.autoLearn = true;
  const tools = new Map<string, { execute: (a: object, c: object) => Promise<{ content: string }>; description?: string }>();
  let after: ((event: object) => Promise<void>) | undefined;
  const ctx = {
    tool: {
      hook: (name: string, fn: typeof after) => { if (name === "execute.after") after = fn; },
      transform: (fn: Function) => fn({ add: (t: any) => tools.set(t.name, t) }),
    },
  } as unknown as Context;
  await registerMemoryTools(ctx, r.service, {
    getMessages: async () => messages, blockedPatterns: [], onWrite: () => {}, verifyMutate: false,
  });
  async function call(args: object, name = "memory_mutate") {
    return JSON.parse((await tools.get(name)!.execute(args, { sessionID: "s", messageID: "a" })).content);
  }
  async function receipt(fields: object = {}) {
    await after!({
      sessionID: "s", messageID: "a", codemode: true, tool: "shell", status: "completed",
      result: { content: [{ type: "text", text: "检查通过" }] }, ...fields,
    });
  }
  return { ...r, call, receipt, tools };
}

test("prompt and tool descriptions make script save and reuse concrete", async () => {
  const r = await fixture([user]);
  try {
    expect(LEARN_PROMPT).toContain("本轮新建并成功验证可复用脚本后，调用 memory_mutate(action=learn");
    expect(LEARN_PROMPT).toContain("原样复用无需再存");
    expect(LEARN_PROMPT).toContain("kind=script");
    expect(LEARN_PROMPT).toContain("script_path");
    expect(LEARN_PROMPT).toContain("evidence_quote");
    expect(LEARN_PROMPT).toContain("memory_search(script_id=记忆ID)");
    for (const description of [LEARN_PROMPT, r.tools.get("memory_search")?.description, r.tools.get("memory_mutate")?.description]) {
      expect(description).toContain("检索和读取绝不自动执行");
      expect(description).toContain("当前任务明确要求运行");
      expect(description).toContain("核对代码、路径、环境与权限");
      expect(description).toContain("保留已有文件");
    }
    expect(r.tools.get("memory_search")?.description).toContain("写新脚本前先搜索已有脚本");
    expect(r.tools.get("memory_search")?.description).toContain("绝不自动执行");
    expect(r.tools.get("memory_mutate")?.description).toContain("本轮新建并成功验证可复用脚本后，调用 learn(kind=script");
    expect(r.tools.get("memory_mutate")?.description).toContain("绝不自动执行");
  } finally { await r.cleanup(); }
});

test("actual OpenCode shell raw stdout and path-based write verify a reusable script", async () => {
  const r = await fixture([user, assistant(
    tool("write", { path: filePath, content: code }, "written"),
    tool("shell", { command: "python3 scripts/check.py" }, "检查通过"),
  )]);
  try {
    const saved = await r.call(scriptArgs);
    expect(saved).toMatchObject({ success: true, tentative: true });
    expect(await r.store.getById(saved.id)).toMatchObject({ kind: "script", title: "检查脚本" });
    expect(await r.call({ script_id: saved.id }, "memory_search")).toEqual({ path: filePath, code });
    expect(JSON.stringify(await r.call({ query: "检查脚本" }, "memory_search"))).not.toContain("pathlib");
    expect(existsSync(join(r.service.projectRoot, "should-not-run.txt"))).toBe(false);
  } finally { await r.cleanup(); }
});

test("shell verification accepts cd prefix, namespaced shell and exit-code output", async () => {
  const r = await fixture([user, assistant(
    tool("write", { path: filePath, content: code }, "written"),
    tool("tool:shell", { command: "cd scripts && python3 check.py" }, "Command exited with code 0\n检查通过"),
  )]);
  try {
    const saved = await r.call({ ...scriptArgs, kind: undefined });
    expect(saved).toMatchObject({ success: true, tentative: true });
    expect(await r.service.script(saved.id)).toEqual({ path: filePath, code });
  } finally { await r.cleanup(); }
});

test("raw stdout still rejects failure markers, later failures and secrets", async () => {
  const r = await fixture([user]);
  try {
    for (const parts of [
      [tool("write", { path: filePath, content: code }, "written"), tool("shell", { command: "python3 scripts/check.py" }, "检查通过，但失败")],
      [tool("write", { path: filePath, content: code }, "written"), tool("shell", { command: "python3 scripts/check.py" }, "检查通过"), tool("shell", {}, "Error: boom")],
      [tool("write", { path: filePath, content: 'token = "example"\nprint("检查通过")' }, "written"), tool("shell", { command: "python3 scripts/check.py" }, "检查通过")],
    ]) {
      const messages: RawSessionMessage[] = [user, assistant(...parts)];
      const current = await fixture(messages);
      try {
        expect((await current.call(scriptArgs)).success).toBe(false);
        expect(await current.store.countActive()).toBe(0);
      } finally { await current.cleanup(); }
    }
  } finally { await r.cleanup(); }
});

test("Code Mode shell receipts verify script without relying on wrapper output", async () => {
  const wrapper = { type: "tool", name: "execute", state: {
    status: "running", input: { code: "await tools.write({}); await tools.shell({}); await tools.memory_mutate({})" },
  } };
  const r = await fixture([user, assistant(wrapper)]);
  try {
    await r.receipt({ tool: "write", input: { path: filePath, content: code }, result: { content: [{ type: "text", text: "written" }] } });
    await r.receipt({ tool: "shell", input: { command: "python3 scripts/check.py" }, result: { content: [{ type: "text", text: "检查通过" }] } });
    const saved = await r.call(scriptArgs);
    expect(saved).toMatchObject({ success: true, tentative: true });
    expect(await r.service.script(saved.id)).toEqual({ path: filePath, code });
  } finally { await r.cleanup(); }
});
