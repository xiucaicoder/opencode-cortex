import { ExtractionQueue } from "../src/extraction-queue.js";
import { expect, test } from "bun:test";
import { Activities, activityLine } from "../src/activity.js";
import { runAutoExtraction, type RawSessionMessage } from "../src/extraction.js";
import { readbackEvidence } from "../src/procedure.js";
import { createTestRuntime } from "./helpers.js";

const quote = "测试环境切换预览时必须打开 previewEnabled 并重新读取确认生效";
const tool = (name: string, input: object, output: object) => ({
  type: "tool", name, state: { status: "completed", input,
    content: [{ type: "text", text: JSON.stringify(output) }] },
});
const scope = { namespace: "private-sample", env: "sandbox" };
function turn(actual = true): RawSessionMessage[] {
  return [
    { id: "u", type: "user", text: "请排查测试环境预览问题" },
    { id: "a", type: "assistant", content: [
      tool("custom_change", { ...scope, previewEnabled: true }, { affectedRows: 1 }),
      tool("custom_inspect", scope, { ...scope, previewEnabled: actual }),
      { type: "text", text: quote },
    ] },
  ];
}

test("only matching scoped readbacks ground an unconfirmed pitfall, never raw tool data", async () => {
  const runtime = createTestRuntime();
  try {
    for (const actual of [false, true]) {
      const outcome = await runAutoExtraction("case-" + actual, runtime.config, {
        service: runtime.service, readPrompt: () => "test", getMessages: async () => turn(actual),
        generate: async prompt => {
          expect(prompt).not.toContain("private-sample");
          expect(prompt).toContain("custom_inspect:完成");
          expect(prompt.includes('"readback"')).toBe(actual);
          return JSON.stringify([{ action: "add", category: "pitfall", title: "预览环境", content: quote,
            evidence_index: 2, evidence_quote: quote, confidence: "tentative" }]);
        },
      });
      expect(outcome.added).toBe(actual ? 1 : 0);
      if (actual) expect(outcome.lastTitle).toBe("预览环境");
      else expect(outcome.rejected?.not_adopted).toBe(1);
    }
    expect((await runtime.service.listActive())[0]?.tentative).toBe(true);
  } finally { await runtime.cleanup(); }
});

test("a new turn or later failed tool invalidates the readback", () => {
  const messages = turn();
  messages[1]!.content!.push(tool("change", scope, { success: false }));
  expect(readbackEvidence(messages, []).size).toBe(0);
  const split = turn();
  const read = split[1]!.content!.splice(1);
  split.push({ id: "u2", type: "user", text: "继续" }, { id: "a2", type: "assistant", content: read });
  expect(readbackEvidence(split, []).size).toBe(0);
});

test("activity isolates sessions, expires titles and warns once per failure streak", () => {
  const a = new Activities(true);
  a.set("a", "等待提取", 61000);
  expect(activityLine(a.get("a"), 1000)).toBe("等待提取 60s");
  a.recall("b", 3);
  expect(a.get("a").recalled).toBe(0);
  a.finish("a", { status: "ok", added: 1, lastTitle: "预览" });
  expect(activityLine(a.get("a"))).toContain("预览");
  expect(activityLine(a.get("a"), Date.now()+9000)).not.toContain("预览");
  a.finish("a", { status: "failed" });
  expect(a.get("a").warning).toBe(0);
  a.finish("a", { status: "failed" });
  const warning = a.get("a").warning;
  expect(warning).toBeGreaterThan(0);
  a.finish("a", { status: "failed" });
  expect(a.get("a").warning).toBe(warning);
  a.remove("a");
  expect(a.get("a").added).toBe(0);
  expect(a.get("b").recalled).toBe(3);
});

test("queries alone, failed writes, and wrong scopes cannot establish proof", () => {
  for (const write of [
    tool("lookup", { ...scope, previewEnabled: true }, { success: true }),
    tool("set", { ...scope, previewEnabled: true }, { success: false, affectedRows: 1 }),
    tool("set", { ...scope, env: "other", previewEnabled: true }, { success: true }),
  ]) {
    const messages = turn();
    messages[1]!.content![0] = write;
    expect(readbackEvidence(messages, []).size).toBe(0);
  }
});

test("real queue cancels countdown and publishes only the active job result", async () => {
  const runtime = createTestRuntime();
  const activity = new Activities(true);
  const queue = new ExtractionQueue(runtime.store, { ...runtime.config.autoExtract, debounceSeconds: 0 },
    async job => {
      expect(activity.get(job.session_id).phase).toBe("正在提取");
      return { status: "ok", added: 1, lastTitle: "回读" };
    }, activity);
  try {
    await queue.idle("a", null);
    expect(activity.get("a").due).toBeGreaterThan(0);
    queue.pause("a");
    await queue.idle("b", null);
    for (let i=0; i<100 && !activity.get("b").added; i++) await Bun.sleep(10);
    expect(activity.get("a").phase).toBe("对话中");
    expect(activity.get("b").title).toBe("回读");
  } finally { await queue.close(); await runtime.cleanup(); }
});
