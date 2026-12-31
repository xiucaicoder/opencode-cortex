import { describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@tursodatabase/database";
import { runAutoExtraction, parseExtractionItems, type RawSessionMessage } from "../src/extraction.js";
import { createEvidenceVerifier, type VerifyEvidence } from "../src/evidence.js";
import { setLogFile } from "../src/logger.js";
import { MemoryStore } from "../src/store.js";
import { createSecondService, createTestRuntime } from "./helpers.js";

const messages: RawSessionMessage[] = [
  {
    id: "m1",
    type: "user",
    text: "我们确认：退款金额超过 500 元必须由财务审核，客服不能直接通过。",
    time: { created: 1 },
  },
  {
    id: "m2",
    type: "assistant",
    text: "已记录，退款超过 500 元需要财务审核。",
    time: { created: 2 },
  },
];

const refund = {
  action: "add",
  title: "退款审核",
  category: "domain_rule",
  content: "退款超过 500 元必须财务审核",
  evidence_index: 1,
  evidence_quote: "退款金额超过 500 元必须由财务审核",
};

const verify: VerifyEvidence = async (items) => items.map(() => ({ supported: true }));

describe("extraction output parsing", () => {
  it("returns an empty array for []", () => {
    expect(parseExtractionItems("[]", 10)).toEqual({ items: [], skipped: 0 });
  });

  it("parses fenced JSON and drops shape-invalid items", () => {
    const output = "```json\n" + JSON.stringify([
      refund,
      { ...refund, action: "delete" },
      { ...refund, action: "update" },
    ]) + "\n```";
    const parsed = parseExtractionItems(output, 10);
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0]?.action).toBe("add");
    expect(parsed.skipped).toBe(2);
  });

  it("reads an array with prose and unrelated bracketed words without accepting a truncated result", () => {
    const output = `参考 [旧记忆]，结果是 ${JSON.stringify([refund])}。已完成 [说明]`;
    expect(parseExtractionItems(output, 10).items).toHaveLength(1);
    expect(() => parseExtractionItems(`先给一个结果 []，最终结果 [{`, 10)).toThrow();
  });

  it("throws on non-array output", () => {
    expect(() => parseExtractionItems('{"action":"add"}', 10)).toThrow("JSON 数组");
  });
});

