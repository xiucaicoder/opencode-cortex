import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Context } from "@opencode/plugin/promise/plugin";
import { buildSourceSnapshot, runAutoExtraction } from "../src/extraction.js";
import { registerMemoryTools } from "../src/tools.js";
import { createTestRuntime } from "./helpers.js";

describe("tool registration", () => {
  it("keeps only the relevant bounded source, including a late citation", () => {
    const message = { id: "private-id", role: "user" as const, created: 1, text: "前".repeat(14000) + "退款等待期为五天" };
    const saved = buildSourceSnapshot([message], message.id, "退款等待期为五天", []);
    expect(saved?.truncated).toBe(true);
    expect(saved?.messages[0]?.text).toEndWith("退款等待期为五天");
    expect(saved?.messages[0]?.text.length).toBe(12000);
    expect(JSON.stringify(saved)).not.toContain(message.id);
    expect(buildSourceSnapshot([message], message.id, message.text, [])).toBeUndefined();
  });

  it("captures a late user document fragment even when its summary is paraphrased", async () => {
    const runtime = createTestRuntime();
    try {
      const fact = "蓝桥交易清算截止时间是每天凌晨四点半，逾期转入下一批。";
      const text = "接口说明，".repeat(3000) + fact + "补偿批次仅限原渠道。";
      const deps = {
        service: runtime.service,
        readPrompt: () => "PROMPT",
        getMessages: async () => [{ id: "doc", type: "user", text, time: { created: 10 } }],
        generate: async () => "[]",
      };
      const first = await runAutoExtraction("late", runtime.config, deps);
      expect(first.hasMore).toBe(true);
      const second = await runAutoExtraction("late", runtime.config, {
        ...deps,
        generate: async () => JSON.stringify([{
          action: "add", kind: "knowledge", category: "domain_rule", title: "蓝桥交易清算",
          content: "蓝桥交易清算截止时间是每天凌晨四点半", confidence: "confirmed",
          evidence_index: 1, evidence_quote: fact,
        }]),
      });
      expect(second).toMatchObject({ added: 1, hasMore: false });
      const snapshot = await runtime.service.getSourceSnapshot(second.additions![0]!.id);
      expect(snapshot?.truncated).toBe(true);
      expect(snapshot?.messages[0]?.text).toContain("补偿批次仅限原渠道。");
    } finally {
      await runtime.cleanup();
    }
  });
  it("registers exactly memory_search and memory_mutate", async () => {
    const runtime = createTestRuntime();
    const added: Array<{ name: string; execute: (args: unknown, ctx: unknown) => Promise<{ content: string }> }> = [];
    const ctx = {
      tool: {
        transform: async (callback: (editor: unknown) => void) => {
          callback({
            add: (tool: { name: string }) => added.push(tool as never),
            get: () => undefined,
            list: () => [],
            namespace: () => {},
            update: () => {},
            remove: () => {},
          });
        },
      },
    } as unknown as Context;

    try {
      await registerMemoryTools(ctx, runtime.service, {
        getMessages: async () => [
          { id: "user-message", type: "user", text: "工具写入走同一服务，但是否启用自动归档还没定" },
        ],
        verify: async (reviews) => reviews.map((review) => ({ supported: review.content === "工具写入走同一服务" })),
        blockedPatterns: [],
        onWrite: () => {},
        verifyMutate: true,
      });
      const toolContext = { sessionID: "s1", messageID: "assistant-message" };
      expect(added.map((tool) => tool.name)).toEqual(["memory_search", "memory_mutate"]);

      const mutate = added.find((tool) => tool.name === "memory_mutate")!;
      expect(String((mutate as unknown as { description: string }).description))
        .toContain("手动写入/更新/归档项目记忆");
      const addResult = JSON.parse(
        (
          await mutate.execute(
            {
              action: "add",
              title: "工具测试",
              category: "arch_decision",
              content: "工具写入走同一服务",
              evidence_quote: "工具写入走同一服务",
            },
            toolContext
          )
        ).content
      ) as { success: boolean; id: string; version: number };
      expect(addResult.success).toBe(true);
      expect(addResult.version).toBe(1);

      const search = added.find((tool) => tool.name === "memory_search")!;
      const hits = JSON.parse(
        (await search.execute({ query: "工具写入", limit: 5 }, {})).content
      ) as Array<{ id: string; version: number; title: string }>;
      expect(hits).toHaveLength(1);
      expect(hits[0]?.id).toBe(addResult.id);
      expect(hits[0]?.version).toBe(1);

      const rejected = await mutate.execute({
        action: "add", title: "自动归档", category: "arch_decision", content: "启用自动归档",
        evidence_quote: "是否启用自动归档还没定",
      }, toolContext);
      expect(JSON.parse(rejected.content)).toMatchObject({ code: "unverified_evidence" });
      expect((await runtime.service.listActive())[0]).toMatchObject({
        source: "manual", source_ref: "local:user",
      });

      const invalid = JSON.parse(
        (
          await mutate.execute(
            { action: "add", title: "过长", category: "domain_rule", content: "字".repeat(801) },
            {}
          )
        ).content
      ) as { success: boolean; code: string };
      expect(invalid.success).toBe(false);
      expect(invalid.code).toBe("content_too_long");

      const logText = readFileSync(
        join(dirname(runtime.config.storagePath), "test.log"),
        "utf-8"
      );
      expect(logText).toContain("memory search");
      expect(logText).toMatch(/"hits":1/);
      expect(logText).toContain("memory tool error");
      expect(logText).toContain("unverified_evidence");
    } finally {
      await runtime.cleanup();
    }
  });

  it("returns a memory's original conversation by source id with redaction and graceful fallback", async () => {
    const runtime = createTestRuntime();
    const added: Array<{ name: string; execute: (args: unknown, point: unknown) => Promise<{ content: string }> }> = [];
    const ctx = {
      tool: {
        transform: async (callback: (editor: unknown) => void) => {
          callback({
            add: (tool: { name: string }) => added.push(tool as never),
            get: () => undefined,
            list: () => [],
            namespace: () => {},
            update: () => {},
            remove: () => {},
          });
        },
      },
    } as unknown as Context;
    const docText = "接口文档：POST /api/v2/orders/refund\nHeader：X-Tenant-Id\n超时：30s，错误码 ORDER_TIMEOUT_503\n凭据：password: abc12345\n" +
      "详细说明".repeat(1260);
    const summary = "退款接口 POST /api/v2/orders/refund 超时 30s 返回错误码 ORDER_TIMEOUT_503。";
    try {
      await registerMemoryTools(ctx, runtime.service, {
        getMessages: async (sessionID) => {
          if (sessionID === "s-long") {
            return [
              { id: "u-doc", type: "user", text: docText, time: { created: 100 } },
              { id: "a-sum", type: "assistant", text: summary, time: { created: 200 } },
            ];
          }
          throw new Error("session deleted");
        },
        blockedPatterns: [],
        onWrite: () => {},
      });
      const search = added.find((tool) => tool.name === "memory_search")!;
      runtime.embedder.set("退款接口契约\n退款接口当前摘要", 0);
      runtime.embedder.set("退款接口原文\n退款接口用户原文摘要", 1.2);
      runtime.embedder.set("手工规则\n手工记忆正文", 2.4);
      runtime.embedder.set("已删除会话\n来源会话丢失", 3.6);
      const withAssistantSource = await runtime.service.importRecord({
        title: "退款接口契约",
        category: "data_constraint",
        content: "退款接口当前摘要",
        source_ref: "opencode-session:s-long/message:a-sum",
      });
      const withUserSource = await runtime.service.importRecord({
        title: "退款接口原文",
        category: "data_constraint",
        content: "退款接口用户原文摘要",
        source_ref: "opencode-session:s-long/message:u-doc",
      });
      const noSource = await runtime.service.mutate({
        action: "add", title: "手工规则", category: "domain_rule", content: "手工记忆正文",
      });
      const missing = await runtime.service.importRecord({
        title: "已删除会话", category: "domain_rule", content: "来源会话丢失",
        source_ref: "opencode-session:s-missing/message:m1",
      });

      const original = JSON.parse((await search.execute({ source_id: withAssistantSource.id }, {})).content) as {
        id: string; title: string; content: string; original_available: boolean; truncated: boolean;
        messages: Array<{ id: string; role: string; text: string }>;
      };
      expect(original).toMatchObject({
        id: withAssistantSource.id, title: "退款接口契约", content: "退款接口当前摘要",
        original_available: true, truncated: false,
      });
      expect(original.messages.map((message) => message.id)).toEqual(["u-doc", "a-sum"]);
      expect(original.messages[0]!.text.length).toBeGreaterThan(5000);
      expect(original.messages[0]!.text).toContain("/api/v2/orders/refund");
      expect(original.messages[0]!.text).toContain("[REDACTED]");
      expect(original.messages[0]!.text).not.toContain("abc12345");
      expect(JSON.stringify(original)).not.toContain("abc12345");

      const userAnchor = JSON.parse((await search.execute({ source_id: withUserSource.id }, {})).content) as {
        original_available: boolean; messages: Array<{ id: string }>;
      };
      expect(userAnchor.original_available).toBe(true);
      expect(userAnchor.messages.map((message) => message.id)).toEqual(["u-doc", "a-sum"]);

      const plain = JSON.parse((await search.execute({ source_id: noSource.id }, {})).content) as Record<string, unknown>;
      expect(plain).toEqual({
        id: noSource.id, title: "手工规则", content: "手工记忆正文",
        original_available: false, note: "未另存原文，以上为当前完整正文",
      });

      const unavailable = JSON.parse((await search.execute({ source_id: missing.id }, {})).content) as {
        content: string; original_available: boolean; note?: string;
      };
      expect(unavailable).toMatchObject({ content: "来源会话丢失", original_available: false });
      expect(unavailable.note).toBeTruthy();

      // New sources must work without even trying session.context().
      const compactedDoc =
        "商城统一下单接口 v2 规范：POST /api/v2/mall/order/create，Header X-Mall-Channel，必填 skuId/quantity/couponCode/idempotencyKey，超时 15 分钟自动释放，锁库存错误码 ERR_STOCK_LOCK_4009。" +
        "补充详细字段说明：".repeat(30) +
        "第 23 字段 extraPromoTag 仅 VIP3+ 渠道必填，最长 32 字符，错误码 ERR_VIP_PROMO_4023；测试凭据 password: secret9999";
      const extracted = await runAutoExtraction("s-compacted", runtime.config, {
        service: runtime.service,
        readPrompt: () => "PROMPT",
        getMessages: async () => [
          { id: "u-pre", type: "user", text: compactedDoc, time: { created: 10 } },
          {
            id: "a-pre",
            type: "assistant",
            text: "已整理商城统一下单接口 POST /api/v2/mall/order/create，超时 15 分钟释放，锁库存错误码 ERR_STOCK_LOCK_4009。",
            time: { created: 11 },
          },
        ],
        generate: async () =>
          JSON.stringify([
            {
              action: "add",
              title: "商城下单v2摘要",
              kind: "knowledge",
              category: "domain_rule",
              content: "商城统一下单接口 POST /api/v2/mall/order/create，超时 15 分钟释放，锁库存错误码 ERR_STOCK_LOCK_4009。",
              related_files: [],
              confidence: "confirmed",
              evidence_index: 2,
              evidence_quote: "商城统一下单接口 POST /api/v2/mall/order/create，超时 15 分钟释放，锁库存错误码 ERR_STOCK_LOCK_4009。",
            },
          ]),
      });
      expect(extracted.added).toBe(1);
      const compactedId = extracted.additions![0]!.id;

      added.length = 0;
      let reads = 0;
      await registerMemoryTools(ctx, runtime.service, {
        getMessages: async () => { reads++; throw Error("no host"); },
        blockedPatterns: [],
        onWrite: () => {},
      });
      const compactedSearch = added.find((tool) => tool.name === "memory_search")!;
      const recovered = JSON.parse((await compactedSearch.execute({ source_id: compactedId }, {})).content) as {
        original_available: boolean; messages: Array<{ id: string; role: string; text: string }>; truncated: boolean;
      };
      expect(recovered.original_available).toBe(true);
      expect(recovered.truncated).toBe(false);
      expect(reads).toBe(0);
      expect(recovered.messages.map((m) => m.id)).toEqual(["1"]);
      expect(recovered.messages[0]!.text).toContain("extraPromoTag");
      expect(recovered.messages[0]!.text).toContain("ERR_VIP_PROMO_4023");
      expect(recovered.messages[0]!.text).not.toContain("secret9999");
      expect(recovered.messages[0]!.text).toContain("[REDACTED]");

      const logText = readFileSync(join(dirname(runtime.config.storagePath), "test.log"), "utf-8");
      expect(logText).toContain("memory source read");
      expect(logText).toContain('"via":"snapshot"');
      expect(logText).not.toContain("abc12345");
      expect(logText).not.toContain("secret9999");
      expect(logText).not.toContain("extraPromoTag");
      expect(logText).not.toContain("详细说明");
      expect(logText).not.toContain("退款接口当前摘要");
    } finally {
      await runtime.cleanup();
    }
  });

  it("writes directly without LLM verify by default and supports hiding memory_mutate", async () => {
    const runtime = createTestRuntime();
    const added: Array<{ name: string; execute: (args: unknown, ctx: unknown) => Promise<{ content: string }> }> = [];
    const ctx = {
      tool: {
        transform: async (callback: (editor: unknown) => void) => {
          callback({
            add: (tool: { name: string }) => added.push(tool as never),
            get: () => undefined,
            list: () => [],
            namespace: () => {},
            update: () => {},
            remove: () => {},
          });
        },
      },
    } as unknown as Context;

    let verifyCalls = 0;
    try {
      let request = "记住：发版前必须先刷缓存";
      const previous = "蓝桥网关调用费用服务时，Header 必填 X-Fees。错误码 FEE_MISSING。";
      await registerMemoryTools(ctx, runtime.service, {
        getMessages: async () => [
          { id: "a0", type: "assistant", text: previous },
          { id: "u1", type: "user", text: request, time: {
            created: request.startsWith("归档") ? 40 : request.startsWith("规则更正") ? 20 : request.startsWith("把代码") ? 30 : 10,
          } },
        ],
        verify: async () => {
          verifyCalls++;
          return [{ supported: true }];
        },
        blockedPatterns: [],
        onWrite: () => {},
      });
      const mutate = added.find((tool) => tool.name === "memory_mutate")!;
      expect((mutate as unknown as { description: string }).description).not.toContain("learn");
      expect(JSON.parse((await mutate.execute({ action: "learn" }, {})).content).code).toBe("learning_disabled");
      const result = JSON.parse(
        (
          await mutate.execute(
            {
              action: "add",
              title: "发版缓存坑",
              category: "pitfall",
              content: "发版前必须先刷新本地配置缓存，否则旧规则残留",
            },
            { sessionID: "s2", messageID: "a1" }
          )
        ).content
      ) as { success: boolean; id: string };
      expect(result.success).toBe(true);
      expect(verifyCalls).toBe(0);

      runtime.embedder.set("蓝桥费用\n蓝桥网关调用费用服务时，Header 必填 X-Fees。", 0);
      runtime.embedder.set("蓝桥费用\n费用服务使用请求头 X-Fees-New。", 0);
      const save = async () => JSON.parse((await mutate.execute({
        action: "add", title: "蓝桥费用", category: "domain_rule",
        content: "蓝桥网关调用费用服务时，Header 必填 X-Fees。", evidence_quote: "Header 必填 X-Fees",
      }, { sessionID: "s2", messageID: "a2" })).content);
      request = "分析一下这个接口";
      expect((await save()).code).toBe("unverified_evidence");
      request = "不要记住这条";
      expect((await save()).code).toBe("unverified_evidence");
      request = "把刚才的结论记住";
      const manual = await save();
      expect(manual.success).toBe(true);
      expect((await runtime.service.getActive(manual.id))?.source_ref).toBe("local:assistant");
      expect((await runtime.service.getSourceSnapshot(manual.id))?.messages[0]?.text).toBe(previous);
      request = "规则更正：费用服务的请求头改为 X-Fees-New，之前的说法作废。";
      const updated = await mutate.execute({
        action: "update", id: manual.id, version: 1, title: "蓝桥费用", category: "domain_rule",
        content: "费用服务使用请求头 X-Fees-New。",
      }, { sessionID: "s2", messageID: "a3" });
      expect(JSON.parse(updated.content)).toMatchObject({ success: true, version: 2 });
      expect((await runtime.service.getSourceSnapshot(manual.id))?.messages[0]?.text).toBe(request);
      const snapBefore = await runtime.service.getSourceSnapshot(manual.id);
      request = "把代码里的超时改一下";
      expect((await mutate.execute({
        action: "update", id: manual.id, version: 2, title: "蓝桥费用", category: "domain_rule",
        content: "费用服务使用请求头 X-Fees-New。",
      }, { sessionID: "s2", messageID: "a3" })).content).toContain("unverified_evidence");
      expect(await runtime.service.getSourceSnapshot(manual.id)).toEqual(snapBefore);
      request = "归档这条记忆";
      const archive = async (version: number) => JSON.parse((await mutate.execute({
        action: "delete", id: manual.id, version,
      }, { sessionID: "s2", messageID: "a4" })).content);
      expect((await archive(1)).code).toBe("version_conflict");
      expect((await archive(2)).success).toBe(true);
      expect(await runtime.service.getActive(manual.id)).toBeUndefined();

      // Hide mutate when mutateEnabled=false
      added.length = 0;
      await registerMemoryTools(ctx, runtime.service, {
        getMessages: async () => [],
        blockedPatterns: [],
        onWrite: () => {},
        mutateEnabled: false,
      });
      expect(added.map((tool) => tool.name)).toEqual(["memory_search"]);
    } finally {
      await runtime.cleanup();
    }
  });
});
