import { ExtractionQueue } from "../src/extraction-queue.js";
import { expect, test } from "bun:test";
import { Activities, activityLine, sidebarLine } from "../src/activity.js";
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
      expect(outcome.additions).toHaveLength(actual ? 1 : 0);
      if (actual) {
        expect(outcome.lastTitle).toBe("预览环境");
        const activity = new Activities(true);
        activity.finish("case", outcome);
        expect(activity.history("case").added[0]).toMatchObject({
          id: (await runtime.service.listActive())[0]!.id, content: quote, title: "预览环境",
        });
      }
      else expect(outcome.rejected?.not_adopted).toBe(1);
    }
    expect((await runtime.service.listActive())[0]?.tentative).toBe(true);
  } finally { await runtime.cleanup(); }
});

test("downgrades a confirmed assistant summary with verified readback to tentative", async () => {
  const runtime = createTestRuntime();
  try {
    const outcome = await runAutoExtraction("case-confirmed", runtime.config, {
      service: runtime.service, readPrompt: () => "test", getMessages: async () => turn(true),
      generate: async () => JSON.stringify([{ action: "add", category: "pitfall", title: "预览环境", content: quote,
        evidence_index: 2, evidence_quote: quote, confidence: "confirmed" }]),
    });
    expect(outcome).toMatchObject({ status: "ok", added: 1 });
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

test("sidebar stays quiet while details keep timing and titles isolated per session", () => {
  const a = new Activities(true);
  expect(sidebarLine(a.get("a"))).toBe("就绪");
  a.set("a", "等待提取", 61000);
  expect(sidebarLine(a.get("a"))).toBe("待整理");
  expect(activityLine(a.get("a"), 1000)).toBe("等待提取 60s");
  expect(activityLine(a.get("a"), 31000)).toBe("等待提取 30s");
  a.recall("b", Array(3).fill({ id: "demo", title: "预览", content: "内容" }), "用户提问");
  expect(a.get("a").recalled).toBe(0);
  expect(sidebarLine(a.set("a", "正在提取"))).toBe("整理中");
  a.finish("a", { status: "ok", added: 1, updated: 1, lastTitle: "预览" });
  expect(sidebarLine(a.get("a"))).toBe("已记住 2 条");
  expect(a.get("a").title).toBe("预览");
  a.finish("a", { status: "failed" }, 61000);
  expect(sidebarLine(a.get("a"))).toBe("异常");
  expect(activityLine(a.get("a"), 1000)).toBe("失败，等待重试 60s");
  a.finish("a", { status: "ok" });
  expect(sidebarLine(a.get("a"))).toBe("就绪");
  expect(sidebarLine(a.get("b"))).toBe("已召回 3 条");
  expect(sidebarLine(new Activities(false).get("a"))).toBe("自动提取已关闭");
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

const renewal = "网关接口续期需进入授权管理，选择接口后提交续期，并检查有效期已更新，续期成功";
const rule = "优惠券核销必须校验原订单归属且禁止跨店使用";
for (const [label, name, output, text, reply, expected] of [
  ["short receipt", "shell", "续期成功", renewal, "", true],
  ["plain text receipt", "shell", "网关接口续期成功，有效期更新", renewal, "", true],
  ["structured receipt", "api_request", '{"success":true}', renewal, "", true],
  ["document rule", "docs_read", "业务说明：" + rule, rule, "", true],
  ["unsupported document claim", "docs_read", "优惠券说明另见帮助", rule, "", false],
  ["unrelated success on same service", "shell", "网关接口登录成功", renewal, "", false],
  ["receipt later denied", "shell", "网关接口续期成功", renewal, "错了", false],
  ["no business result", "shell", "网关接口续期 exit code: 0", renewal, "", false],
  ["pending approval", "shell", "网关接口续期提交成功，待审批", renewal, "", false],
  ["failure after success", "shell", "网关接口续期成功，回滚失败", renewal, "", false],
  ["user contradiction", "shell", "网关接口续期成功", renewal, "不对，还是失败", false],
  ["uncertain conclusion", "shell", "网关接口续期成功", "可能" + renewal, "", false],
  ["unrelated receipt", "shell", "文件上传成功", renewal, "", false],
] as const) {
  test("tool evidence: " + label, async () => {
    const r = createTestRuntime();
    try {
      const input = { method: "POST", action: name === "api_request" ? "接口续期" : "run",
        command: "private-sample", password: "private-sample" };
      const messages: RawSessionMessage[] = [
        { type: "user", id: "u", text: "请操作并检查最终结果，说明以后如何处理同样问题" },
        { type: "assistant", id: "work", content: [{ type: "tool", name, state: {
          status: "completed", input, content: [{ type: "text", text: output + (name === "api_request" ? "" : "\nprivate-sample") }]
        } }] },
        { type: "assistant", id: "a", text },
      ];
      if (reply) messages.push({ type: "user", id: "r", text: reply });
      const outcome = await runAutoExtraction("case", r.config, {
        service: r.service, readPrompt: () => "test", getMessages: async () => messages,
        generate: async prompt => {
          expect(prompt).not.toContain("private-sample");
          expect(prompt).not.toContain("password");
          expect(prompt).toContain("POST");
          if (name === "api_request") expect(prompt).toContain("操作=接口续期");
          return JSON.stringify([{ action: "add", category: text === rule ? "domain_rule" : "pitfall",
            title: "操作规范", content: text, evidence_index: 2, evidence_quote: text, confidence: "tentative" }]);
        },
      });
      expect(outcome.status).toBe("ok");
      expect(outcome.added).toBe(expected ? 1 : 0);
      if (expected) expect((await r.service.listActive())[0]?.tentative).toBe(true);
    } finally { await r.cleanup(); }
  });
}

test("session history stays isolated, bounded and out of polling responses", () => {
  const activity = new Activities(true);
  for (let i = 0; i < 102; i++) {
    activity.recall("first", [{ id: String(i), title: "测试", content: "实际注入内容" }], "用户提问");
  }
  expect(activity.get("first").recalled).toBe(102);
  expect(JSON.stringify(activity.get("first"))).not.toContain("实际注入内容");
  expect(activity.history("first").recalled).toHaveLength(100);
  expect(activity.history("first").recalled[0]).toMatchObject({ id: "101", trigger: "用户提问" });
  expect(activity.history("second").recalled).toHaveLength(0);
  activity.remove("first");
  expect(activity.history("first").recalled).toHaveLength(0);
});