describe("auto extraction", () => {
  it("isolates a conflicting rule without blocking the batch", async () => {
    const runtime = createTestRuntime();
    try {
      runtime.embedder.set("售后时限\n售后期限为180天", 0);
      await runtime.service.mutate({ action: "add", title: "售后时限", category: "domain_rule", content: "售后期限为180天" }, "auto");
      runtime.embedder.setSimilarity("售后时限\n售后期限为90天", 0.97);
      const config = { ...runtime.config, autoExtract: { ...runtime.config.autoExtract, minInputChars: 1, cooldownMinutes: 0 } };
      const outcome = await runAutoExtraction("conflict-session", config, {
        service: runtime.service,
        verify,
        readPrompt: () => "PROMPT",
        getMessages: async () => [{ id: "m1", type: "user", text: "售后期限为90天" }],
        generate: async () => JSON.stringify([{ action: "add", title: "售后时限", category: "domain_rule", content: "售后期限为90天", evidence_index: 1, evidence_quote: "售后期限为90天" }]),
      });
      expect(outcome).toMatchObject({ status: "ok", conflicts: 1 });
      expect((await runtime.service.getSessionState("conflict-session")).last_extracted_message_id).toBe("m1");
      expect(await runtime.service.search("售后期限")).toEqual([]);
      expect(await runtime.service.listTitles(10)).toEqual([]);
      expect(await runtime.service.listConflicts()).toMatchObject([{ content: "售后期限为90天" }]);

      const unrelated = "支付回调以网关流水号幂等";
      runtime.embedder.set("支付回调\n" + unrelated, 1.4);
      const later = await runAutoExtraction("conflict-session", config, {
        service: runtime.service,
        readPrompt: () => "PROMPT",
        verify,
        getMessages: async () => [
          { id: "m1", type: "user", text: "售后期限为90天" },
          { id: "m2", type: "user", text: unrelated },
        ],
        generate: async () => JSON.stringify([{ ...refund, title: "支付回调", content: unrelated, evidence_quote: unrelated }]),
      });
      expect(later).toMatchObject({ status: "ok", added: 1 });

      runtime.embedder.set("售后期限", 0);
      const [uncertain] = await runtime.service.search("售后期限", 1, true);
      expect(uncertain?.content).toBe("售后期限为180天");
      const correction = "确认更正：售后期限为90天";
      const resolved = await runAutoExtraction("confirmed-change", config, {
        service: runtime.service,
        readPrompt: () => "PROMPT",
        verify,
        getMessages: async () => [{ id: "m1", type: "user", text: correction, time: { created: 100 } }],
        generate: async () => JSON.stringify([{ ...refund, action: "update", id: uncertain?.id,
          title: "售后时限", content: "售后期限为90天", evidence_quote: correction }]),
      });
      expect(resolved).toMatchObject({ status: "ok", updated: 1 });
      expect(await runtime.service.listConflicts()).toEqual([]);
      expect((await runtime.service.search("售后期限")).map(({ content }) => content))
        .not.toContain("售后期限为180天");
    } finally { await runtime.cleanup(); }
  });
  it("keeps the existing scope searchable when similar wording has no known contradiction", async () => {
    const runtime = createTestRuntime();
    const original = "普通商品售后期限为签收后90天";
    const reworded = "普通商品签收后的有效售后期为90天";
    const title = "普通商品售后期限";
    runtime.embedder.set(`${title}\n${original}`, 0);
    runtime.embedder.setSimilarity(`${title}\n${reworded}`, 0.97);
    try {
      await runtime.service.mutate({ action: "add", title, category: "domain_rule", content: original }, "auto");
      const config = { ...runtime.config, autoExtract: { ...runtime.config.autoExtract, minInputChars: 1, verifyEnabled: true } };
      const result = await runAutoExtraction("rewording", config, {
        service: runtime.service, verify, readPrompt: () => "PROMPT",
        generate: async () => JSON.stringify([{ ...refund, title, content: reworded, evidence_quote: reworded }]),
        getMessages: async () => [{ id: "m1", type: "user", text: reworded }],
      });
      expect(result).toMatchObject({ status: "ok", conflicts: 1, added: 0 });
      expect((await runtime.service.search(title)).map(({ content }) => content)).toEqual([original]);
      expect(await runtime.service.listConflicts()).toMatchObject([{ blocks_recall: 0, content: reworded }]);
    } finally {
      await runtime.cleanup();
    }
  });

  it("keeps distinct scopes and updates only newer evidence for the same rule", async () => {
    const runtime = createTestRuntime();
    const config = { ...runtime.config, autoExtract: { ...runtime.config.autoExtract, minInputChars: 1, verifyEnabled: true } };
    const oldText = "普通商品售后期限为180天";
    const otherText = "生鲜商品售后期限为7天";
    const newText = "普通商品售后期限为90天";
    const title = "售后时限";
    runtime.embedder.set(`${title}\n${oldText}`, 0);
    runtime.embedder.setSimilarity(`${title}\n${otherText}`, 0.97);
    async function capture(session: string, time: number, text: string, id?: string, distinct?: string) {
      return runAutoExtraction(session, config, {
        service: runtime.service,
        readPrompt: () => "PROMPT",
        verify: async (items) => items.map(() => ({ supported: true, distinct_from: distinct ? [distinct] : [] })),
        getMessages: async () => [{ id: "m1", type: "user", text, time: { created: time } }],
        generate: async () => JSON.stringify([{ ...refund, title,
          action: id ? "update" : "add", id, content: text, evidence_quote: text }]),
      });
    }
    try {
      expect((await capture("original", 100, oldText)).added).toBe(1);
      const original = (await runtime.service.listActive())[0]!;
      expect((await capture("other-scope", 120, otherText, undefined, original.id)).added).toBe(1);
      expect((await capture("correction", 140, newText, original.id)).updated).toBe(1);
      expect((await capture("replay", 110, oldText, original.id)).skippedItems).toBe(1);
      expect((await runtime.service.search("售后期限")).map(({ content }) => content).sort())
        .toEqual([newText, otherText].sort());
      expect(await runtime.service.listConflicts()).toEqual([]);
    } finally {
      await runtime.cleanup();
    }
  });

  it("keeps unsupported semantics out and retries when the verifier is unavailable", async () => {
    const runtime = createTestRuntime();
    const config = { ...runtime.config, autoExtract: { ...runtime.config.autoExtract,
      minInputChars: 1, failureCooldownMinutes: 0, failureBackoffMinutes: [0], verifyEnabled: true } };
    const quote = "这次补偿的原因还没查清";
    const deps = {
      service: runtime.service,
      readPrompt: () => "PROMPT",
      getMessages: async () => [{ id: "m1", type: "user", text: quote }],
      generate: async () => JSON.stringify([{ ...refund, content: "补偿失败源于库存重复扣除", evidence_quote: quote }]),
    };
    try {
      const failed = await runAutoExtraction("unsupported", config, {
        ...deps, verify: async () => { throw new Error("unavailable"); },
      });
      expect(failed.reason).toBe("verify");
      expect((await runtime.service.getSessionState("unsupported")).last_extracted_message_id).toBeNull();
      const result = await runAutoExtraction("unsupported", config, {
        ...deps, verify: createEvidenceVerifier(async (prompt) => {
          expect(prompt).toContain(quote);
          return '[{"supported":false}]';
        }),
      });
      expect(result).toMatchObject({ status: "ok", added: 0, skippedItems: 1 });
      expect((await runtime.service.getSessionState("unsupported")).last_extracted_message_id).toBe("m1");
    } finally {
      await runtime.cleanup();
    }
  });

  it.each([
    ["部分退款不得关闭整单", "部分退款必须关闭整单"],
    ["退款超过500元需要财务审核", "退款超过1000元需要财务审核"],
  ])("rejects a candidate contradicting quoted evidence", async (quote, content) => {
    const runtime = createTestRuntime();
    try {
      const config = { ...runtime.config, autoExtract: { ...runtime.config.autoExtract, minInputChars: 1 } };
      const outcome = await runAutoExtraction("evidence-guard", config, {
        service: runtime.service,
        verify,
        readPrompt: () => "PROMPT",
        getMessages: async () => [{ id: "m1", type: "user", text: quote }],
        generate: async () => JSON.stringify([{ ...refund, content, evidence_quote: quote }]),
      });
      expect(outcome.added).toBe(0);
      expect(await runtime.service.listActive()).toHaveLength(0);
    } finally {
      await runtime.cleanup();
    }
  });
  it("returns [] without writing when the model finds nothing", async () => {
    const runtime = createTestRuntime();
    try {
      const config = {
        ...runtime.config,
        autoExtract: { ...runtime.config.autoExtract, minInputChars: 10 },
      };
      const outcome = await runAutoExtraction("s1", config, {
        service: runtime.service,
        generate: async () => "[]",
        verify,
        readPrompt: () => "PROMPT",
        getMessages: async () => messages,
      });
      expect(outcome.status).toBe("ok");
      expect(outcome.added).toBe(0);
      expect(await runtime.service.listActive()).toHaveLength(0);
    } finally {
      await runtime.cleanup();
    }
  });

  it("writes auto entries through the shared validation path", async () => {
    const runtime = createTestRuntime();
    try {
      const config = {
        ...runtime.config,
        autoExtract: { ...runtime.config.autoExtract, minInputChars: 10, cooldownMinutes: 0 },
      };
      const output = JSON.stringify([
        {
          ...refund,
          related_files: ["src/refund.ts"],
        },
      ]);
      const outcome = await runAutoExtraction("s1", config, {
        service: runtime.service,
        generate: async () => output,
        verify,
        readPrompt: () => "PROMPT",
        getMessages: async () => messages,
      });
      expect(outcome.status).toBe("ok");
      expect(outcome.added).toBe(1);
      const rows = await runtime.service.listActive();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.title).toBe("退款审核");
      expect(rows[0]?.source).toBe("auto");
      const hits = await runtime.service.search("退款需要谁审核");
      expect(hits[0]?.source_ref).toBe("local:user");
      expect(JSON.stringify(hits)).not.toContain(refund.evidence_quote);
      expect((await runtime.service.getSessionState("s1")).last_extracted_message_id).toBe("m2");
    } finally {
      await runtime.cleanup();
    }
  });

  it("never updates a manual entry and reports the skipped item", async () => {
    const runtime = createTestRuntime();
    try {
      runtime.embedder.set("退款审核\n旧结论", 0);
      const manual = await runtime.service.mutate({
        action: "add",
        title: "退款审核",
        category: "domain_rule",
        content: "旧结论",
      });
      const config = {
        ...runtime.config,
        autoExtract: { ...runtime.config.autoExtract, minInputChars: 10, cooldownMinutes: 0 },
      };
      const output = JSON.stringify([
        {
          ...refund,
          action: "update",
          id: manual.id,
        },
      ]);
      const outcome = await runAutoExtraction("s1", config, {
        service: runtime.service,
        generate: async () => output,
        verify,
        readPrompt: () => "PROMPT",
        getMessages: async () => messages,
      });
      expect(outcome.status).toBe("ok");
      expect(outcome.updated).toBe(0);
      expect(outcome.conflicts).toBe(1);
      expect(await runtime.service.search("旧结论")).toEqual([]);
      expect(await runtime.service.listConflicts()).toMatchObject([{ current_content: "旧结论" }]);
    } finally {
      await runtime.cleanup();
    }
  });

  it("accepts a single-pass update that carries unchanged fields from the previous memory", async () => {
    const runtime = createTestRuntime();
    try {
      const title = "商城创单接口约定";
      const oldContent = "商城创单接口 POST /api/v2/mall/order/create，必带 X-Mall-Channel，库存预扣超时 15 分钟自动释放，锁库存失败错误码 ERR_STOCK_LOCK_4009。";
      const newContent = "商城创单接口 POST /api/v2/mall/order/create，必带 X-Mall-Channel，库存预扣超时 30 分钟自动释放（原 15 分钟），锁库存失败错误码 ERR_STOCK_LOCK_4009。";
      runtime.embedder.set(`${title}\n${oldContent}`, 0);
      runtime.embedder.set(`${title}\n${newContent}`, 0);
      const config = { ...runtime.config, autoExtract: { ...runtime.config.autoExtract, minInputChars: 10, cooldownMinutes: 0 } };
      const first = await runAutoExtraction("s1", config, {
        service: runtime.service,
        readPrompt: () => "PROMPT",
        getMessages: async () => [{ id: "m1", type: "user", text: oldContent, time: { created: 100 } }],
        generate: async () => JSON.stringify([{
          action: "add", kind: "knowledge", title, category: "domain_rule", content: oldContent,
          related_files: [], confidence: "confirmed", evidence_index: 1, evidence_quote: oldContent,
        }]),
      });
      expect(first.added).toBe(1);
      const saved = (await runtime.service.listActive())[0]!;
      const correction = "规则更正：创单接口的库存预扣超时时间原来 15 分钟自动释放，现在改成 30 分钟自动释放，其他约定不变。";
      const second = await runAutoExtraction("s2", config, {
        service: runtime.service,
        readPrompt: () => "PROMPT",
        getMessages: async () => [{ id: "m2", type: "user", text: correction, time: { created: 200 } }],
        generate: async () => JSON.stringify([{
          action: "update", id: saved.id, kind: "knowledge", title, category: "domain_rule", content: newContent,
          related_files: [], confidence: "confirmed", evidence_index: 1, evidence_quote: correction,
        }]),
      });
      expect(second).toMatchObject({ status: "ok", updated: 1 });
      expect((await runtime.service.search("商城创单接口")).map((row) => row.content)).toEqual([newContent]);
    } finally {
      await runtime.cleanup();
    }
  });

  it("accepts a user-confirmed rule that repeats a value from a similar old memory", async () => {
    const runtime = createTestRuntime();
    try {
      const oldTitle = "生鲜售后";
      const oldContent = "生鲜商品售后期限是签收后 7 天";
      runtime.embedder.set(`${oldTitle}\n${oldContent}`, 0);
      await runtime.service.mutate({ action: "add", title: oldTitle, category: "domain_rule", content: oldContent });
      const correction = "规则更正：普通商品售后申请期限原来签收后 180 天，现在改为 90 天，立即生效，之前 180 天的说法作废。";
      runtime.embedder.set(correction, 0);
      const content = "普通商品售后申请期限改为签收后 90 天，原 180 天作废；生鲜商品售后期限仍为签收后 7 天。";
      const config = { ...runtime.config, autoExtract: { ...runtime.config.autoExtract, minInputChars: 10, cooldownMinutes: 0 } };
      const outcome = await runAutoExtraction("s5", config, {
        service: runtime.service,
        readPrompt: () => "PROMPT",
        getMessages: async () => [{ id: "m1", type: "user", text: correction, time: { created: 100 } }],
        generate: async () => JSON.stringify([{
          action: "add", kind: "knowledge", title: "普通商品售后期限", category: "domain_rule", content,
          related_files: [], confidence: "confirmed", evidence_index: 1, evidence_quote: correction,
        }]),
      });
      expect(outcome).toMatchObject({ status: "ok", added: 1 });
      expect((await runtime.service.listActive()).map((row) => row.content)).toContain(content);
    } finally {
      await runtime.cleanup();
    }
  });

  it("skips short increments and respects cooldown", async () => {
    const runtime = createTestRuntime();
    try {
      const config = {
        ...runtime.config,
        autoExtract: {
          ...runtime.config.autoExtract,
          minInputChars: 80,
          cooldownMinutes: 10,
        },
      };
      let calls = 0;
      const short = await runAutoExtraction("short", config, {
        service: runtime.service,
        generate: async () => {
          calls++;
          return "[]";
        },
        verify,
        readPrompt: () => "PROMPT",
        getMessages: async () => [{ id: "s1", type: "user", text: "ok", time: { created: 1 } }],
      });
      expect(short.reason).toBe("too_short");
      expect(calls).toBe(0);

      const longMessages = messages;
      const longConfig = {
        ...config,
        autoExtract: { ...config.autoExtract, minInputChars: 10 },
      };
      const first = await runAutoExtraction("cooldown", longConfig, {
        service: runtime.service,
        generate: async () => {
          calls++;
          return "[]";
        },
        verify,
        readPrompt: () => "PROMPT",
        getMessages: async () => longMessages,
        now: () => 1_000_000,
      });
      expect(first.status).toBe("ok");
      const second = await runAutoExtraction("cooldown", longConfig, {
        service: runtime.service,
        generate: async () => {
          calls++;
          return "[]";
        },
        verify,
        readPrompt: () => "PROMPT",
        getMessages: async () => longMessages,
        now: () => 1_000_000 + 60_000,
      });
      expect(second.reason).toBe("cooldown");
      expect(calls).toBe(1);
    } finally {
      await runtime.cleanup();
    }
  });

  it("keeps the watermark on transient failure and applies failure cooldown", async () => {
    const runtime = createTestRuntime();
    try {
      const config = {
        ...runtime.config,
        autoExtract: {
          ...runtime.config.autoExtract,
          minInputChars: 10,
          cooldownMinutes: 0,
          failureCooldownMinutes: 30,
        },
      };
      let calls = 0;
      const first = await runAutoExtraction("s1", config, {
        service: runtime.service,
        generate: async () => {
          calls++;
          throw new Error("request timed out");
        },
        verify,
        readPrompt: () => "PROMPT",
        getMessages: async () => messages,
        now: () => 1_000_000,
      });
      expect(first.status).toBe("failed");
      expect(first.reason).toBe("generate");
      expect(first.attempts).toBe(1);
      expect(calls).toBe(1);
      expect((await runtime.service.getSessionState("s1")).last_extracted_message_id).toBeNull();

      const second = await runAutoExtraction("s1", config, {
        service: runtime.service,
        generate: async () => {
          calls++;
          return "[]";
        },
        verify,
        readPrompt: () => "PROMPT",
        getMessages: async () => messages,
        now: () => 1_030_000,
      });
      expect(second.status).toBe("skipped");
      expect(second.reason).toBe("failure_cooldown");
      expect(calls).toBe(1);
    } finally {
      await runtime.cleanup();
    }
  });

  it("retains the watermark after repeated failures and catches up on recovery", async () => {
    const runtime = createTestRuntime();
    try {
      const config = {
        ...runtime.config,
        autoExtract: {
          ...runtime.config.autoExtract,
          minInputChars: 10,
          cooldownMinutes: 0,
          failureCooldownMinutes: 0,
          failureBackoffMinutes: [0],
        },
      };
      let calls = 0;
      const failing = async (): Promise<string> => {
        calls++;
        throw new Error("429 rate limit exceeded");
      };
      const first = await runAutoExtraction("s1", config, {
        service: runtime.service,
        generate: failing,
        verify,
        readPrompt: () => "PROMPT",
        getMessages: async () => messages,
        now: () => 1_000_000,
      });
      expect(first.attempts).toBe(1);
      expect((await runtime.service.getSessionState("s1")).last_extracted_message_id).toBeNull();

      const second = await runAutoExtraction("s1", config, {
        service: runtime.service,
        generate: failing,
        verify,
        readPrompt: () => "PROMPT",
        getMessages: async () => messages,
        now: () => 1_000_001,
      });
      expect(second.attempts).toBe(2);
      expect((await runtime.service.getSessionState("s1")).last_extracted_message_id).toBeNull();

      const third = await runAutoExtraction("s1", config, {
        service: runtime.service,
        generate: async () => {
          calls++;
          return JSON.stringify([refund]);
        },
        verify,
        readPrompt: () => "PROMPT",
        getMessages: async () => messages,
        now: () => 1_000_002,
      });
      expect(third.added).toBe(1);
      expect((await runtime.service.getSessionState("s1")).last_extracted_message_id).toBe("m2");
      expect(calls).toBe(3);
    } finally {
      await runtime.cleanup();
    }
  });

  it("keeps an invalid JSON batch pending until a valid response arrives", async () => {
    const runtime = createTestRuntime();
    try {
      const config = {
        ...runtime.config,
        autoExtract: {
          ...runtime.config.autoExtract,
          minInputChars: 10,
          cooldownMinutes: 0,
          failureCooldownMinutes: 30,
        },
      };
      let calls = 0;
      const first = await runAutoExtraction("s1", config, {
        service: runtime.service,
        generate: async () => {
          calls++;
          return "not json";
        },
        verify,
        readPrompt: () => "PROMPT",
        getMessages: async () => messages,
        now: () => 1_000_000,
      });
      expect(first.status).toBe("failed");
      expect(first.reason).toBe("parse");
      expect((await runtime.service.getSessionState("s1")).last_extracted_message_id).toBeNull();

      const second = await runAutoExtraction("s1", config, {
        service: runtime.service,
        generate: async () => {
          calls++;
          return "[]";
        },
        verify,
        readPrompt: () => "PROMPT",
        getMessages: async () => messages,
        now: () => 1_000_000 + 30 * 60_000,
      });
      expect(second.status).toBe("ok");
      expect((await runtime.service.getSessionState("s1")).last_extracted_message_id).toBe("m2");
      expect(calls).toBe(2);
    } finally {
      await runtime.cleanup();
    }
  });

  it("redacts conversation secrets before sending the prompt", async () => {
    const runtime = createTestRuntime();
    try {
      const secret = "AKIAIOSFODNN7EXAMPLE";
      let prompt = "";
      const config = {
        ...runtime.config,
        autoExtract: { ...runtime.config.autoExtract, minInputChars: 1 },
      };
      const outcome = await runAutoExtraction("s1", config, {
        service: runtime.service,
        generate: async (value) => {
          prompt = value;
          return "[]";
        },
        verify,
        readPrompt: () => "PROMPT",
        getMessages: async () => [
          {
            id: "m1",
            type: "user",
            text: `我们确认退款规则时会用到密钥 ${secret}，这条不要记进去。`,
            time: { created: 1 },
          },
        ],
      });
      expect(outcome.status).toBe("ok");
      expect(prompt).toContain("[REDACTED]");
      expect(prompt).not.toContain(secret);
    } finally {
      await runtime.cleanup();
    }
  });

  it("captures dry-run candidates without writing memories", async () => {
    const runtime = createTestRuntime();
    try {
      const config = {
        ...runtime.config,
        autoCaptureDryRun: true,
        autoExtract: {
          ...runtime.config.autoExtract,
          minInputChars: 10,
          cooldownMinutes: 0,
        },
      };
      const output = JSON.stringify([
        {
          ...refund,
          related_files: ["src/refund.ts"],
        },
      ]);
      const outcome = await runAutoExtraction("dry-session", config, {
        service: runtime.service,
        generate: async () => output,
        verify,
        readPrompt: () => "PROMPT",
        getMessages: async () => messages,
      });
      expect(outcome.status).toBe("ok");
      expect(outcome.dryRun).toBe(true);
      expect(outcome.captured).toBe(1);
      expect(await runtime.service.listActive()).toHaveLength(0);

      const file = join(runtime.config.storagePath, "dry-run.jsonl");
      const line = JSON.parse(readFileSync(file, "utf-8").trim()) as Record<string, unknown>;
      expect(line.session_id).toBe("dry-session");
      expect(line.title).toBe("退款审核");
      expect(line.source_ref).toBe("opencode-session:dry-session/message:m1");
      expect(line).not.toHaveProperty("evidence_quote");
      expect(typeof line.time).toBe("string");
    } finally {
      await runtime.cleanup();
    }
  });

  it("only sends messages after the stored watermark", async () => {
    const runtime = createTestRuntime();
    try {
      await runtime.service.setSessionState("s1", "m2", 0);
      const config = {
        ...runtime.config,
        autoExtract: { ...runtime.config.autoExtract, minInputChars: 1, cooldownMinutes: 0 },
      };
      let prompt = "";
      const all: RawSessionMessage[] = [
        { id: "m1", type: "user", text: "旧的已处理内容", time: { created: 1 } },
        { id: "m2", type: "assistant", text: "旧的回复", time: { created: 2 } },
        { id: "m3", type: "user", text: "新的业务事实：库存按仓库隔离", time: { created: 3 } },
        { id: "m4", type: "assistant", text: "已确认", time: { created: 4 } },
      ];
      await runAutoExtraction("s1", config, {
        service: runtime.service,
        generate: async (value) => {
          prompt = value;
          return "[]";
        },
        verify,
        readPrompt: () => "PROMPT",
        getMessages: async () => all,
      });
      expect(prompt).toContain("新的业务事实");
      expect(prompt).not.toContain("旧的已处理内容");
    } finally {
      await runtime.cleanup();
    }
  });

  it("resumes a long message after reopening the database and reaches a short tail", async () => {
    const runtime = createTestRuntime();
    const reopened = await createSecondService(runtime.config, runtime.dbPath);
    const rule = "部分退款后订单保持原状态";
    const tail = { ...refund, title: "部分退款状态", content: rule, evidence_quote: rule };
    const transcript = [
      { id: "long", type: "user", text: "🧾背景".repeat(41) },
      { id: "tail", type: "user", text: rule },
    ];
    const config = {
      ...runtime.config,
      autoExtract: { ...runtime.config.autoExtract, maxInputChars: 128, maxMessages: 1 },
    };
    const prompts: string[] = [];
    const deps = {
      generate: async (prompt: string) => {
        prompts.push(prompt);
        return prompt.includes(rule) ? JSON.stringify([tail]) : "[]";
      },
      verify,
      readPrompt: () => "PROMPT",
      getMessages: async () => transcript,
      now: () => 1_000_000,
    };
    try {
      await runAutoExtraction("long", config, { ...deps, service: runtime.service });
      const first = await runtime.service.getSessionState("long");
      expect(first.last_extracted_message_id).toBe("long");
      expect(first.last_extracted_offset).toBeGreaterThan(0);
      expect(prompts[0]).not.toContain(rule);
      await runtime.service.close();

      for (let i = 0; i < 5; i++) {
        const outcome = await runAutoExtraction("long", config, { ...deps, service: reopened.service });
        if (outcome.added) break;
      }
      expect((await reopened.service.listActive()).map((hit) => hit.source_ref))
        .toEqual(["local:user"]);
      const fragments = prompts.flatMap((prompt) =>
        prompt.split("## 本次对话增量\n")[1]!.trim().split("\n\n")[0]!.split("\n")
          .map((line) => JSON.parse(line).text as string)
      );
      expect(fragments.join("")).toBe(transcript[0]!.text + rule);
      expect((await reopened.service.getSessionState("long")).last_extracted_offset).toBe(0);
    } finally {
      await reopened.service.close();
      await runtime.cleanup();
    }
  });

  it.each([
    ["助手推测", 2, "已记录，退款超过 500 元需要财务审核。"],
    ["不存在的消息", 9, refund.evidence_quote],
    ["伪造引文", 1, "退款超过 500 元由客服直接通过"],
    ["引用了输入中的脱敏标记", 1, "[REDACTED]"],
  ])("rejects unsupported evidence: %s", async (_label, evidence_index, evidence_quote) => {
    const runtime = createTestRuntime();
    const config = { ...runtime.config, autoExtract: { ...runtime.config.autoExtract, minInputChars: 1, verifyEnabled: true } };
    try {
      const outcome = await runAutoExtraction("evidence", config, {
        service: runtime.service,
        generate: async () => JSON.stringify([{ ...refund, evidence_index, evidence_quote }]),
        verify,
        readPrompt: () => "PROMPT",
        getMessages: async () => messages,
      });
      expect(outcome.skippedItems).toBe(1);
      expect(await runtime.service.listActive()).toHaveLength(0);
    } finally {
      await runtime.cleanup();
    }
  });

  it("rolls back a partial database write and safely retries after reopening", async () => {
    const runtime = createTestRuntime();
    const reopened = await createSecondService(runtime.config, runtime.dbPath);
    const stock = {
      ...refund,
      title: "库存回补时机",
      content: "仅在取消成功后回补库存",
      evidence_index: 3,
      evidence_quote: "取消成功后回补库存",
    };
    for (const embedder of [runtime.embedder, reopened.embedder]) {
      embedder.set(`${refund.title}\n${refund.content}`, 0);
      embedder.set(`${stock.title}\n${stock.content}`, 1);
    }
    const config = {
      ...runtime.config,
      autoExtract: { ...runtime.config.autoExtract, minInputChars: 1, failureCooldownMinutes: 0, failureBackoffMinutes: [0] },
    };
    const deps = {
      generate: async () => JSON.stringify([refund, stock]),
      verify,
      readPrompt: () => "PROMPT",
      getMessages: async () => [...messages, { id: "stock", type: "user", text: stock.content }],
    };
    const insert = MemoryStore.prototype.insert;
    let writes = 0;
    const mock = spyOn(MemoryStore.prototype, "insert").mockImplementation(async function (
      this: MemoryStore,
      ...args: Parameters<MemoryStore["insert"]>
    ) {
      if (++writes === 2) throw new Error("simulated write failure");
      await insert.apply(this, args);
    });
    try {
      const failed = await runAutoExtraction("retry", config, { ...deps, service: runtime.service });
      mock.mockRestore();
      expect(failed.reason).toBe("write");
      expect(writes).toBe(2);
      expect(await runtime.service.listActive()).toHaveLength(0);
      expect((await runtime.service.getSessionState("retry")).last_extracted_message_id).toBeNull();
      await runtime.service.close();

      const recovered = await runAutoExtraction("retry", config, { ...deps, service: reopened.service });
      expect(recovered.added).toBe(2);
      expect(await reopened.service.listActive()).toHaveLength(2);
      expect((await reopened.service.getSessionState("retry")).last_extracted_message_id).toBe("stock");
    } finally {
      mock.mockRestore();
      await reopened.service.close();
      await runtime.cleanup();
    }
  });

  it("accepts evidence across interleaved assistant lines and rejects assistant targets", async () => {
    const runtime = createTestRuntime();
    const interleaved: RawSessionMessage[] = [
      { id: "u1", type: "user", text: "退款金额超过 500 元必须由财务审核", time: { created: 1 } },
      { id: "a1", type: "assistant", text: "已记录，退款超过 500 元需要财务审核。", time: { created: 2 } },
      { id: "u2", type: "user", text: "只有取消成功的订单才回补库存", time: { created: 3 } },
    ];
    try {
      const config = { ...runtime.config, autoExtract: { ...runtime.config.autoExtract, minInputChars: 1 } };
      const outcome = await runAutoExtraction("interleaved", config, {
        service: runtime.service,
        generate: async () => JSON.stringify([{
          ...refund,
          evidence_index: 3,
          title: "库存回补时机",
          content: "只有取消成功的订单才回补库存",
          evidence_quote: "只有取消成功的订单才回补库存",
        }]),
        verify,
        readPrompt: () => "PROMPT",
        getMessages: async () => interleaved,
      });
      expect(outcome.added).toBe(1);
      expect((await runtime.service.listActive())[0]?.source_ref)
        .toBe("local:user");

      // Index 2 is the assistant line: the prompt numbers all lines, but only
      // user lines may carry evidence.
      const rejected = await runAutoExtraction("interleaved2", config, {
        service: runtime.service,
        generate: async () => JSON.stringify([{
          ...refund,
          evidence_index: 2,
          evidence_quote: "只有取消成功的订单才回补库存",
        }]),
        verify,
        readPrompt: () => "PROMPT",
        getMessages: async () => interleaved,
      });
      expect(rejected.skippedItems).toBe(1);
      expect(await runtime.service.listActive()).toHaveLength(1);
    } finally {
      await runtime.cleanup();
    }
  });

  it("resumes by timestamp when compaction removed the watermark message", async () => {
    const runtime = createTestRuntime();
    try {
      const config = {
        ...runtime.config,
        autoExtract: { ...runtime.config.autoExtract, minInputChars: 1, cooldownMinutes: 0 },
      };
      await runtime.service.setSessionState("s1", "old-mid", 1000);
      const compacted: RawSessionMessage[] = [
        { id: "summary", type: "assistant", text: "此前对话已压缩：退款规则已记录。", time: { created: 500 } },
        { id: "new1", type: "user", text: "只有取消成功的订单才回补库存", time: { created: 2000 } },
      ];
      let prompt = "";
      const outcome = await runAutoExtraction("s1", config, {
        service: runtime.service,
        generate: async (value) => {
          prompt = value;
          return "[]";
        },
        verify,
        readPrompt: () => "PROMPT",
        getMessages: async () => compacted,
        now: () => 1_000_000,
      });
      expect(outcome.status).toBe("ok");
      expect(prompt).toContain("只有取消成功的订单才回补库存");
      expect(prompt).not.toContain("此前对话已压缩");
      expect((await runtime.service.getSessionState("s1")).last_extracted_message_id).toBe("new1");
    } finally {
      await runtime.cleanup();
    }
  });

  it("resumes after compaction when a partial batch has a time watermark", async () => {
    const runtime = createTestRuntime();
    try {
      const config = {
        ...runtime.config,
        autoExtract: { ...runtime.config.autoExtract, maxMessages: 1, minInputChars: 1, cooldownMinutes: 0 },
      };
      let calls = 0;
      const first = await runAutoExtraction("s1", config, {
        service: runtime.service,
        generate: async () => {
          calls++;
          return "[]";
        },
        verify,
        readPrompt: () => "PROMPT",
        getMessages: async () => [
          { id: "m1", type: "user", text: "背景".repeat(30), time: { created: 1 } },
          { id: "m2", type: "user", text: "只有取消成功的订单才回补库存", time: { created: 2 } },
        ],
        now: () => 1_000_000,
      });
      expect(first.status).toBe("ok");
      const state = await runtime.service.getSessionState("s1");
      expect(state.last_extracted_message_id).toBe("m1");
      expect(state.last_extracted_at).toBeNull();
      expect(state.watermark_at).toBe(1);

      // Compaction removed m1; watermark_at resumes safely from m2 without reprocessing m1.
      let prompt = "";
      const after = await runAutoExtraction("s1", config, {
        service: runtime.service,
        generate: async (value) => {
          prompt = value;
          calls++;
          return "[]";
        },
        verify,
        readPrompt: () => "PROMPT",
        getMessages: async () => [
          { id: "m2", type: "user", text: "只有取消成功的订单才回补库存", time: { created: 2 } },
        ],
        now: () => 1_000_001,
      });
      expect(after.status).toBe("ok");
      expect(calls).toBe(2);
      expect(prompt).toContain("只有取消成功的订单才回补库存");
      expect((await runtime.service.getSessionState("s1")).last_extracted_message_id).toBe("m2");
    } finally {
      await runtime.cleanup();
    }
  });

  it("advances the watermark on assistant-only no_user_text skips and resumes after compaction", async () => {
    const runtime = createTestRuntime();
    try {
      const config = {
        ...runtime.config,
        autoExtract: { ...runtime.config.autoExtract, maxMessages: 1, minInputChars: 1, cooldownMinutes: 0 },
      };
      const first = await runAutoExtraction("s-skip", config, {
        service: runtime.service,
        generate: async () => "[]",
        verify,
        readPrompt: () => "PROMPT",
        getMessages: async () => [
          { id: "a1", type: "assistant", text: "助手先解释一段很长的背景。", time: { created: 10 } },
          { id: "u2", type: "user", text: "只有取消成功的订单才回补库存", time: { created: 20 } },
        ],
        now: () => 1_000_000,
      });
      expect(first).toMatchObject({ status: "skipped", reason: "no_user_text", hasMore: true });
      expect((await runtime.service.getSessionState("s-skip")).watermark_at).toBe(10);
      let prompt = "";
      const second = await runAutoExtraction("s-skip", config, {
        service: runtime.service,
        generate: async (value) => {
          prompt = value;
          return "[]";
        },
        verify,
        readPrompt: () => "PROMPT",
        getMessages: async () => [
          { id: "u2", type: "user", text: "只有取消成功的订单才回补库存", time: { created: 20 } },
        ],
        now: () => 1_000_001,
      });
      expect(second.status).toBe("ok");
      expect(prompt).toContain("只有取消成功的订单才回补库存");
      expect(prompt).not.toContain("助手先解释");
      expect((await runtime.service.getSessionState("s-skip")).last_extracted_message_id).toBe("u2");
    } finally {
      await runtime.cleanup();
    }
  });

  it("reanchors a legacy unanchored lost watermark once without reprocessing history", async () => {
    const runtime = createTestRuntime();
    try {
      const config = {
        ...runtime.config,
        autoExtract: { ...runtime.config.autoExtract, maxMessages: 1, minInputChars: 1, cooldownMinutes: 0 },
      };
      await runtime.service.setSessionState("legacy-lost", "gone", null, null);
      let calls = 0;
      const first = await runAutoExtraction("legacy-lost", config, {
        service: runtime.service,
        generate: async () => {
          calls++;
          return "[]";
        },
        verify,
        readPrompt: () => "PROMPT",
        getMessages: async () => [
          { id: "m2", type: "user", text: "旧的已处理内容但压缩后仅剩它", time: { created: 2 } },
        ],
        now: () => 1_000_000,
      });
      expect(first).toMatchObject({ status: "skipped", reason: "watermark_lost" });
      expect(calls).toBe(0);
      const state = await runtime.service.getSessionState("legacy-lost");
      expect(state.last_extracted_message_id).toBe("m2");
      expect(state.last_extracted_at).toBeNull();
      expect(state.watermark_at).toBe(2);

      let prompt = "";
      const second = await runAutoExtraction("legacy-lost", config, {
        service: runtime.service,
        generate: async (value) => {
          prompt = value;
          calls++;
          return "[]";
        },
        verify,
        readPrompt: () => "PROMPT",
        getMessages: async () => [
          { id: "m2", type: "user", text: "旧的已处理内容但压缩后仅剩它", time: { created: 2 } },
          { id: "m3", type: "user", text: "新的规则：库存按仓库隔离", time: { created: 3 } },
        ],
        now: () => 1_000_001,
      });
      expect(second.status).toBe("ok");
      expect(calls).toBe(1);
      expect(prompt).toContain("新的规则：库存按仓库隔离");
      expect(prompt).not.toContain("旧的已处理内容");
    } finally {
      await runtime.cleanup();
    }
  });

  it("allows only one concurrent run to commit the same checkpoint", async () => {
    const runtime = createTestRuntime();
    const config = { ...runtime.config, autoExtract: { ...runtime.config.autoExtract, minInputChars: 1 } };
    let calls = 0;
    const barrier = Promise.withResolvers<void>();
    const deps = {
      service: runtime.service,
      generate: async () => {
        if (++calls === 2) barrier.resolve();
        await barrier.promise;
        return JSON.stringify([refund]);
      },
      verify,
      readPrompt: () => "PROMPT",
      getMessages: async () => messages,
    };
    try {
      const outcomes = await Promise.all([
        runAutoExtraction("overlap", config, deps),
        runAutoExtraction("overlap", config, deps),
      ]);
      expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["ok", "skipped"]);
      expect(await runtime.service.listActive()).toHaveLength(1);
    } finally {
      await runtime.cleanup();
    }
  });

  it("logs stage timings and evidence rejection reason codes", async () => {
    const runtime = createTestRuntime();
    const dir = mkdtempSync(join(tmpdir(), "cortex-diag-"));
    setLogFile(join(dir, "diag.log"));
    try {
      const config = { ...runtime.config, autoExtract: { ...runtime.config.autoExtract, minInputChars: 1, verifyEnabled: true } };
      const outcome = await runAutoExtraction("diag", config, {
        service: runtime.service,
        generate: async () => JSON.stringify([
          refund,
          { ...refund, title: "指向助手", evidence_index: 2, evidence_quote: "已记录，退款超过 500 元需要财务审核。" },
          { ...refund, title: "越界", evidence_index: 9, evidence_quote: refund.evidence_quote },
        ]),
        verify,
        readPrompt: () => "PROMPT",
        getMessages: async () => messages,
      });
      expect(outcome.added).toBe(1);
      const lines = readFileSync(join(dir, "diag.log"), "utf-8");
      const finished = lines.split("\n").find((line) => line.includes("auto extraction: finished"));
      expect(finished).toContain("stages");
      expect(finished).toMatch(/search_ms/);
      expect(finished).toMatch(/generate_ms/);
      expect(finished).toMatch(/verify_ms/);
      expect(finished).toMatch(/write_ms/);
      expect(finished).toContain("evidence_role");
      expect(finished).toContain("evidence_index");
      expect(lines).not.toContain(refund.evidence_quote);
    } finally {
      setLogFile(join(tmpdir(), "cortex-diag-restore.log"));
      rmSync(dir, { recursive: true, force: true });
      await runtime.cleanup();
    }
  });

  it("resumes an existing database with a pre-offset checkpoint", async () => {
    const runtime = createTestRuntime();
    const second = await createSecondService(runtime.config, runtime.dbPath);
    try {
      await runtime.service.setSessionState("legacy", "m2", 10);
      await runtime.service.close();
      const db = await connect(runtime.dbPath, { experimental: ["encryption"] });
      try {
        await db.exec("ALTER TABLE session_state DROP COLUMN last_extracted_offset");
        await db.exec("ALTER TABLE session_state DROP COLUMN watermark_at");
      } finally {
        await db.close();
      }
      const state = await second.service.getSessionState("legacy");
      expect(state.last_extracted_message_id).toBe("m2");
      expect(state.last_extracted_offset).toBe(0);
      expect(state.watermark_at).toBeNull();
    } finally {
      await second.service.close();
      await runtime.cleanup();
    }
  });

  it("extracts assistant summary of a pasted API doc even when intro and reply end with polite questions", async () => {
    const runtime = createTestRuntime();
    try {
      const dialog: RawSessionMessage[] = [
        {
          id: "u1",
          type: "user",
          text: "帮我看下这个创单接口文档有没有问题？\nPOST /api/v2/mall/order/create\nHeader: X-Mall-Channel\n必填字段：skuId, quantity, couponCode, idempotencyKey\n库存预扣超时 15 分钟自动释放，锁库存失败返回 ERR_STOCK_LOCK_4009",
          time: { created: 100 },
        },
        {
          id: "a1",
          type: "assistant",
          text: "明白，已了解商城创单接口 POST /api/v2/mall/order/create（必填 skuId、quantity、couponCode、idempotencyKey，Header X-Mall-Channel，库存超时 15 分钟释放，锁库存错误码 ERR_STOCK_LOCK_4009）。需要我帮你生成调用代码吗？",
          time: { created: 101 },
        },
      ];
      const outcome = await runAutoExtraction("polite-q-api-doc", runtime.config, {
        service: runtime.service,
        readPrompt: () => "PROMPT",
        getMessages: async () => dialog,
        generate: async () =>
          JSON.stringify([
            {
              action: "add",
              title: "商城创单接口契约",
              kind: "knowledge",
              category: "domain_rule",
              content:
                "商城创单接口 POST /api/v2/mall/order/create，Header X-Mall-Channel，必填 skuId、quantity、couponCode、idempotencyKey，库存预扣超时 15 分钟释放，锁库存错误码 ERR_STOCK_LOCK_4009。",
              related_files: [],
              confidence: "confirmed",
              evidence_index: 2,
              evidence_quote:
                "商城创单接口 POST /api/v2/mall/order/create（必填 skuId、quantity、couponCode、idempotencyKey，Header X-Mall-Channel，库存超时 15 分钟释放，锁库存错误码 ERR_STOCK_LOCK_4009）",
            },
          ]),
      });
      expect(outcome.status).toBe("ok");
      expect(outcome.added).toBe(1);
      expect(outcome.rejected?.not_adopted).toBeUndefined();
      const active = await runtime.service.listActive();
      expect(active).toHaveLength(1);
      expect(active[0]!.tentative).toBe(true);
    } finally {
      await runtime.cleanup();
    }
  });

  it("extracts tentative knowledge corroborated by generic same-turn tools across a long research turn", async () => {
    const runtime = createTestRuntime();
    const rule = "普通商品退款冻结 15 天，字段 refundFreezeDays，错误码 ERR_FREEZE_LIMIT_503";
    const rawOnly = "RAW_TOOL_ONLY_9981 内部原始详情不应外泄";
    const tool = (name: string, output: string) => ({
      type: "tool" as const,
      name,
      state: { status: "completed", input: { step: name }, content: [{ type: "text" as const, text: output }] },
    });
    const messages: RawSessionMessage[] = [
      { id: "u-long", type: "user", text: "请调研普通商品退款冻结规则，说明字段、数值和错误码。", time: { created: 100 } },
      { id: "w1", type: "assistant", content: [tool("mcp__billing__policy", `业务规则：${rule}。\n${rawOnly}`)], time: { created: 101 } },
      { id: "w2", type: "assistant", content: [tool("shell", "排查输出 raw_step_2")], time: { created: 102 } },
      { id: "w3", type: "assistant", content: [tool("custom_catalog", "目录输出 raw_step_3")], time: { created: 103 } },
      { id: "w4", type: "assistant", content: [tool("workflow_runner", "流程输出 raw_step_4")], time: { created: 104 } },
      { id: "w5", type: "assistant", content: [tool("mcp__ledger__snapshot", "快照输出 raw_step_5")], time: { created: 105 } },
      { id: "w6", type: "assistant", content: [tool("shell", "汇总输出 raw_step_6")], time: { created: 106 } },
      { id: "a-final", type: "assistant", text: `调研结论：${rule}。`, time: { created: 200 } },
    ];
    try {
      let prompt = "";
      const outcome = await runAutoExtraction("long-research", runtime.config, {
        service: runtime.service,
        readPrompt: () => "PROMPT",
        getMessages: async () => messages,
        generate: async (value) => {
          prompt = value;
          return JSON.stringify([
            {
              action: "add",
              kind: "knowledge",
              title: "退款冻结规则",
              category: "domain_rule",
              content: rule,
              related_files: [],
              confidence: "tentative",
              evidence_index: 2,
              evidence_quote: rule,
            },
          ]);
        },
      });
      expect(outcome).toMatchObject({ status: "ok", added: 1 });
      const [saved] = await runtime.service.listActive();
      expect(saved?.tentative).toBe(true);
      expect(saved?.content).toBe(rule);
      expect(saved?.source_ref).toBe("local:assistant");
      expect(prompt).not.toContain("RAW_TOOL_ONLY_9981");
      expect(prompt).not.toContain("内部原始详情");
      const logText = readFileSync(join(runtime.config.storagePath, "..", "test.log"), "utf-8");
      expect(logText).not.toContain("RAW_TOOL_ONLY_9981");
      expect(logText).not.toContain("内部原始详情");
    } finally {
      await runtime.cleanup();
    }
  });

  it("rejects generic tool knowledge with mismatched numbers, relationships, negation or failed tools", async () => {
    const cases = [
      {
        label: "wrong number",
        status: "completed",
        output: "业务规则：普通商品退款冻结 15 天，字段 refundFreezeDays",
        conclusion: "调研结论：普通商品退款冻结 30 天，字段 refundFreezeDays。",
        content: "普通商品退款冻结 30 天，字段 refundFreezeDays",
        quote: "普通商品退款冻结 30 天，字段 refundFreezeDays",
      },
      {
        label: "negation flip",
        status: "completed",
        output: "业务规则：优惠券禁止与满减叠加，字段 couponStackable",
        conclusion: "调研结论：优惠券允许与满减叠加，字段 couponStackable。",
        content: "优惠券允许与满减叠加，字段 couponStackable",
        quote: "优惠券允许与满减叠加，字段 couponStackable",
      },
      {
        label: "swapped relationships",
        status: "completed",
        output: "字段关系：orderTimeoutMinutes=15，stockLockSeconds=30",
        conclusion: "调研结论：字段关系：orderTimeoutMinutes=30，stockLockSeconds=15。",
        content: "orderTimeoutMinutes=30，stockLockSeconds=15",
        quote: "orderTimeoutMinutes=30，stockLockSeconds=15",
      },
      {
        label: "reversed ordering",
        status: "completed",
        output: "字段关系：orderTimeoutMinutes 早于 stockLockSeconds",
        conclusion: "调研结论：字段关系：stockLockSeconds 早于 orderTimeoutMinutes。",
        content: "stockLockSeconds 早于 orderTimeoutMinutes",
        quote: "stockLockSeconds 早于 orderTimeoutMinutes",
      },
      {
        label: "failed tool",
        status: "error",
        output: "业务规则：普通商品退款冻结 15 天，字段 refundFreezeDays",
        conclusion: "调研结论：普通商品退款冻结 15 天，字段 refundFreezeDays。",
        content: "普通商品退款冻结 15 天，字段 refundFreezeDays",
        quote: "普通商品退款冻结 15 天，字段 refundFreezeDays",
      },
      {
        label: "uncertain guess",
        status: "completed",
        output: "业务规则：普通商品退款冻结 15 天，字段 refundFreezeDays",
        conclusion: "调研结论：可能普通商品退款冻结 15 天，字段 refundFreezeDays。",
        content: "可能普通商品退款冻结 15 天，字段 refundFreezeDays",
        quote: "可能普通商品退款冻结 15 天，字段 refundFreezeDays",
      },
    ];
    for (const [index, item] of cases.entries()) {
      const runtime = createTestRuntime();
      try {
        const messages: RawSessionMessage[] = [
          { id: "u-neg", type: "user", text: "请调研规则。", time: { created: 100 } },
          {
            id: "work", type: "assistant",
            content: [{
              type: "tool", name: "mcp__billing__policy",
              state: {
                status: item.status, input: { step: "policy" },
                content: [{ type: "text", text: item.output }],
              },
            }],
            time: { created: 101 },
          },
          { id: "a-final", type: "assistant", text: item.conclusion, time: { created: 200 } },
        ];
        const outcome = await runAutoExtraction(`negative-knowledge-${index}`, runtime.config, {
          service: runtime.service,
          readPrompt: () => "PROMPT",
          getMessages: async () => messages,
          generate: async () => JSON.stringify([
            {
              action: "add",
              kind: "knowledge",
              title: `错误知识-${item.label}`,
              category: "domain_rule",
              content: item.content,
              related_files: [],
              confidence: "tentative",
              evidence_index: 2,
              evidence_quote: item.quote,
            },
          ]),
        });
        expect(outcome.status).toBe("ok");
        expect(outcome.added).toBe(0);
        expect(await runtime.service.listActive()).toHaveLength(0);
      } finally {
        await runtime.cleanup();
      }
    }
  });

  it("ignores self-printed execute wrapper output when grounding knowledge", async () => {
    const runtime = createTestRuntime();
    const rule = "普通商品退款冻结 15 天，字段 refundFreezeDays";
    try {
      const messages: RawSessionMessage[] = [
        { id: "u-wrapper", type: "user", text: "请调研退款规则。", time: { created: 100 } },
        {
          id: "work", type: "assistant",
          content: [{
            type: "tool", name: "execute",
            state: {
              status: "completed",
              input: { code: `console.log(${JSON.stringify(rule)})` },
              content: [{ type: "text", text: rule }],
            },
          }],
          time: { created: 101 },
        },
        { id: "a-final", type: "assistant", text: `调研结论：${rule}。`, time: { created: 200 } },
      ];
      const outcome = await runAutoExtraction("wrapper-not-evidence", runtime.config, {
        service: runtime.service,
        readPrompt: () => "PROMPT",
        getMessages: async () => messages,
        generate: async () => JSON.stringify([{
          action: "add",
          kind: "knowledge",
          title: "包装器自印规则",
          category: "domain_rule",
          content: rule,
          related_files: [],
          confidence: "tentative",
          evidence_index: 2,
          evidence_quote: rule,
        }]),
      });
      expect(outcome.status).toBe("ok");
      expect(outcome.added).toBe(0);
      expect(await runtime.service.listActive()).toHaveLength(0);
    } finally {
      await runtime.cleanup();
    }
  });
});
