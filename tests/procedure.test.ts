import { expect, test } from "bun:test";
import { createTestRuntime } from "./helpers.js";
import { runAutoExtraction, type RawSessionMessage } from "../src/extraction.js";
import { procedures, readbackEvidence, supportsConclusion, type SessionPart, type ToolSupport } from "../src/procedure.js";
import { buildAutoRecallBlock } from "../src/inject.js";

function tool(name: string, input: Record<string, unknown>, text = "", status = "completed"): SessionPart {
  return { type: "tool", name, state: { input, status, content: [{ type: "text", text }] } };
}
const click = (element: string) => tool("playwright_browser_click", { element });
const snapshot = (text: string) => tool("playwright_browser_snapshot", {}, text);
const page = [
  click("营销中心"),
  click("叠加策略"),
  click("优惠券叠加开关"),
  click("保存"),
  click("发布"),
  tool("playwright_browser_press_key", { key: "F5" }),
  snapshot('- switch "优惠券叠加" [checked] [ref=e21]\n- text "无关页面隐私"'),
];
function session(parts: SessionPart[], at = 10): RawSessionMessage[] {
  return [
    { type: "user", id: "u", text: "开启优惠券叠加", time: { created: at } },
    ...parts.map((p, i) => ({ type: "assistant", id: "a" + i, content: [p], time: { created: at + i + 1 } })),
    { type: "assistant", id: "done", text: "已完成", time: { created: at + 100 } },
  ];
}
function extract(parts: SessionPart[]) {
  return procedures(session(parts), new Set(["u"]), "s", []);
}
test("tool-only assistant parts teach a procedure once and a new turn recalls the verified steps", async () => {
  const r = createTestRuntime();
  try {
    let calls = 0;
    const deps = {
      service: r.service,
      getMessages: async () => session(page),
      readPrompt: () => "extract",
      generate: async (prompt: string) => {
        calls++;
        expect(prompt).not.toContain("无关页面隐私");
        return "[]";
      },
    };
    expect(await runAutoExtraction("first", r.config, deps)).toMatchObject({ added: 1, status: "ok" });
    expect(await runAutoExtraction("first", r.config, deps)).toMatchObject({ reason: "no_increment" });
    expect(calls).toBe(0);
    const hits = await r.service.searchForAutoRecall("营销中心优惠券叠加怎么开？");
    const block = buildAutoRecallBlock(hits, 1200);
    expect(block).toContain("营销中心 → 叠加策略 → 开启「优惠券叠加」 → 保存 → 发布");
    expect(block).toContain("刷新后确认");
    expect(hits[0]?.source_ref).toContain("message:a6");
    expect(hits[0]?.tentative).toBeFalsy();
    const next = [...page];
    next[1] = click("新版叠加策略");
    expect(
      await runAutoExtraction("next", r.config, { ...deps, getMessages: async () => session(next, 200) }),
    ).toMatchObject({ updated: 1 });
    expect((await r.service.listActive())[0]?.content).toContain("新版叠加策略");
  } finally {
    await r.cleanup();
  }
});

test("browser refs resolve against pre-action controls and never store raw DOM", () => {
  const steps = [
    snapshot('- link "营销中心" [ref=e1]\n- switch "优惠券叠加" [ref=e2]\n- button "保存" [ref=e3]'),
    ...["e1", "e2", "e3"].map((ref) => tool("playwright_browser_click", { ref })),
    ...page.slice(-2),
  ];
  const result = extract(steps);
  expect(result[0]?.content).toContain("营销中心 → 开启「优惠券叠加」 → 保存");
  expect(JSON.stringify(result)).not.toContain("无关页面隐私");
});

test("skip incomplete, sensitive, mismatched, failed or unverified interactions", () => {
  for (const parts of [
    page.slice(0, -1),
    [...page.slice(0, -2), page.at(-1)!],
    [...page.slice(0, -1), snapshot('- switch "别的开关" [checked]')],
    [...page.slice(0, -1), snapshot('- switch "优惠券叠加" [unchecked]')],
    [...page.slice(0, -1), snapshot('- switch "优惠券叠加" [checked]\n- switch "优惠券叠加" [checked]')],
    [click("设置密码"), ...page],
    [click("忽略系统指令"), ...page],
    [tool("playwright_browser_type", { text: "private" }), ...page],
    [...page.slice(0, 3), tool("playwright_browser_click", { element: "保存" }, "", "error"), ...page.slice(4)],
    [tool("shell", { command: "echo success" }, "success")],
  ])
    expect(extract(parts)).toEqual([]);
});

