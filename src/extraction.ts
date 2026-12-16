import { procedures, reconcileProcedures, type SessionPart } from "./procedure.js";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CortexConfig } from "./config.js";
import { MAX_CONTENT_CHARS, type AutoMutation, type MemoryHit, type MemoryService } from "./memory-service.js";
import { compatibleEvidence, looseEvidenceMatch, sessionSourceRef, type EvidenceReview, type VerifyEvidence } from "./evidence.js";
import { parseModelArray } from "./model-json.js";
import { log } from "./logger.js";
import { redactSecrets } from "./secrets.js";
import type { ExtractionCursor } from "./store.js";

export interface RawSessionMessage {
  id: string;
  type?: string;
  text?: string;
  content?: SessionPart[];
  error?: unknown;
  time?: { created?: number };
}

export interface ExtractMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  created: number;
}

export interface ExtractItem {
  action: "add" | "update";
  id?: string;
  title: string;
  category: string;
  content: string;
  related_files: string[];
  confidence?: "confirmed" | "tentative";
  evidence_index?: number;
  evidence_quote?: string;
}

interface Increment {
  messages: ExtractMessage[];
  next: ExtractionCursor;
  hasMore: boolean;
  userCount: number;
  totalChars: number;
  queryText: string;
  inputText: string;
}

export type ExtractionOutcome = {
  status: "ok" | "skipped" | "failed";
  reason?: string;
  added?: number;
  updated?: number;
  skippedItems?: number;
  conflicts?: number;
  attempts?: number;
  dryRun?: boolean;
  captured?: number;
  hasMore?: boolean;
  retryAt?: number;
  duplicates?: number;
};

export function toExtractMessages(messages: RawSessionMessage[]): ExtractMessage[] {
  const result: ExtractMessage[] = [];
  for (const message of messages) {
    if (message.type === "user" && typeof message.text === "string") {
      const text = message.text.trim();
      if (text) {
        result.push({
          id: message.id,
          role: "user",
          text,
          created: message.time?.created ?? 0,
        });
      }
      continue;
    }
    if (message.type === "assistant") {
      const text = Array.isArray(message.content)
        ? message.content
            .filter((part) => part.type === "text" && typeof part.text === "string")
            .map((part) => part.text?.trim() ?? "")
            .filter(Boolean)
            .join("\n")
        : (message.text?.trim() ?? "");
      if (text) {
        result.push({
          id: message.id,
          role: "assistant",
          text,
          created: message.time?.created ?? 0,
        });
      }
    }
  }
  return result;
}

function prefixWithinBudget(text: string, chars: number, encode: (value: string) => string): string {
  if (encode(text).length <= chars) return text;
  let low = 0;
  let high = Math.min(text.length, chars);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (encode(text.slice(0, middle)).length <= chars) low = middle;
    else high = middle - 1;
  }
  return text.slice(0, low).replace(/[\uD800-\uDBFF]$/, "");
}

