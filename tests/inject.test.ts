import { describe, expect, it } from "bun:test";
import {
  applyAutoRecallToMessages,
  buildAutoRecallBlock,
  buildInjectionText,
  extractFileHint,
  InjectionCache,
  INJECTION_PREFIX,
  TurnRecallCache,
  type ContextMessageLike,
} from "../src/inject.js";
import { createTestRuntime } from "./helpers.js";

const titles = Array.from({ length: 160 }, (_, index) => ({
  id: `id-${index}`,
  category: "domain_rule" as const,
  title: `规则 ${index}`,
}));

describe("memory context injection", () => {
  it("includes the prefix, overview and title directory without bodies", () => {
    const text = buildInjectionText("系统边界说明", titles.slice(0, 2));
    expect(text.startsWith(INJECTION_PREFIX)).toBe(true);
    expect(INJECTION_PREFIX).not.toContain("立即调用 memory_mutate");
    expect(INJECTION_PREFIX).toContain("memory_search");
    expect(text).toContain("## 项目概览\n系统边界说明");
    expect(text).toContain("[id-0] [domain_rule] 规则 0");
    expect(text).toContain("[id-1] [domain_rule] 规则 1");
    expect(text).not.toContain("content");
  });

  it("formats per-turn auto-recall blocks with source badges and char budget", () => {
    const block = buildAutoRecallBlock(
      [
        {
          id: "a1b2c3d4",
          title: "优惠券互斥",
          category: "domain_rule",
          content: "优惠券不可与满减叠加",
          related_files: ["src/OrderService.ts"],
          source: "import",
          updated_at: 1,
          version: 1,
        },
        {
          id: "e5f6a7b8",
          title: "回调幂等坑",
          category: "pitfall",
          content: "支付回调需按网关流水号幂等",
          related_files: [],
          source: "auto",
          tentative: true,
          updated_at: 2,
          version: 1,
        },
      ],
      1200
    );
    expect(block).toContain("<recalled_memory>");
    expect(block).toContain("[a1b2c3d4] [domain_rule] [知识库] 优惠券互斥：优惠券不可与满减叠加（相关：src/OrderService.ts）");
    expect(block).toContain("[e5f6a7b8] [pitfall] [待确认] 回调幂等坑：支付回调需按网关流水号幂等");
    expect(block).toContain("</recalled_memory>");
    expect(buildAutoRecallBlock([], 1200)).toBe("");
  });

  it("distinguishes historical evidence from current state and script execution", () => {
    const block = buildAutoRecallBlock([{
      id: "ab123456", kind: "script", title: "月度统计", content: "按月汇总",
      category: "pitfall", related_files: [], source: "auto", tentative: true,
      updated_at: 1, version: 1,
    }]);
    expect(block).toContain("[待确认]");
    expect(block).toContain("跨项目记录可作为回答依据");
    expect(block).toContain("多条合并");
    expect(block).toContain("未采用不提");
    expect(block).toContain("不能当作现场验证");
    expect(block).toContain('memory_search(script_id="ab123456")');
    expect(block).toContain("原样复用 code");
  });

  it("guides first-run experience recall while keeping current authorization authoritative", () => {
    const block = buildAutoRecallBlock([
      {
        id: "e5f6a7b8",
        kind: "experience",
        title: "开通审批先补参数",
        category: "pitfall",
        content: "适用：审批工具\n踩坑：先补 --tier\n步骤：\n1. enable <编号> --tier gold\n验证：执行后独立回读。",
        related_files: [],
        source: "auto",
        updated_at: 1,
        version: 1,
      },
    ], 1200);
    expect(block).toContain("【经验】开通审批先补参数");
    expect(block).toContain("首次操作前");
    expect(block).toContain("踩坑");
    expect(block).toContain("当前要求与授权");
    expect(block).toContain("经验不是操作授权");
  });

  it("extracts file path hints and caches recalled blocks per session turn", () => {
    expect(extractFileHint("帮我看一下 src/services/OrderService.ts 里的下单校验")).toBe("src/services/OrderService.ts");
    expect(extractFileHint("OrderService.java 退款状态机有问题")).toBe("OrderService.java");
    expect(extractFileHint("退款需要财务审核吗")).toBeUndefined();

    const turnCache = new TurnRecallCache();
    expect(turnCache.has("s1", "id:m1")).toBe(false);
    turnCache.set("s1", "id:m1", "<recalled_memory>ok</recalled_memory>");
    expect(turnCache.has("s1", "id:m1")).toBe(true);
    expect(turnCache.get("s1", "id:m1")).toBe("<recalled_memory>ok</recalled_memory>");
    turnCache.clear("s1");
    expect(turnCache.has("s1", "id:m1")).toBe(false);
  });

  it("caps the directory at 150 entries and the overview at 500 characters", () => {
    const text = buildInjectionText("概".repeat(600), titles);
    const titleLines = text.split("\n").filter((line) => line.startsWith("[id-"));
    expect(titleLines).toHaveLength(150);
    expect(text).toContain("概".repeat(500));
    expect(text).not.toContain("概".repeat(501));
  });

  it("returns an empty string when there is nothing to inject", () => {
    expect(buildInjectionText("", [])).toBe("");
  });

  it("keeps the latest 30 of 200 memories in a separate recent section", async () => {
    const runtime = createTestRuntime();
    try {
      await runtime.service.ready();
      const id = (index: number) => index.toString(16).padStart(8, "0");
      for (let i = 0; i < 200; i++) {
        await runtime.store.insert(
          {
            id: id(i), title: `规则${i}`, category: "domain_rule", content: `规则内容${i}`,
            related_files: [], source: "import", source_ref: null, status: "active", review_note: null,
            version: 1, created_at: i + 1, updated_at: i === 5 ? 100_000 : (i >= 170 ? 10_000 + i : i + 1),
          },
          await runtime.embedder.embed(`规则${i}`)
        );
      }
      const titles = await runtime.service.listTitles(150);
      expect(titles).toHaveLength(150);
      const recent = titles.filter((entry) => entry.recent === true);
      const historical = titles.filter((entry) => entry.recent !== true);
      expect(recent).toHaveLength(30);
      expect(historical).toHaveLength(120);
      expect(recent[0]?.id).toBe(id(5));
      expect(recent.slice(1).map((entry) => entry.id)).toEqual(
        Array.from({ length: 29 }, (_, index) => id(199 - index))
      );
      expect(historical[0]?.id).toBe(id(0));
      expect(historical.some((entry) => recent.some((r) => r.id === entry.id))).toBe(false);
      expect(titles.map((entry) => entry.id)).toEqual([...historical.map((entry) => entry.id), ...recent.map((entry) => entry.id)]);

      const text = buildInjectionText("", titles);
      expect(text).toContain("## 记忆目录");
      expect(text).toContain("## 近期记忆（最近更新）");
      expect(text.indexOf("## 近期记忆（最近更新）")).toBeGreaterThan(text.indexOf("## 记忆目录"));
      const recentSection = text.split("## 近期记忆（最近更新）\n")[1]!;
      expect(recentSection).toContain(`[${id(199)}] [domain_rule] [近期] 规则199`);
      expect(recentSection).toContain(`[${id(5)}] [domain_rule] [近期] 规则5`);
      expect(text.split("## 记忆目录\n")[1]!.split("## 近期记忆")[0]).not.toContain(`[${id(199)}]`);
    } finally {
      await runtime.cleanup();
    }
  });

  it("caches once per session and reloads after clear", async () => {
    let loads = 0;
    const cache = new InjectionCache(async () => {
      loads++;
      return `block-${loads}`;
    });
    expect(await cache.get("s1")).toBe("block-1");
    expect(await cache.get("s1")).toBe("block-1");
    expect(loads).toBe(1);
    cache.clear("s1");
    expect(await cache.get("s1")).toBe("block-2");
  });

  it("surfaces pending conflict headings with accurate recall status and no bodies", () => {
    const text = buildInjectionText("", [], 150, [
      { id: "a1b2c3d4", version: 2, title: "普通商品售后期限", candidateCount: 1, blocksRecall: true },
      { id: "e5f6a7b8", version: 1, title: "退款渠道说明", candidateCount: 2, blocksRecall: false },
    ]);
    expect(text).toContain("## 待确认冲突\n");
    expect(text).toContain("[a1b2c3d4] v2 普通商品售后期限（已暂停召回，1 条候选）");
    expect(text).toContain("[e5f6a7b8] v1 退款渠道说明（仍可召回，存在待确认候选，2 条候选）");
    expect(text).toContain("cortex resolve");
  });

  it("recalls memories on file touch and tool error cues without breaking prefix stability or duplicating seen memories", async () => {
    const runtime = createTestRuntime();
    try {
      runtime.embedder.set("支付回调幂等键约束\n支付网关回调幂等键必须使用渠道流水号", 0);
      runtime.embedder.set("本地单测时区要求\n运行订单单测必须注入 TZ=Asia/Shanghai", 1.1);
      await runtime.service.mutate({
        action: "add",
        title: "支付回调幂等键约束",
        category: "data_constraint",
        content: "支付网关回调幂等键必须使用渠道流水号",
        related_files: ["src/payment/callback-handler.ts"],
      });
      await runtime.service.mutate({
        action: "add",
        title: "本地单测时区要求",
        category: "pitfall",
        content: "运行订单单测必须注入 TZ=Asia/Shanghai",
        related_files: ["tests/order.test.ts"],
      });

      const cache = new TurnRecallCache();
      const messages: ContextMessageLike[] = [
        { id: "u1", role: "user", content: [{ type: "text", text: "帮我看下刚才那个逻辑" }] },
        {
          id: "a1",
          role: "assistant",
          content: [
            { type: "tool-call", id: "call-read", name: "read_file", input: { filePath: "/tmp/proj/src/payment/callback-handler.ts" } },
          ],
        },
        {
          id: "t1",
          role: "tool",
          content: [
            { type: "tool-result", id: "call-read", name: "read_file", result: { type: "text", value: "export function handle() {}" } },
          ],
        },
      ];

      await applyAutoRecallToMessages({
        sessionID: "s-action",
        messages,
        service: runtime.service,
        turnRecallCache: cache,
        maxItems: 3,
        maxChars: 1200,
        projectRoot: "/tmp/proj",
      });

      const firstToolText = ((messages[2]!.content as Array<{ result: { value: string } }>)[0]!).result.value;
      expect(firstToolText).toContain("支付回调幂等键约束");

      // Subsequent tool error on bash triggers pitfall recall and preserves error result type,
      // while call-read replays byte-for-byte identically and already-seen memories are not duplicated.
      runtime.embedder.set("Error: Missing required env TZ=Asia/Shanghai", 1.1);
      messages.push(
        {
          id: "a2",
          role: "assistant",
          content: [{ type: "tool-call", id: "call-bash", name: "bash", input: { command: "bun test" } }],
        },
        {
          id: "t2",
          role: "tool",
          content: [
            {
              type: "tool-result",
              id: "call-bash",
              name: "bash",
              result: { type: "error", value: "Error: Missing required env TZ=Asia/Shanghai" },
            },
          ],
        }
      );

      await applyAutoRecallToMessages({
        sessionID: "s-action",
        messages,
        service: runtime.service,
        turnRecallCache: cache,
        maxItems: 3,
        maxChars: 1200,
        projectRoot: "/tmp/proj",
      });

      expect(((messages[2]!.content as Array<{ result: { value: string } }>)[0]!).result.value).toBe(firstToolText);
      const bashResult = (messages[4]!.content as Array<{ result: { type: string; value: string } }>)[0]!.result;
      expect(bashResult.type).toBe("error");
      expect(bashResult.value).toContain("本地单测时区要求");
      expect(bashResult.value).not.toContain("支付回调幂等键约束");

      // Turn 2 adds a new user message after t1/t2: historical tool recalls must still
      // replay byte-for-byte identically to preserve Prefix Cache.
      runtime.embedder.set("继续下一步", 2.0);
      messages.push({ id: "u2", role: "user", content: [{ type: "text", text: "继续下一步" }] });
      await applyAutoRecallToMessages({
        sessionID: "s-action",
        messages,
        service: runtime.service,
        turnRecallCache: cache,
        maxItems: 3,
        maxChars: 1200,
        projectRoot: "/tmp/proj",
      });
      expect(((messages[2]!.content as Array<{ result: { value: string } }>)[0]!).result.value).toBe(firstToolText);
      expect(((messages[4]!.content as Array<{ result: { value: string } }>)[0]!).result.value).toContain("本地单测时区要求");
    } finally {
      await runtime.cleanup();
    }
  });

  it("does not mark memories truncated by maxChars as seen so they can still be recalled on file touch", async () => {
    const runtime = createTestRuntime();
    try {
      runtime.embedder.set("订单规则一\n第一条核心业务规则，长度足够用于触发预算截断测试。", 0);
      runtime.embedder.set("订单规则二\n第二条核心业务规则，首轮被截断但打开关联文件时必须能召回。", 0.5);
      await runtime.service.mutate({
        action: "add",
        title: "订单规则一",
        category: "domain_rule",
        content: "第一条核心业务规则，长度足够用于触发预算截断测试。",
      });
      await runtime.service.mutate({
        action: "add",
        title: "订单规则二",
        category: "domain_rule",
        content: "第二条核心业务规则，首轮被截断但打开关联文件时必须能召回。",
        related_files: ["src/order/validator.ts"],
      });

      runtime.embedder.set("请检查订单核心业务规则", 0);
      const cache = new TurnRecallCache();
      const messages: ContextMessageLike[] = [
        { id: "u1", role: "user", content: [{ type: "text", text: "请检查订单核心业务规则" }] },
      ];
      const injected: string[] = [];
      // Budget fits header + footer + first line (~140 chars), truncating the second memory.
      await applyAutoRecallToMessages({
        sessionID: "s-trunc",
        onUserRecall: ({ entries }) => injected.push(...entries.map(e => e.content)),
        onActionRecall: ({ entries }) => injected.push(...entries.map(e => e.content)),
        messages,
        service: runtime.service,
        turnRecallCache: cache,
        maxItems: 3,
        maxChars: 165,
        projectRoot: "/tmp/proj",
      });

      const userBlock = (messages[0]!.content as Array<{ text: string }>)[1]?.text ?? "";
      expect(userBlock).toContain("订单规则一");
      expect(userBlock).not.toContain("订单规则二");
      expect(injected).toHaveLength(1);
      expect(userBlock).toContain(injected[0]!);

      messages.push(
        {
          id: "a1",
          role: "assistant",
          content: [{ type: "tool-call", id: "call-val", name: "read_file", input: { filePath: "src/order/validator.ts" } }],
        },
        {
          id: "t1",
          role: "tool",
          content: [{ type: "tool-result", id: "call-val", name: "read_file", result: { type: "text", value: "export {}" } }],
        }
      );

      await applyAutoRecallToMessages({
        sessionID: "s-trunc",
        onUserRecall: ({ entries }) => injected.push(...entries.map(e => e.content)),
        onActionRecall: ({ entries }) => injected.push(...entries.map(e => e.content)),
        messages,
        service: runtime.service,
        turnRecallCache: cache,
        maxItems: 3,
        maxChars: 400,
        projectRoot: "/tmp/proj",
      });
      expect(injected).toHaveLength(2);
      expect(injected[1]).toContain("订单规则二");

      const toolText = ((messages[2]!.content as Array<{ result: { value: string } }>)[0]!).result.value;
      expect(toolText).toContain("订单规则二");
    } finally {
      await runtime.cleanup();
    }
  });
});

