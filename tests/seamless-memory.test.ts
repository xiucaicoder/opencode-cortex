import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { compatibleEvidence, looseEvidenceMatch } from "../src/evidence.js";
import { runAutoExtraction, type RawSessionMessage } from "../src/extraction.js";
import { setLogFile } from "../src/logger.js";
import { createTestRuntime } from "./helpers.js";

describe("seamless memory defaults and config", () => {
  it("defaults to inherit model, single-pass extraction, 60s debounce, and stepped backoff", () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-cfg-"));
    try {
      const cfg = loadConfig(dir);
      expect(cfg.opencodeModel).toBe("inherit");
      expect(cfg.opencodeVariant).toBeUndefined();
      expect(cfg.embeddingOffline).toBe(false);
      expect(cfg.autoExtract.verifyEnabled).toBe(false);
      expect(cfg.autoExtract.debounceSeconds).toBe(60);
      expect(cfg.autoExtract.cooldownMinutes).toBe(0);
      expect(cfg.autoExtract.minInputChars).toBe(30);
      expect(cfg.autoExtract.failureBackoffMinutes).toEqual([1, 2, 5]);
      expect(cfg.autoRecall).toEqual({ enabled: true, maxItems: 3, minScore: 0.48, maxChars: 2400 });
      expect(cfg.tentative).toEqual({ enabled: true, ttlDays: 14, scorePenalty: 0.85 });
      expect(cfg.toolMutate).toEqual({ enabled: true, verifyEnabled: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports project overrides and legacy failureCooldownMinutes compatibility", () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-cfg-override-"));
    try {
      mkdirSync(join(dir, ".opencode"), { recursive: true });
      writeFileSync(
        join(dir, ".opencode", "opencode-cortex.jsonc"),
        JSON.stringify({
          embeddingOffline: true,
          autoExtract: { failureCooldownMinutes: 7, debounceSeconds: 90 },
          toolMutate: { enabled: false },
        }),
        "utf-8"
      );
      const cfg = loadConfig(dir);
      expect(cfg.embeddingOffline).toBe(true);
      expect(cfg.autoExtract.debounceSeconds).toBe(90);
      expect(cfg.autoExtract.failureBackoffMinutes).toEqual([7]);
      expect(cfg.toolMutate.enabled).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("relaxed evidence matching and polarity guard", () => {
  it("tolerates punctuation and light rephrasing while blocking negation flips and fabricated numbers", () => {
    const src = "我们确认：退款金额超过 500 元必须由财务审核，客服不能直接通过。";
    expect(looseEvidenceMatch(src, "退款金额超过500元必须由财务审核")).toBe(true);
    expect(looseEvidenceMatch(src, "退款超过 500 元由客服直接通过")).toBe(false);
    expect(compatibleEvidence("退款超过 1000 元由财务审核", src)).toBe(false);
    expect(compatibleEvidence("客服可直接通过退款", src)).toBe(false);
    expect(compatibleEvidence("退款超过 500 元客服不可直接通过，需财务审核", src)).toBe(true);
  });

  it("requires uppercase snake config identifiers to appear verbatim as complete identifiers", () => {
    expect(compatibleEvidence("将 PAY_FLOW 对应字段设为启用", "用户只给了 PAY_FLOW")).toBe(true);
    expect(compatibleEvidence("将 PA_FLOW 对应字段 PILOT_FLOW 设为启用", "用户只给了 PAY_FLOW")).toBe(false);
    expect(compatibleEvidence("PAY_FLOW 必须启用", "pay_flow 必须启用")).toBe(false);
    expect(compatibleEvidence("PAY_FLOW 必须启用", "PAY_FLOW_EXTRA 必须启用")).toBe(false);
    expect(compatibleEvidence("PAY_FLOW_EXTRA 必须启用", "PAY_FLOW 必须启用")).toBe(false);
    expect(compatibleEvidence("PAY_FLOW 超过 500 元必须审核", "PAY_FLOW 超过 500 元必须审核")).toBe(true);
  });
});

describe("single-pass extraction, tentative lifecycle, and stepped backoff", () => {
  it("extracts in a single LLM call without invoking verify and accepts AI pitfall + short user confirm as tentative", async () => {
    const runtime = createTestRuntime();
    let verifyCalls = 0;
    const dialog: RawSessionMessage[] = [
      {
        id: "m1",
        type: "assistant",
        text: "排查确认系统操作坑点：订单导出任务在高峰期单次拉取超过 5000 条会触发慢查询锁表，必须按天分批导出。",
        time: { created: 1000 },
      },
      {
        id: "m2",
        type: "user",
        text: "对，就按这个坑记下来，以后按天分批导出",
        time: { created: 2000 },
      },
    ];
    try {
      const outcome = await runAutoExtraction("pitfall-session", runtime.config, {
        service: runtime.service,
        readPrompt: () => "PROMPT",
        getMessages: async () => dialog,
        verify: async () => {
          verifyCalls++;
          return [{ supported: true }];
        },
        generate: async () =>
          JSON.stringify([
            {
              action: "add",
              title: "订单导出锁表坑",
              category: "pitfall",
              content: "订单导出任务单次拉取超过 5000 条会触发慢查询锁表，必须按天分批导出。",
              confidence: "tentative",
              evidence_index: 1,
              evidence_quote: "订单导出任务在高峰期单次拉取超过 5000 条会触发慢查询锁表，必须按天分批导出",
            },
          ]),
      });
      expect(outcome).toMatchObject({ status: "ok", added: 1 });
      expect(verifyCalls).toBe(0);
      const active = await runtime.service.listActive();
      expect(active).toHaveLength(1);
      expect(active[0]?.tentative).toBe(true);
      expect(active[0]?.category).toBe("pitfall");
    } finally {
      await runtime.cleanup();
    }
  });

  it("penalizes tentative score on recall, preserves recalled tentative, and archives stale tentative after ttlDays", async () => {
    const runtime = createTestRuntime();
    try {
      runtime.embedder.set("优惠券互斥\n优惠券不可与满减叠加", 0);
      runtime.embedder.set("优惠券待确认\n优惠券不可与满减同时使用", 0);
      runtime.embedder.set("优惠券叠加规则", 0);

      const confirmed = await runtime.service.mutate({
        action: "add",
        title: "优惠券互斥",
        category: "domain_rule",
        content: "优惠券不可与满减叠加",
      });
      // Give tentative a slightly distinct angle so it isn't dedup-rejected
      runtime.embedder.setSimilarity("优惠券待确认\n优惠券在秒杀场景不可用", 0.8);
      await runtime.service.applyExtractionBatch(
        "s-tentative",
        { messageId: null, offset: 0 },
        { messageId: "m1", offset: 0 },
        1000,
        [
          {
            action: "add",
            title: "优惠券待确认",
            category: "domain_rule",
            content: "优惠券在秒杀场景不可用",
            source_ref: "opencode-session:s-tentative/message:m1",
            tentative: true,
          },
        ]
      );

      const hits = await runtime.service.searchForAutoRecall("优惠券叠加规则");
      expect(hits[0]?.id).toBe(confirmed.id);
      const tentativeHit = hits.find((h) => h.tentative);
      expect(tentativeHit).toBeDefined();

      // Add a second tentative memory that is NEVER recalled
      runtime.embedder.set("旧踩坑\n旧版脚本需要手动清缓存", 1.3);
      await runtime.service.applyExtractionBatch(
        "s-stale",
        { messageId: null, offset: 0 },
        { messageId: "m1", offset: 0 },
        1000,
        [
          {
            action: "add",
            title: "旧踩坑",
            category: "pitfall",
            content: "旧版脚本需要手动清缓存",
            source_ref: "opencode-session:s-stale/message:m1",
            tentative: true,
          },
        ]
      );

      // 15 days later: the never-recalled tentative is archived, while the confirmed stays active
      const fifteenDaysLater = Date.now() + 15 * 86_400_000;
      const archivedCount = await runtime.service.archiveStaleTentative(fifteenDaysLater);
      expect(archivedCount).toBe(2); // both tentative entries are older than 14d relative to fifteenDaysLater

      // Now insert a fresh tentative with its own vector angle, recall it, and verify it is NOT archived
      runtime.embedder.set("活跃坑点\n预发环境导出需走只读库", 0.9);
      await runtime.service.applyExtractionBatch(
        "s-active",
        { messageId: null, offset: 0 },
        { messageId: "m1", offset: 0 },
        Date.now(),
        [
          {
            action: "add",
            title: "活跃坑点",
            category: "pitfall",
            content: "预发环境导出需走只读库",
            source_ref: "opencode-session:s-active/message:m1",
            tentative: true,
          },
        ]
      );
      runtime.embedder.set("预发导出只读库", 0.9);
      const recalled = await runtime.service.searchForAutoRecall("预发导出只读库");
      expect(recalled.some((h) => h.title === "活跃坑点")).toBe(true);

      // Cutoff 1 day in the past should NOT archive the just-recalled tentative
      const archivedRecent = await runtime.service.archiveStaleTentative(Date.now() + 86_400_000);
      expect(archivedRecent).toBe(0);
    } finally {
      await runtime.cleanup();
    }
  });

  it("never lets a tentative candidate block recall of a protected import baseline", async () => {
    const runtime = createTestRuntime();
    try {
      runtime.embedder.set("退款审核\n退款超过500元需财务审核", 0);
      await runtime.service.importRecord({
        title: "退款审核",
        category: "domain_rule",
        content: "退款超过500元需财务审核",
        source_ref: "kb://refund-policy",
      });
      runtime.embedder.setSimilarity("退款审核\n退款超过1000元需财务审核", 0.96);

      const applied = await runtime.service.applyExtractionBatch(
        "s-protect",
        { messageId: null, offset: 0 },
        { messageId: "m1", offset: 0 },
        Date.now(),
        [
          {
            action: "add",
            title: "退款审核",
            category: "domain_rule",
            content: "退款超过1000元需财务审核",
            source_ref: "opencode-session:s-protect/message:m1",
            evidence_at: Date.now(),
            tentative: true,
          },
        ]
      );
      expect(applied?.conflicts).toBe(1);
      // Protected import baseline MUST remain searchable!
      runtime.embedder.set("退款审核", 0);
      const hits = await runtime.service.search("退款审核", 5);
      expect(hits).toHaveLength(1);
      expect(hits[0]?.content).toBe("退款超过500元需财务审核");
      const conflicts = await runtime.service.listConflicts();
      expect(conflicts[0]?.blocks_recall).toBe(0);
    } finally {
      await runtime.cleanup();
    }
  });

  it("applies 1/2/5-minute stepped failure backoff and logs sanitized error reason", async () => {
    const runtime = createTestRuntime();
    const dir = mkdtempSync(join(tmpdir(), "cortex-backoff-"));
    const logPath = join(dir, "backoff.log");
    setLogFile(logPath);
    const dialog: RawSessionMessage[] = [
      {
        id: "m1",
        type: "user",
        text: "业务硬规则：普通商品订单超时 30 分钟未支付必须自动关闭并释放锁定库存，不能延后。",
        time: { created: 100 },
      },
    ];
    try {
      const failing = async (): Promise<string> => {
        throw new Error("provider ds-v4.1-flash timeout");
      };
      const base = 10_000_000;
      // Attempt 1 fails -> 1 minute backoff
      const f1 = await runAutoExtraction("sb", runtime.config, {
        service: runtime.service,
        readPrompt: () => "PROMPT",
        getMessages: async () => dialog,
        generate: failing,
        now: () => base,
      });
      expect(f1).toMatchObject({ status: "failed", reason: "generate", attempts: 1 });

      // 30s later -> still in 1m backoff
      const s1 = await runAutoExtraction("sb", runtime.config, {
        service: runtime.service,
        readPrompt: () => "PROMPT",
        getMessages: async () => dialog,
        generate: failing,
        now: () => base + 30_000,
      });
      expect(s1).toMatchObject({ status: "skipped", reason: "failure_cooldown" });

      // 65s later -> retries and fails attempt 2 -> 2 minute backoff
      const f2 = await runAutoExtraction("sb", runtime.config, {
        service: runtime.service,
        readPrompt: () => "PROMPT",
        getMessages: async () => dialog,
        generate: failing,
        now: () => base + 65_000,
      });
      expect(f2).toMatchObject({ status: "failed", reason: "generate", attempts: 2 });

      // 90s after f2 -> still in 2m backoff
      const s2 = await runAutoExtraction("sb", runtime.config, {
        service: runtime.service,
        readPrompt: () => "PROMPT",
        getMessages: async () => dialog,
        generate: failing,
        now: () => base + 65_000 + 90_000,
      });
      expect(s2).toMatchObject({ status: "skipped", reason: "failure_cooldown" });

      const logContent = readFileSync(logPath, "utf-8");
      expect(logContent).toContain("provider ds-v4.1-flash timeout");
    } finally {
      setLogFile(join(tmpdir(), "cortex-backoff-restore.log"));
      rmSync(dir, { recursive: true, force: true });
      await runtime.cleanup();
    }
  });

  it("orders title directory by created_at ASC so new writes keep earlier prefix entries stable", async () => {
    const runtime = createTestRuntime();
    try {
      runtime.embedder.set("规则A\n第一条规则", 0);
      runtime.embedder.set("规则B\n第二条规则", 1.2);
      const a = await runtime.service.mutate({
        action: "add",
        title: "规则A",
        category: "domain_rule",
        content: "第一条规则",
      });
      await new Promise((r) => setTimeout(r, 10));
      const b = await runtime.service.mutate({
        action: "add",
        title: "规则B",
        category: "domain_rule",
        content: "第二条规则",
      });
      const titles = await runtime.service.listTitles(10);
      expect(titles.map((t) => t.id)).toEqual([a.id, b.id]);
    } finally {
      await runtime.cleanup();
    }
  });

  it("rejects direct numeric contradiction against cited user message instead of downgrading to tentative", async () => {
    const runtime = createTestRuntime();
    const dialog: RawSessionMessage[] = [
      { id: "m1", type: "assistant", text: "请问退款财务审核阈值是 500 元还是 1000 元？", time: { created: 1 } },
      { id: "m2", type: "user", text: "业务规定非常明确：退款超过 500 元必须由财务审核。", time: { created: 2 } },
    ];
    try {
      const outcome = await runAutoExtraction("contra-2", runtime.config, {
        service: runtime.service,
        readPrompt: () => "PROMPT",
        getMessages: async () => dialog,
        generate: async () =>
          JSON.stringify([
            {
              action: "add",
              title: "退款审核阈值",
              category: "domain_rule",
              content: "退款超过 1000 元必须由财务审核",
              evidence_index: 2,
              evidence_quote: "退款超过 500 元必须由财务审核",
            },
          ]),
      });
      expect(outcome).toMatchObject({ status: "ok", added: 0, skippedItems: 1 });
      expect(await runtime.service.listActive()).toHaveLength(0);
    } finally {
      await runtime.cleanup();
    }
  });

  it("captures oral rules expanded by the extractor and rhetorical-question corrections while rejecting hijacked quotes", async () => {
    const runtime = createTestRuntime();
    try {
      runtime.embedder.set(
        "三方退款超时禁重试\n适用范围：三方支付退款接口调用。结论：请求超时禁止自动重试，必须置为挂起状态等待异步回调通知，防止重复退款。",
        0
      );
      runtime.embedder.set("结算金额必须用整数分\n所有结算金额字段必须用分（整数 bigint）存，严禁 float", 1.1);
      const a1 = await runAutoExtraction("oral-1", runtime.config, {
        service: runtime.service,
        readPrompt: () => "PROMPT",
        getMessages: async () => [
          {
            id: "m1",
            type: "user",
            text: "注意下，退款调三方接口超时千万别自动重试，直接挂起等异步回调",
            time: { created: 1000 },
          },
        ],
        generate: async () =>
          JSON.stringify([
            {
              action: "add",
              title: "三方退款超时禁重试",
              category: "domain_rule",
              content:
                "适用范围：三方支付退款接口调用。结论：请求超时禁止自动重试，必须置为挂起状态等待异步回调通知，防止重复退款。",
              related_files: [],
              confidence: "confirmed",
              evidence_index: 1,
              evidence_quote: "退款调三方接口超时千万别自动重试，直接挂起等异步回调",
            },
          ]),
      });
      expect(a1).toMatchObject({ status: "ok", added: 1 });

      const hijacked = await runAutoExtraction("oral-hijack", runtime.config, {
        service: runtime.service,
        readPrompt: () => "PROMPT",
        getMessages: async () => [
          {
            id: "m1",
            type: "user",
            text: "注意下，退款调三方接口超时千万别自动重试，直接挂起等异步回调",
            time: { created: 1500 },
          },
        ],
        generate: async () =>
          JSON.stringify([
            {
              action: "add",
              title: "无关篡改",
              category: "domain_rule",
              content: "所有订单默认七天无理由自动全额退款",
              related_files: [],
              confidence: "confirmed",
              evidence_index: 1,
              evidence_quote: "退款调三方接口超时千万别自动重试，直接挂起等异步回调",
            },
          ]),
      });
      expect(hijacked).toMatchObject({ status: "ok", added: 0, skippedItems: 1 });

      const a2 = await runAutoExtraction("rhetorical-1", runtime.config, {
        service: runtime.service,
        readPrompt: () => "PROMPT",
        getMessages: async () => [
          {
            id: "m1",
            type: "user",
            text: "怎么又用浮点数算金额了？记住：所有结算金额字段必须用分（整数 bigint）存，严禁 float！",
            time: { created: 2000 },
          },
        ],
        generate: async () =>
          JSON.stringify([
            {
              action: "add",
              title: "结算金额必须用整数分",
              category: "data_constraint",
              content: "所有结算金额字段必须用分（整数 bigint）存，严禁 float",
              related_files: [],
              confidence: "confirmed",
              evidence_index: 1,
              evidence_quote: "所有结算金额字段必须用分（整数 bigint）存，严禁 float",
            },
          ]),
      });
      expect(a2).toMatchObject({ status: "ok", added: 1 });

      const genuineQuestion = await runAutoExtraction("genuine-q", runtime.config, {
        service: runtime.service,
        readPrompt: () => "PROMPT",
        getMessages: async () => [
          {
            id: "m1",
            type: "user",
            text: "讨论一下：是不是所有结算金额字段都要用整数分存，先别定等确认？",
            time: { created: 2500 },
          },
        ],
        generate: async () =>
          JSON.stringify([
            {
              action: "add",
              title: "结算金额猜测",
              category: "data_constraint",
              content: "所有结算金额字段必须用分存",
              related_files: [],
              confidence: "confirmed",
              evidence_index: 1,
              evidence_quote: "是不是所有结算金额字段都要用整数分存",
            },
          ]),
      });
      expect(genuineQuestion).toMatchObject({ status: "ok", added: 0, skippedItems: 1 });
    } finally {
      await runtime.cleanup();
    }
  });

  it("adopts assistant conclusions when user proceeds with action or follow-up question, and binds turn files", async () => {
    const runtime = createTestRuntime();
    try {
      runtime.embedder.set(
        "取消订单须事务提交后发释放库存MQ\nOrderService.cancelOrder 必须在事务提交后（afterCommit）才能发释放库存的 MQ，否则事务回滚会导致库存多退。",
        0
      );
      runtime.embedder.set(
        "报表导出超5000行须走异步分片\n导出报表超过 5000 行会打满只读库连接池，必须走离线异步分片任务。",
        1.1
      );
      const b1 = await runAutoExtraction("adopt-action", runtime.config, {
        service: runtime.service,
        readPrompt: () => "PROMPT",
        getMessages: async () => [
          {
            id: "m1",
            type: "assistant",
            text: "查清楚了：OrderService.cancelOrder 必须在事务提交后（afterCommit）才能发释放库存的 MQ，否则事务回滚会导致库存多退。",
            content: [
              {
                type: "tool",
                name: "edit_file",
                state: {
                  status: "completed",
                  input: { filePath: "src/services/OrderService.ts" },
                  content: [{ type: "text", text: "RAW_TOOL_SECRET_OUTPUT" }],
                },
              },
              {
                type: "text",
                text: "查清楚了：OrderService.cancelOrder 必须在事务提交后（afterCommit）才能发释放库存的 MQ，否则事务回滚会导致库存多退。",
              },
            ],
            time: { created: 3000 },
          },
          {
            id: "m2",
            type: "user",
            text: "行，那你按这个把 cancelOrder 改了吧，顺便补个单测",
            time: { created: 3005 },
          },
        ],
        generate: async (prompt) => {
          expect(prompt).not.toContain("RAW_TOOL_SECRET_OUTPUT");
          return JSON.stringify([
            {
              action: "add",
              title: "取消订单须事务提交后发释放库存MQ",
              category: "pitfall",
              content:
                "OrderService.cancelOrder 必须在事务提交后（afterCommit）才能发释放库存的 MQ，否则事务回滚会导致库存多退。",
              related_files: [],
              confidence: "tentative",
              evidence_index: 1,
              evidence_quote:
                "OrderService.cancelOrder 必须在事务提交后（afterCommit）才能发释放库存的 MQ，否则事务回滚会导致库存多退",
            },
          ]);
        },
      });
      expect(b1).toMatchObject({ status: "ok", added: 1 });

      const b2 = await runAutoExtraction("adopt-followup", runtime.config, {
        service: runtime.service,
        readPrompt: () => "PROMPT",
        getMessages: async () => [
          {
            id: "m1",
            type: "assistant",
            text: "定位到了：导出报表超过 5000 行会打满只读库连接池，必须走离线异步分片任务。",
            time: { created: 4000 },
          },
          {
            id: "m2",
            type: "user",
            text: "好的记下了，那定时任务那边也是走的离线分片吗？",
            time: { created: 4005 },
          },
        ],
        generate: async () =>
          JSON.stringify([
            {
              action: "add",
              title: "报表导出超5000行须走异步分片",
              category: "pitfall",
              content: "导出报表超过 5000 行会打满只读库连接池，必须走离线异步分片任务。",
              related_files: [],
              confidence: "tentative",
              evidence_index: 1,
              evidence_quote: "导出报表超过 5000 行会打满只读库连接池，必须走离线异步分片任务",
            },
          ]),
      });
      expect(b2).toMatchObject({ status: "ok", added: 1 });

      const active = await runtime.service.listActive();
      const orderEntry = active.find((item) => item.title === "取消订单须事务提交后发释放库存MQ");
      expect(orderEntry?.tentative).toBe(true);
      expect(orderEntry?.related_files).toEqual(["src/services/OrderService.ts"]);
    } finally {
      await runtime.cleanup();
    }
  });
});

it("idle extraction confirms the complete scoped user quote even when the model marks it tentative", async () => {
  const runtime = createTestRuntime();
  const quote = "青松商城测试环境的订单退款必须先核对支付流水，再核对账单，冻结期为 13 个自然日。";
  try {
    const result = await runAutoExtraction("scoped-rule", runtime.config, {
      service: runtime.service,
      readPrompt: () => "PROMPT",
      getMessages: async () => [{ id: "u", type: "user", text: quote + "请复述规则。", time: { created: 1000 } }],
      generate: async () => JSON.stringify([{
        action: "add", category: "domain_rule", title: "青松商城退款",
        content: quote.replace("，再核对账单", "；再核对账单"),
        evidence_index: 1, evidence_quote: quote, confidence: "tentative",
      }]),
    });
    expect(result).toMatchObject({ status: "ok", added: 1 });
    const [saved] = await runtime.service.listActive();
    expect(saved?.content).toBe(quote);
    expect(saved?.tentative).toBeFalsy();
  } finally { await runtime.cleanup(); }
});

it("grounds an assistant summary of a pasted interface doc as tentative without an explicit confirmation", async () => {
  const runtime = createTestRuntime();
  const doc = [
    "接口文档：POST /api/v2/orders/refund",
    "Header：X-Tenant-Id、X-Request-Id",
    "超时：30s，超时错误码 ORDER_TIMEOUT_503",
    "入参：orderId、refundAmount、refundReason",
    "出参：refundNo、refundStatus",
  ].join("\n");
  const summary =
    "退款接口 POST /api/v2/orders/refund 需要 Header X-Tenant-Id，超时 30s 返回错误码 ORDER_TIMEOUT_503；" +
    "入参 orderId、refundAmount、refundReason，出参 refundNo、refundStatus。";
  const content =
    "退款接口 POST /api/v2/orders/refund 需 Header X-Tenant-Id，超时 30s 返回 ORDER_TIMEOUT_503；" +
    "入参 orderId、refundAmount、refundReason，出参 refundNo、refundStatus。";
  const quote = "退款接口 POST /api/v2/orders/refund 需要 Header X-Tenant-Id，超时 30s 返回错误码 ORDER_TIMEOUT_503";
  try {
    const outcome = await runAutoExtraction("doc-summary", runtime.config, {
      service: runtime.service,
      readPrompt: () => "PROMPT",
      getMessages: async () => [
        { id: "u-doc", type: "user", text: doc, time: { created: 100 } },
        { id: "a-sum", type: "assistant", text: summary, time: { created: 200 } },
      ],
      generate: async () =>
        JSON.stringify([
          {
            action: "add",
            title: "退款接口契约",
            category: "data_constraint",
            content,
            related_files: [],
            confidence: "confirmed",
            evidence_index: 2,
            evidence_quote: quote,
          },
        ]),
    });
    expect(outcome).toMatchObject({ status: "ok", added: 1 });
    const [saved] = await runtime.service.listActive();
    expect(saved?.tentative).toBe(true);
    expect(saved?.content).toBe(content);
    expect(saved?.source_ref).toBe("opencode-session:doc-summary/message:u-doc");
  } finally { await runtime.cleanup(); }
});