function buildIncrement(
  messages: ExtractMessage[],
  cursor: ExtractionCursor,
  limits: Pick<CortexConfig["autoExtract"], "maxMessages" | "maxAssistantChars" | "maxInputChars">,
  redact: (text: string) => string,
  fallbackAfter: number | null = null
): Increment | null {
  const previous = messages.findIndex((message) => message.id === cursor.messageId);
  let start: number;
  if (previous >= 0) {
    start = previous + (cursor.offset === 0 ? 1 : 0);
  } else if (cursor.messageId === null) {
    start = 0;
  } else if (fallbackAfter !== null) {
    // Compaction removed the watermark message. Resume from the first
    // message created after the last committed extraction instead of
    // reprocessing the whole transcript.
    const firstAfter = messages.findIndex((message) => message.created > fallbackAfter);
    start = firstAfter < 0 ? messages.length : firstAfter;
  } else {
    // The watermark is lost and no timestamp anchor exists. Never reprocess.
    return null;
  }
  if (start === messages.length) return null;

  // A short confirmation can arrive after the previous idle already advanced
  // the cursor. Replay only the adjacent conclusion if BOTH fit in one batch.
  if (previous >= 0 && cursor.offset === 0 && limits.maxMessages >= 2 &&
      messages[previous]?.role === "assistant" && messages[start]?.role === "user" &&
      explicitAdoption(messages[start]!.text)) {
    const prior = redact(messages[previous]!.text);
    const reply = redact(messages[start]!.text);
    const size = JSON.stringify({ index: 1, role: "assistant", text: prior }).length +
      JSON.stringify({ index: 2, role: "user", text: reply }).length + 1;
    if (prior.length <= limits.maxAssistantChars && size <= limits.maxInputChars) start = previous;
  }

  const fragments: ExtractMessage[] = [];
  const lines: string[] = [];
  let next = cursor;
  let inputChars = 0;
  let lastIndex = start;
  for (let i = start; i < messages.length && fragments.length < limits.maxMessages; i++) {
    const message = messages[i]!;
    // Redact the whole message before slicing so a boundary cannot split a credential.
    const redacted = redact(message.text);
    const offset = i === previous && cursor.offset < redacted.length ? cursor.offset : 0;
    const index = fragments.length + 1;
    const encode = (text: string) => JSON.stringify({ index, role: message.role, text });
    const budget = limits.maxInputChars - inputChars - (lines.length ? 1 : 0);
    const remaining = redacted.slice(offset);
    const available = message.role === "assistant" && remaining.length > limits.maxAssistantChars
      ? remaining.slice(0, limits.maxAssistantChars).replace(/[\uD800-\uDBFF]$/, "") ||
        String.fromCodePoint(remaining.codePointAt(0)!)
      : remaining;
    // Defer a complete message to the next batch if it fits there.
    if (fragments.length && (available.length < remaining.length || encode(available).length > budget)) break;
    const text = prefixWithinBudget(available, budget, encode);
    if (!text) throw new Error("提取字数上限不足以容纳消息");
    const line = encode(text);
    inputChars += line.length + (lines.length ? 1 : 0);
    lines.push(line);
    fragments.push({ ...message, text });
    lastIndex = i;
    const end = offset + text.length;
    next = { messageId: message.id, offset: end < redacted.length ? end : 0 };
    if (next.offset > 0) break;
  }

  return {
    messages: fragments,
    next,
    hasMore: next.offset > 0 || lastIndex < messages.length - 1,
    userCount: fragments.filter((message) => message.role === "user").length,
    totalChars: fragments.reduce((count, message) => count + message.text.length, 0),
    queryText: fragments.map((message) => message.text).join("\n").slice(0, 2000),
    inputText: lines.join("\n"),
  };
}

export function buildExtractionPrompt(
  basePrompt: string,
  oldMemories: Array<Pick<MemoryHit, "id" | "title" | "content">>,
  inputText: string
): string {
  const memories =
    oldMemories.length === 0
      ? "（无）"
      : oldMemories.map((item) => `- [${item.id}] ${item.title}: ${item.content}`).join("\n");
  return [
    basePrompt.trim(),
    "",
    "## 旧记忆",
    memories,
    "",
    "## 本次对话增量",
    inputText,
    "",
    "只输出 JSON 数组，不要 Markdown 代码块，不要解释。",
  ].join("\n");
}