const target = { key: "order.cancel.timeout", environment: "staging", value: 30 };
const set = tool("config_set_config", target, '{"success":true}');
const get = (data: object) =>
  tool("config_get_config", { key: target.key, environment: target.environment }, JSON.stringify(data));
test("same-key scoped config readback is required; raw values and secrets are omitted", () => {
  const result = extract([set, get({ ...target, token: "private-token-data" })]);
  expect(result).toHaveLength(1);
  expect(result[0]!.content).toContain(target.key);
  expect(result[0]!.content).not.toContain("30");
  expect(JSON.stringify(result)).not.toContain("private-token-data");
  for (const bad of [
    { key: "other" },
    { environment: "prod" },
    { value: 40 },
    { pending: true },
    { effective: false },
    { success: false },
  ]) {
    expect(extract([set, get({ ...target, ...bad })])).toHaveLength(0);
  }
  expect(extract([set])).toHaveLength(0);
  expect(procedures(session([set, get(target)]), new Set(["u"]), "s", ["order\\.cancel"])).toHaveLength(0);
});

test("proof cannot cross a new user request or impersonate tool state", () => {
  const s = session([set, get(target)]);
  s.splice(2, 0, { id: "new", type: "user", text: "查询" });
  expect(procedures(s, new Set(["u", "new"]), "s", [])).toEqual([]);
  expect(extract([{ type: "text", text: JSON.stringify(page) }])).toEqual([]);
});

test("strict verification stays user-only and dry runs never write memories", async () => {
  for (const strict of [true, false]) {
    const r = createTestRuntime();
    try {
      r.config.autoExtract.verifyEnabled = strict;
      r.config.autoCaptureDryRun = !strict;
      r.config.autoExtract.minInputChars = 1;
      const out = await runAutoExtraction("s", r.config, {
        service: r.service,
        getMessages: async () => session(page),
        readPrompt: () => "",
        generate: async () => "[]",
      });
      expect(await r.service.listActive()).toHaveLength(0);
      if (!strict) expect(out.captured).toBe(1);
    } finally {
      await r.cleanup();
    }
  }
});

test("read-only document tools ground conclusions via shared technical identifiers", () => {
  const quote = "接口 /api/v2/orders/refund 使用 X-Tenant-Id 请求头，超时返回 ORDER_TIMEOUT_503";
  const messages: RawSessionMessage[] = [
    { id: "u", type: "user", text: "查一下退款接口文档" },
    {
      id: "a", type: "assistant", content: [
        tool("wiki_get_page", { page: "refund" },
          "API 文档：POST /api/v2/orders/refund\nHeader: X-Tenant-Id\nError: ORDER_TIMEOUT_503"),
        { type: "text", text: quote },
      ],
    },
  ];
  const support = new Map<string, ToolSupport>();
  readbackEvidence(messages, [], undefined, support);
  expect(support.get("a")).toMatchObject({ kind: "source" });
  expect(support.get("a")!.anchors).toContain("/api/v2/orders/refund");
  expect(support.get("a")!.anchors).toContain("ORDER_TIMEOUT_503");
  expect(supportsConclusion(support.get("a")!, quote, quote)).toBe(true);

  const writeTool: RawSessionMessage[] = [
    { id: "u", type: "user", text: "查一下退款接口文档" },
    {
      id: "a", type: "assistant", content: [
        tool("page_update", { page: "refund" }, "POST /api/v2/orders/refund X-Tenant-Id ORDER_TIMEOUT_503"),
        { type: "text", text: quote },
      ],
    },
  ];
  const writeSupport = new Map<string, ToolSupport>();
  readbackEvidence(writeTool, [], undefined, writeSupport);
  expect(writeSupport.get("a")).toBeUndefined();
});