it("injects each version once per session, replays old turns and resets after compaction", async () => {
  const r = createTestRuntime();
  try {
    const input = { title: "网关续期", category: "pitfall", content: "上传材料后检查任务状态", related_files: ["src/gateway.ts"] };
    const saved = await r.service.mutate({ action: "add", ...input });
    const cache = new TurnRecallCache();
    const ask = async (id: string, sessionID = "s") => {
      const messages = [{ id, role: "user", content: [{ type: "text", text: "网关续期怎么操作" }] }];
      await applyAutoRecallToMessages({ sessionID, messages, service: r.service, turnRecallCache: cache, maxItems: 3, maxChars: 1200 });
      return messages[0]!.content[1]?.text;
    };
    const original = await ask("first");
    expect(original).toContain(input.content);
    expect(await ask("second")).toBeUndefined();
    const fileTurn = async (id: string) => {
      const messages: ContextMessageLike[] = [
        { id: "second", role: "user", content: [{ type: "text", text: "网关续期怎么操作" }] },
        { role: "assistant", content: [{ type: "tool-call", id, name: "read_file", input: { path: "src/gateway.ts" } }] },
        { role: "tool", content: [{ type: "tool-result", id, name: "read_file", result: { type: "text", value: "data" } }] },
      ];
      await applyAutoRecallToMessages({ sessionID: "s", messages, service: r.service, turnRecallCache: cache, maxItems: 3, maxChars: 1200 });
      return JSON.stringify(messages[2]);
    };
    expect(await fileTurn("old")).not.toContain("recalled_memory");
    expect(await ask("first")).toBe(original);
    expect((await r.service.getRecallStats()).get(saved.id)?.recallCount).toBe(1);
    expect(await ask("first", "other")).toBe(original);
    const content = "上传材料后核对审批人";
    await r.service.mutate({ ...input, action: "update", id: saved.id, version: 1, content }, "human");
    expect(await fileTurn("new")).toContain(content);
    expect(await ask("third")).toBeUndefined();
    expect(await ask("first")).toBe(original);
    expect(await ask("fourth")).toBeUndefined();
    cache.clear("s");
    expect(await ask("fifth")).toContain(content);
    expect((await r.service.getRecallStats()).get(saved.id)?.recallCount).toBe(4);
  } finally { await r.cleanup(); }
});