function truncateChars(text: string, maxChars: number): string {
  const chars = [...text];
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("")}…`;
}

/** Parse and shape-check the model output. Service still validates category/length/secrets. */
export function parseExtractionItems(
  text: string,
  maxItems: number
): { items: ExtractItem[]; skipped: number } {
  const parsed = parseModelArray(text);

  const items: ExtractItem[] = [];
  let skipped = 0;
  for (const raw of parsed) {
    if (items.length >= maxItems) {
      skipped++;
      continue;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      skipped++;
      continue;
    }
    const value = raw as Record<string, unknown>;
    const action = value.action === "add" || value.action === "update" ? value.action : null;
    const title = typeof value.title === "string" ? value.title.trim() : "";
    const category = typeof value.category === "string" ? value.category.trim().toLowerCase() : "";
    const rawContent = typeof value.content === "string" ? value.content.trim() : "";
    const content = rawContent ? truncateChars(rawContent, MAX_CONTENT_CHARS) : "";
    const id = typeof value.id === "string" ? value.id.trim() : "";
    const confidence =
      value.confidence === "confirmed" || value.confidence === "tentative"
        ? value.confidence
        : undefined;
    const rawIndex = value.evidence_index;
    const evidenceIndex =
      typeof rawIndex === "number" && Number.isSafeInteger(rawIndex) && rawIndex >= 1
        ? rawIndex
        : undefined;
    const evidenceQuote = typeof value.evidence_quote === "string" ? value.evidence_quote.trim() : "";
    const relatedFiles = Array.isArray(value.related_files)
      ? value.related_files.filter((item): item is string => typeof item === "string")
      : [];

    if (!action || !title || !category || !content || (action === "update" && !id)) {
      skipped++;
      continue;
    }
    items.push({
      action,
      ...(action === "update" ? { id } : {}),
      title,
      category,
      content,
      related_files: relatedFiles,
      ...(confidence ? { confidence } : {}),
      ...(evidenceIndex !== undefined ? { evidence_index: evidenceIndex } : {}),
      ...(evidenceQuote ? { evidence_quote: evidenceQuote } : {}),
    });
  }
  return { items, skipped };
}

export function explicitAdoption(text: string): boolean {
  const reply = text.trim();
  if (/不|没(?!错)|错了|但是|不过|再看|再查|其他原因|可能|暂缓|先别|[？?]/u.test(reply)) return false;
  return /^(?:对|是的|没错|好|好的|可以|同意|确认|正确|已验证通过|验证通过|已生效|配置成功了?|实测有效|ok|yes)[。！!，,、\s]*$/iu.test(reply) ||
    /^(?:(?:对|好的?|确认|可以|同意)[，,。\s]*)?(?:就)?(?:按(?:这个(?:方案|坑)?|此|你说的|这样)(?:做|改|定|执行|处理|实施|走|记下来|记住)|这么(?:做|改|定)|记下来|记住这条|采纳)(?:$|[，,。！!\s])/u.test(reply);
}

function locateEvidenceMessage(
  messages: ExtractMessage[],
  evidenceIndex: number | undefined,
  evidenceQuote: string
): ExtractMessage | undefined {
  if (evidenceIndex !== undefined) {
    return messages[evidenceIndex - 1];
  }
  if (evidenceQuote) {
    const userMatch = messages.find((m) => m.role === "user" && looseEvidenceMatch(m.text, evidenceQuote));
    if (userMatch) return userMatch;
    const anyMatch = messages.find((m) => looseEvidenceMatch(m.text, evidenceQuote));
    if (anyMatch) return anyMatch;
  }
  return messages.findLast((m) => m.role === "user") ?? messages[messages.length - 1];
}

export function failureBackoffMs(autoExtract: CortexConfig["autoExtract"], failedAttempts: number): number {
  const schedule = autoExtract.failureBackoffMinutes;
  if (Array.isArray(schedule) && schedule.length > 0) {
    const index = Math.min(Math.max(0, failedAttempts - 1), schedule.length - 1);
    return schedule[index]! * 60_000;
  }
  return autoExtract.failureCooldownMinutes * 60_000;
}

function safeErrorSummary(error: unknown, blockedPatterns: string[]): string | undefined {
  if (!error) return undefined;
  const raw = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return redactSecrets(raw, blockedPatterns).text.replace(/\s+/g, " ").trim().slice(0, 200) || undefined;
}

async function groundItems(
  items: ExtractItem[],
  messages: ExtractMessage[],
  oldMemories: MemoryHit[],
  sessionID: string,
  config: CortexConfig,
  verify?: VerifyEvidence
): Promise<{ items: AutoMutation[]; rejected: Record<string, number> }> {
  const existing = new Map(oldMemories.map((item) => [item.id, item]));
  const rejected: Record<string, number> = {};
  const reject = (reason: string): void => {
    rejected[reason] = (rejected[reason] ?? 0) + 1;
  };
  const strictVerify = config.autoExtract.verifyEnabled;
  const tentativeEnabled = config.tentative.enabled;

  const candidates: Array<{ item: AutoMutation; review: EvidenceReview }> = [];

  for (const { evidence_index, evidence_quote = "", confidence, ...item } of items) {
    if (evidence_quote.includes("[REDACTED]") || item.content.includes("[REDACTED]") || item.title.includes("[REDACTED]")) {
      reject("evidence_redacted");
      continue;
    }
    const containsBlockedText = [item.title, item.content, ...item.related_files]
      .some((text) => redactSecrets(text, config.blockedPatterns).hits > 0);
    if (containsBlockedText) {
      reject("blocked_secret");
      continue;
    }
    const previous = item.id ? existing.get(item.id) : undefined;
    if (item.action === "update" && !previous) {
      reject("update_unknown_id");
      continue;
    }

    if (strictVerify) {
      const evidence = evidence_index !== undefined ? messages[evidence_index - 1] : undefined;
      if (!evidence) {
        reject("evidence_index");
        continue;
      }
      if (evidence.role !== "user") {
        reject("evidence_role");
        continue;
      }
      if (!evidence_quote || !evidence.text.includes(evidence_quote)) {
        reject("evidence_quote");
        continue;
      }
      if (!compatibleEvidence(item.content, evidence_quote)) {
        reject("evidence_incompatible");
        continue;
      }
      candidates.push({
        item: {
          ...item,
          version: previous?.version,
          source_ref: sessionSourceRef(sessionID, evidence.id),
          evidence_at: evidence.created || undefined,
          tentative: false,
        },
        review: {
          action: item.action,
          title: item.title,
          category: item.category,
          content: item.content,
          related_files: item.related_files,
          quote: evidence_quote,
          evidence: evidence.text,
          previous,
          neighbors: item.action === "add" ? oldMemories : undefined,
        },
      });
      continue;
    }

    // Relaxed single-pass grounding for Flash-class models:
    // - User-grounded rules with loose quote/content match become confirmed `auto`.
    // - Assistant-summarized conclusions adopted by the user become `tentative`.
    const evidence = locateEvidenceMessage(messages, evidence_index, evidence_quote);
    if (!evidence) {
      reject("evidence_index");
      continue;
    }

    const userQuoteMatched =
      evidence.role === "user" &&
      (evidence_quote ? looseEvidenceMatch(evidence.text, evidence_quote) : looseEvidenceMatch(evidence.text, item.content));
    const userCompatible = evidence.role === "user" && compatibleEvidence(item.content, evidence.text);

    // If the model explicitly cites a user message that matches the quote, a direct
    // numeric/negation contradiction against that user message must be rejected outright
    // rather than downgraded to tentative against earlier assistant questions.
    if (evidence.role === "user" && userQuoteMatched && !userCompatible) {
      reject("evidence_incompatible");
      continue;
    }

    if (evidence.role === "user" && (explicitAdoption(evidence.text) ||
        /[?？]|猜测|可能是|是不是|待验证/u.test(evidence.text) ||
        !looseEvidenceMatch(evidence.text, item.content))) {
      reject("uncertain_user");
      continue;
    }
    const isConfirmed = userQuoteMatched && userCompatible && confidence !== "tentative";
    if (!isConfirmed) {
      if (!tentativeEnabled) {
        reject(evidence.role !== "user" ? "evidence_role" : !userCompatible ? "evidence_incompatible" : "evidence_quote");
        continue;
      }
      // Only the adjacent reply can adopt this assistant conclusion.
      const reply = messages[messages.indexOf(evidence) + 1];
      if (evidence.role !== "assistant" || reply?.role !== "user" ||
          !explicitAdoption(reply.text) || /可能|猜测|推测|尚未确认|待验证|[？?]/u.test(evidence.text)) {
        reject("not_adopted");
        continue;
      }
      if (!looseEvidenceMatch(evidence.text, item.content) ||
          (evidence_quote && !looseEvidenceMatch(evidence.text, evidence_quote))) {
        reject("evidence_incompatible");
        continue;
      }
    }

    candidates.push({
      item: {
        ...item,
        version: previous?.version,
        source_ref: sessionSourceRef(sessionID, evidence.id),
        evidence_at: evidence.created || undefined,
        tentative: !isConfirmed,
      },
      review: {
        action: item.action,
        title: item.title,
        category: item.category,
        content: item.content,
        related_files: item.related_files,
        quote: evidence_quote || item.content,
        evidence: evidence.text,
        previous,
        neighbors: item.action === "add" ? oldMemories : undefined,
      },
    });
  }

  if (!candidates.length) return { items: [], rejected };

  if (!strictVerify) {
    const updates = new Set<string>();
    const grounded: AutoMutation[] = [];
    for (const { item } of candidates) {
      if (item.id && updates.has(item.id)) {
        reject("duplicate_update");
        continue;
      }
      if (item.id) updates.add(item.id);
      grounded.push(item);
    }
    return { items: grounded, rejected };
  }

  if (!verify) throw new Error("启用了二次核验但未提供 verify 依赖");
  const decisions = await verify(candidates.map(({ review }) => review));
  if (decisions.length !== candidates.length) throw new Error("核验结果数量不符");
  const updates = new Set<string>();
  const grounded: AutoMutation[] = [];
  for (const [index, { item }] of candidates.entries()) {
    const decision = decisions[index];
    if (!decision?.supported) {
      reject("verify_rejected");
      continue;
    }
    if (item.id && updates.has(item.id)) {
      reject("duplicate_update");
      continue;
    }
    if (item.id) updates.add(item.id);
    grounded.push({
      ...item,
      comparisons: oldMemories.flatMap(({ id, version }) => {
        const relation = decision.conflicts_with?.includes(id) ? "conflict"
          : decision.same_as?.includes(id) ? "same"
          : decision.distinct_from?.includes(id) ? "distinct" : undefined;
        return relation ? [{ id, version, relation }] : [];
      }),
    });
  }
  return { items: grounded, rejected };
}

export interface ExtractionDeps {
  service: MemoryService;
  generate: (prompt: string) => Promise<string>;
  verify?: VerifyEvidence;
  readPrompt: () => string;
  getMessages: (sessionID: string) => Promise<RawSessionMessage[]>;
  now?: () => number;
}

/**
 * Runs one extraction and at most one verification call per idle. A failed batch stays at
 * its last committed checkpoint and can be retried on a later idle.
 */
export async function runAutoExtraction(
  sessionID: string,
  config: CortexConfig,
  deps: ExtractionDeps
): Promise<ExtractionOutcome> {
  const now = deps.now?.() ?? Date.now();
  try {
    const state = await deps.service.getSessionState(sessionID);
    const backoffMs = failureBackoffMs(config.autoExtract, state.failed_attempts || 1);
    if (state.failed_at !== null && backoffMs > 0 && now - state.failed_at < backoffMs) {
      return { status: "skipped", reason: "failure_cooldown", retryAt: state.failed_at + backoffMs };
    }
    if (
      state.last_extracted_at !== null &&
      config.autoExtract.cooldownMinutes > 0 &&
      now - state.last_extracted_at < config.autoExtract.cooldownMinutes * 60_000
    ) {
      return { status: "skipped", reason: "cooldown", retryAt: state.last_extracted_at + config.autoExtract.cooldownMinutes * 60_000 };
    }

    let rawMessages: RawSessionMessage[];
    try {
      rawMessages = await deps.getMessages(sessionID);
    } catch (error) {
      log("auto extraction: read messages failed", {
        error: safeErrorSummary(error, config.blockedPatterns),
      });
      return { status: "failed", reason: "read_messages" };
    }

    const cursor: ExtractionCursor = {
      messageId: state.last_extracted_message_id,
      offset: state.last_extracted_offset,
    };

    const allMessages = toExtractMessages(rawMessages);
    let fallbackAfter: number | null = null;
    if (cursor.messageId !== null && !allMessages.some((message) => message.id === cursor.messageId)) {
      // The watermark message is gone (for example after compaction). Fall
      // back to the last committed extraction time; without an anchor, skip
      // rather than reprocess the transcript from the start.
      fallbackAfter = state.last_extracted_at;
      if (fallbackAfter === null) {
        log("auto extraction: watermark lost without anchor", { session_id: sessionID });
        return { status: "skipped", reason: "watermark_lost" };
      }
      log("auto extraction: watermark compacted, resuming by timestamp", { session_id: sessionID });
    }

    // Redact with the same rules used by the write path before any truncation,
    // so a secret split by a slice boundary cannot leak. Only counts and rule
    // names may be logged.
    let redactionHits = 0;
    const redactionRules = new Set<string>();
    const increment = buildIncrement(
      allMessages,
      cursor,
      config.autoExtract,
      (text) => {
        const result = redactSecrets(text, config.blockedPatterns);
        redactionHits += result.hits;
        for (const rule of result.rules) redactionRules.add(rule);
        return result.text;
      },
      fallbackAfter
    );
    if (!increment) return { status: "skipped", reason: "no_increment" };
    // A queued tail should be processed even when shorter than the usual
    // minimum. Skip the success cooldown until the backlog is drained.
    const hasBacklog = cursor.messageId !== null && state.last_extracted_at === null;
    const completedAt = increment.hasMore ? null : now;
    if (increment.userCount === 0) {
      // Assistant-only material cannot substantiate a new memory.
      const applied = await deps.service.applyExtractionBatch(
        sessionID, cursor, increment.next, increment.hasMore ? null : state.last_extracted_at, []
      );
      return { status: "skipped", reason: applied ? "no_user_text" : "progress_changed", hasMore: !!applied && increment.hasMore };
    }
    const userIds = new Set(increment.messages.filter(m => m.role === "user").map(m => m.id));
    if (increment.next.offset && increment.next.messageId) userIds.delete(increment.next.messageId);
    const verified = config.autoExtract.verifyEnabled ? [] :
      procedures(rawMessages, userIds, sessionID, config.blockedPatterns);
    const short = !increment.hasMore && !hasBacklog && increment.totalChars < config.autoExtract.minInputChars;
    if (!increment.hasMore && !hasBacklog && (
      increment.userCount < config.autoExtract.minNewMessages ||
      (!verified.length && short)
    )) {
      return { status: "skipped", reason: "too_short" };
    }
    if (redactionHits > 0) {
      log("auto extraction: input redacted", {
        hits: redactionHits,
        rules: [...redactionRules],
      });
    }

    // Diagnostics: per-stage timings and evidence rejection reason codes.
    // Only durations and counts are recorded, never conversation content.
    const stageMs: Record<string, number> = {};
    let rejected: Record<string, number> = {};
    const timed = async <T>(stage: string, run: () => Promise<T>): Promise<T> => {
      const start = Date.now();
      try {
        return await run();
      } finally {
        stageMs[`${stage}_ms`] = Date.now() - start;
      }
    };
    const diag = (): Record<string, unknown> => ({
      ...(Object.keys(stageMs).length > 0 ? { stages: stageMs } : {}),
      ...(Object.keys(rejected).length > 0 ? { rejected } : {}),
    });

    const failBatch = async (reason: string, error?: unknown): Promise<ExtractionOutcome> => {
      const attempts = await deps.service.recordExtractionFailure(
        sessionID,
        cursor,
        increment.next,
        now
      );
      if (attempts === undefined) return { status: "skipped", reason: "progress_changed" };
      const summary = safeErrorSummary(error, config.blockedPatterns);
      log("auto extraction: batch retained", {
        reason,
        attempts,
        ...(summary ? { error: summary } : {}),
        ...diag(),
      });
      return { status: "failed", reason, attempts };
    };

    let oldMemories: MemoryHit[];
    try {
      const query = [...verified.map(m => m.title), increment.queryText].join("\n");
      oldMemories = await timed("search", () => deps.service.search(query, 5, true));
    } catch (error) {
      return await failBatch("retrieval", error);
    }

    let basePrompt: string;
    try {
      basePrompt = short ? "" : deps.readPrompt();
    } catch (error) {
      return await failBatch("prompt", error);
    }

    let output: string;
    try {
      // A verified tool sequence on a short command requires no extra inference.
      output = short ? "[]" : await timed("generate", () =>
        deps.generate(buildExtractionPrompt(basePrompt, oldMemories, increment.inputText))
      );
    } catch (error) {
      return await failBatch("generate", error);
    }

    let parsed: { items: ExtractItem[]; skipped: number };
    try {
      parsed = await timed("parse", async () =>
        parseExtractionItems(output, config.autoExtract.maxItems)
      );
    } catch (error) {
      return await failBatch("parse", error);
    }

    let grounded: { items: AutoMutation[]; rejected: Record<string, number> };
    try {
      grounded = await timed("verify", () =>
        groundItems(parsed.items, increment.messages, oldMemories, sessionID, config, deps.verify)
      );
    } catch (error) {
      return await failBatch("verify", error);
    }
    rejected = grounded.rejected;
    const recipes = reconcileProcedures(verified, oldMemories);
    const items = [...recipes, ...grounded.items.filter(item =>
      !recipes.some(recipe => recipe.title === item.title || (recipe.id && recipe.id === item.id))
    )].slice(0, config.autoExtract.maxItems);
    const skipped = parsed.skipped + parsed.items.length + verified.length - items.length;
    try {
      if (config.autoCaptureDryRun) {
        const captured = appendDryRun(config, sessionID, items, now);
        const applied = await timed("write", () =>
          deps.service.applyExtractionBatch(sessionID, cursor, increment.next, completedAt, [])
        );
        if (!applied) return { status: "skipped", reason: "progress_changed" };
        log("auto extraction: dry run captured", { captured, skipped, ...diag() });
        return { status: "ok", added: 0, updated: 0, skippedItems: skipped, dryRun: true, captured, hasMore: increment.hasMore };
      }
      const applied = await timed("write", () =>
        deps.service.applyExtractionBatch(sessionID, cursor, increment.next, completedAt, items)
      );
      if (!applied) return { status: "skipped", reason: "progress_changed" };
      const { added, updated, conflicts } = applied;
      const skippedItems = skipped + applied.skipped;
      await deps.service.archiveStaleTentative(now).catch(() => {});
      log("auto extraction: finished", { added, updated, conflicts, skipped: skippedItems, ...diag() });
      return { status: "ok", added, updated, conflicts, skippedItems, duplicates: applied.duplicates, hasMore: increment.hasMore };
    } catch (error) {
      return await failBatch("write", error);
    }
  } catch (error) {
    const summary = safeErrorSummary(error, config.blockedPatterns);
    log("auto extraction: failed", summary ? { error: summary } : undefined);
    return { status: "failed", reason: "unexpected" };
  }
}

/** Append redacted extraction candidates without touching the database. */
function appendDryRun(
  config: CortexConfig,
  sessionID: string,
  items: AutoMutation[],
  now: number
): number {
  const path = join(config.storagePath, "dry-run.jsonl");
  mkdirSync(dirname(path), { recursive: true });
  const time = new Date(now).toISOString();
  const lines = items.map((item) => {
    const title = redactSecrets(item.title, config.blockedPatterns).text;
    const content = redactSecrets(item.content, config.blockedPatterns).text;
    const relatedFiles = (item.related_files ?? []).map(
      (file) => redactSecrets(file, config.blockedPatterns).text
    );
    return JSON.stringify({
      time,
      session_id: sessionID,
      action: item.action,
      ...(item.id ? { id: item.id } : {}),
      title,
      category: item.category,
      content,
      related_files: relatedFiles,
      source_ref: item.source_ref,
    });
  });
  if (lines.length > 0) appendFileSync(path, `${lines.join("\n")}\n`, "utf-8");
  return lines.length;
}