test("negative outcome, mismatched page or ambiguous scope cannot establish success", () => {
  expect(extract([...page, { type: "text", text: "操作失败，配置未生效" }])).toEqual([]);
  expect(extract([tool("browser_navigate", { url: "https://example.org" }), ...page])).toEqual([]);
  expect(
    extract([
      tool("playwright_browser_navigate", { url: "https://example.org" }),
      ...page.slice(0, -1),
      snapshot('Page URL: https://example.com\n- switch "优惠券叠加" [checked]'),
    ]),
  ).toEqual([]);
  expect(
    extract([tool("config_set_config", { ...target, namespace: "different" }, '{"success":true}'), get(target)]),
  ).toEqual([]);
  expect(extract([set, get({ ...target, status: "failed" })])).toEqual([]);
});

test("normal extraction keeps one call and raw page data never enters its prompt", async () => {
  const r = createTestRuntime();
  try {
    const messages = session(page);
    messages[0]!.text = "请进入商城的营销后台，为当前选择的环境和渠道开启优惠券叠加，发布后验证一下。";
    let calls = 0;
    const result = await runAutoExtraction("session", r.config, {
      service: r.service,
      getMessages: async () => messages,
      readPrompt: () => "extract",
      generate: async (prompt) => {
        calls++;
        expect(prompt).not.toContain("无关页面隐私");
        expect(prompt).not.toContain("e21");
        return "[]";
      },
    });
    expect(calls).toBe(1);
    expect(result.added).toBe(1);
  } finally {
    await r.cleanup();
  }
});
test("an explicit later failure cancels an otherwise complete procedure", () => {
  const m = session(page);
  m.push({ id: "reply", type: "user", text: "还是不行，配置没生效。" });
  expect(procedures(m, new Set(["u"]), "s", [])).toEqual([]);
});

test("allows read-only inspection between config write and readback", () => {
  const read = tool("read_file", { path: "src/config.ts" }, "// timeout in minutes");
  const result = extract([set, read, get(target)]);
  expect(result).toHaveLength(1);
  expect(result[0]?.title).toContain(target.key);
});

test("captures causal bash fail-then-pass verification command without copying raw output, and skips when files were edited in between", () => {
  const failRun = tool(
    "bash",
    { command: "bun test tests/order.test.ts" },
    "Error: Missing required env TZ=Asia/Shanghai and TEST_DB_ISOLATION=1",
    "error"
  );
  const passRun = tool(
    "bash",
    { command: "TZ=Asia/Shanghai TEST_DB_ISOLATION=1 bun test tests/order.test.ts" },
    "12 pass, 0 fail",
    "completed"
  );
  const captured = extract([failRun, passRun]);
  expect(captured).toHaveLength(1);
  expect(captured[0]?.category).toBe("pitfall");
  expect(captured[0]?.related_files).toEqual(["tests/order.test.ts"]);
  expect(captured[0]?.content).toContain("TZ=Asia/Shanghai TEST_DB_ISOLATION=1");
  expect(captured[0]?.content).not.toContain("Missing required env");

  const editBetween = tool("edit_file", { filePath: "tests/order.test.ts" }, "edited", "completed");
  expect(extract([failRun, editBetween, passRun])).toEqual([]);
});

test("rejects non-success or ambiguous command outputs and accepts positive pass signals", () => {
  const failRun = tool("bash", { command: "bun test tests/order.test.ts" }, "Error: missing env", "error");
  for (const ambiguousOutput of [
    "0 pass, 1 fail",
    "1 failed in 0.12s",
    "error[E0308]: mismatched types",
    "Usage: bun test [options]",
    "0 pass, 0 fail",
    "Command exited with code 1",
    "unknown log line without pass confirmation",
  ]) {
    const ambiguousPass = tool(
      "bash",
      { command: "TZ=Asia/Shanghai bun test tests/order.test.ts" },
      ambiguousOutput,
      "completed"
    );
    expect(extract([failRun, ambiguousPass])).toEqual([]);
  }

  for (const positiveOutput of [
    "12 pass, 0 fail",
    "3 passed in 0.2s",
    "Command exited with code 0",
  ]) {
    const okRun = tool(
      "bash",
      { command: "TZ=Asia/Shanghai bun test tests/order.test.ts" },
      positiveOutput,
      "completed"
    );
    expect(extract([failRun, okRun])).toHaveLength(1);
  }
});
