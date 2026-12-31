import { reusableScripts, type ScriptAttachment, type ToolReceipts } from "./learning.js";
import type { Snapshot } from "./activity.js";
import { supportsConclusion, supportsKnowledgeConclusion, type ToolSupport, readbackEvidence, procedures, reconcileProcedures, type SessionPart } from "./procedure.js";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CortexConfig } from "./config.js";
import { MAX_CONTENT_CHARS, type AutoMutation, type MemoryHit, type MemoryService, type SourceSnapshot } from "./memory-service.js";
import {
  compatibleEvidence,
  contentGroundedInEvidence,
  evidenceOverlapRatio,
  directUserFact,
  isUncertainEvidenceClause,
  looseEvidenceMatch,
  parseSessionSourceRef,
  sessionSourceRef,
  type EvidenceReview,
  type VerifyEvidence,
} from "./evidence.js";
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
  readback?: string[];
  actions?: string[];
  support?: ToolSupport;
}

export interface ExtractItem {
  kind?: "knowledge" | "experience";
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
  lastTitle?: string;
  additions?: Snapshot[];
  candidates?: number;
  rejected?: Record<string, number>;
};

export const SOURCE_SNAPSHOT_MAX_CHARS = 12000;

/** Store the cited fragment independently of host session retention. */
export function buildSourceSnapshot(
  messages: ExtractMessage[],
  anchorID: string,
  summaryContent: string,
  blockedPatterns: string[],
  maxChars = SOURCE_SNAPSHOT_MAX_CHARS,
  excerpt?: string
): SourceSnapshot | undefined {
  const anchor = messages.find(message => message.id === anchorID);
  if (!anchor) return undefined;
  // Keep the cited message, not its neighbours or any host identifiers.
  const text = redactSecrets(anchor.text, blockedPatterns).text.trim();
  if (!text || summaryContent.includes(text)) return undefined;
  const points = [...text];
  // A later increment can cite a fact well beyond the first 12K characters.
  const match = points.length > maxChars ? text.indexOf(excerpt || summaryContent) : -1;
  const offset = match > 0 ? Math.min(points.length - maxChars, [...text.slice(0, match)].length) : 0;
  return {
    messages: [{ id: "1", role: anchor.role, text: points.slice(offset, offset + maxChars).join("") }],
    truncated: points.length > maxChars,
  };
}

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
    // Drop optional metadata first when a small input limit would block the cursor.
    const base = { index, role: message.role };
    const meta = { actions: message.actions, readback: message.readback, support: message.support?.kind };
    const includeMeta = JSON.stringify({ ...base, ...meta, text: "" }).length + 6 <= limits.maxInputChars;
    const encode = (text: string) => JSON.stringify({ ...base, text, ...(includeMeta ? meta : {}) });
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
      ...(value.kind === "knowledge" || value.kind === "experience" ? { kind: value.kind } : {}),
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

const ADOPTION_VETO_RE =
  /不对|错了|不是(?:这个|这样|原因)|没确认|未确认|不确定|尚未确认|待确认|待验证|但是|不过|再看|再查|其他原因|可能|暂缓|先别|别改|不要/u;
const FOLLOWUP_VETO_RE = /没生效|未生效|失败|回滚|错误|没解决|不行|不正确|没成功/;
const UNCERTAIN_CONCLUSION_RE = /可能|猜测|推测|尚未确认|待验证|[？?]/u;

function highSignalIdentifiers(text: string): string[] {
  const found = new Set<string>();
  const patterns = [
    /\/[A-Za-z0-9_./:-]{3,}/g,
    /\b[A-Z][A-Z0-9_]{3,}\b/g,
    /\b[a-zA-Z_][a-zA-Z0-9_.-]{3,}\b/g,
    /\b[A-Za-z_][A-Za-z0-9_.-]*\d[A-Za-z0-9_.-]*/g,
    /\d+(?:\.\d+)?\s?(?:ms|sec|seconds?|分钟|小时|天|日|元|条|次|个|%|字节|KB|MB|GB)/gi,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      if (match[0].length >= 3) found.add(match[0]);
    }
  }
  return [...found];
}

function sharedHighSignalIdentifiers(a: string, b: string): string[] {
  return highSignalIdentifiers(a).filter((identifier) => b.includes(identifier));
}
const STANDALONE_AFFIRM_RE =
  /^(?:对|是的|没错|好|好的|行|可以|同意|确认|正确|没问题|已验证通过|验证通过|已生效|配置成功了?|实测有效|ok|yes|lgtm)[。！!，,、\s]*$/iu;
const ACTION_ADOPTION_CLAUSE_RE =
  /^(?:(?:对|是的|没错|好|好的|行|可以|同意|确认|没问题|嗯)[，,、。\s]*)?(?:(?:那|那就|那你|你|请|麻烦|直接|先)?(?:就)?(?:按|照)(?:这个(?:方案|结论|规则|思路|原因|坑)?|此|你说的|上面说的|这样)(?:[^，,。？?!！\n]{0,28}?)(?:做|改|修|定|执行|处理|实施|实现|调整|落地|走|记下(?:来|了)?|记住)|(?:就)?这么(?:做|改|修|定)|(?:好的?|对|行|可以)?[，,、\s]*(?:(?:把这个|这个(?:坑|规则|结论)?)?(?:记下(?:来|了)?|记住(?:这条)?|记一下)|采纳))[吧呢哈呀了]{0,2}$/u;

export function explicitAdoption(text: string): boolean {
  const reply = text.trim();
  if (!reply || ADOPTION_VETO_RE.test(reply)) return false;
  if (!/[?？]/u.test(reply) && STANDALONE_AFFIRM_RE.test(reply)) return true;
  const firstSentence = reply.split(/[。！!；;\n]/u)[0]?.trim() ?? "";
  if (!firstSentence) return false;
  const clauses = firstSentence
    .split(/[，,]/u)
    .map((part) => part.trim())
    .filter(Boolean);
  const candidates = [clauses[0] ?? "", clauses.slice(0, 2).join("，"), firstSentence];
  for (const cand of candidates) {
    if (!cand) continue;
    if (/[?？]|不|没(?!错|问题)/u.test(cand)) continue;
    if (ACTION_ADOPTION_CLAUSE_RE.test(cand)) return true;
  }
  return false;
}

export function isBareAdoptionReply(text: string): boolean {
  return explicitAdoption(text) && !text.includes("：") && !text.includes(":");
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

function normalizeTurnFilePath(raw: unknown, projectRoot: string, patterns: string[]): string | undefined {
  if (typeof raw !== "string") return;
  let path = raw.trim().replace(/\\/g, "/");
  if (!path || path.includes("\n")) return;
  const root = projectRoot.replace(/\\/g, "/").replace(/\/+$/, "");
  if (root && path.startsWith(`${root}/`)) {
    path = path.slice(root.length + 1);
  } else if (path.startsWith("/") || /^[A-Za-z]:\//.test(path)) {
    return;
  }
  path = path.replace(/^\.\//, "");
  if (!path || path.includes("..") || path.startsWith(".git/") || /(?:^|\/)\.env(?:\.|$)/i.test(path)) {
    return;
  }
  if (!(path.includes("/") || /\.[A-Za-z0-9]{1,8}$/.test(path)) || path.endsWith("/")) return;
  if (redactSecrets(path, patterns).hits > 0) return;
  return path;
}

function collectTurnFiles(
  rawMessages: RawSessionMessage[],
  projectRoot: string,
  blockedPatterns: string[]
): Map<string, string[]> {
  const byMessageId = new Map<string, string[]>();
  let turnIds: string[] = [];
  let turnFiles: string[] = [];

  const flush = () => {
    if (turnIds.length === 0 || turnFiles.length === 0) return;
    const files = turnFiles.slice(0, 3);
    for (const id of turnIds) {
      byMessageId.set(id, files);
    }
  };

  for (const msg of rawMessages) {
    if (msg.type === "user" || msg.type === "compaction" || msg.type === "synthetic") {
      flush();
      turnIds = msg.type === "user" && msg.id ? [msg.id] : [];
      turnFiles = [];
      continue;
    }
    if (msg.type === "assistant") {
      if (msg.id) turnIds.push(msg.id);
      for (const part of msg.content ?? []) {
        if (part.type !== "tool" || !part.state?.input || typeof part.state.input !== "object") continue;
        const input = part.state.input as Record<string, unknown>;
        for (const key of ["filePath", "file_path", "path", "file", "target_file"]) {
          const normalized = normalizeTurnFilePath(input[key], projectRoot, blockedPatterns);
          if (normalized && !turnFiles.includes(normalized)) {
            turnFiles.push(normalized);
          }
        }
      }
    }
  }
  flush();
  return byMessageId;
}

async function groundItems(
  items: ExtractItem[],
  messages: ExtractMessage[],
  oldMemories: MemoryHit[],
  sessionID: string,
  config: CortexConfig,
  verify?: VerifyEvidence,
  turnFiles?: ReadonlyMap<string, string[]>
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

    // An update may carry unchanged fields forward from the previous memory; judge
    // compatibility against that text plus this turn's evidence, not the new message alone.
    const evidenceSource = evidence.role === "user" && previous
      ? `${previous.content}\n${evidence.text}` : evidence.text;
    // The extractor was given similar old memories as context, so a user-confirmed
    // rule may legitimately repeat values from them (exceptions, contrasting error codes).
    const reference = [evidenceSource, ...oldMemories.map(m => `${m.title}\n${m.content}`)].join("\n");
    const userQuoteMatched =
      evidence.role === "user" &&
      (evidence_quote ? looseEvidenceMatch(evidence.text, evidence_quote) : looseEvidenceMatch(evidence.text, item.content));
    const userCompatible = evidence.role === "user" && compatibleEvidence(item.content, reference);

    // If the model explicitly cites a user message that matches the quote, a direct
    // numeric/negation contradiction against that user message must be rejected outright
    // rather than downgraded to tentative against earlier assistant questions.
    if (evidence.role === "user" && userQuoteMatched && !userCompatible) {
      reject("evidence_incompatible");
      continue;
    }

    const userGroundedInContext = compatibleEvidence(item.content, reference) &&
      (contentGroundedInEvidence(item.content, evidenceSource, evidence_quote) ||
        evidenceOverlapRatio(reference, item.content) >= 0.3);
    if (
      evidence.role === "user" &&
      (isBareAdoptionReply(evidence.text) ||
        isUncertainEvidenceClause(evidence.text, evidence_quote || item.content) ||
        !userGroundedInContext)
    ) {
      reject("uncertain_user");
      continue;
    }
    const evidencePosition = messages.indexOf(evidence);
    const reply = evidencePosition >= 0 ? messages[evidencePosition + 1] : undefined;
    const replyVeto = reply?.role === "user" &&
      (ADOPTION_VETO_RE.test(reply.text) || FOLLOWUP_VETO_RE.test(reply.text));
    const original = evidence.role === "user" && userQuoteMatched && userCompatible &&
      confidence === "tentative" && item.action === "add" && compatibleEvidence(item.title, evidence_quote) &&
      directUserFact(evidence.text, evidence_quote, item.content);
    const isConfirmed = userQuoteMatched && userCompatible && (confidence !== "tentative" || original);
    if (original) item.content = evidence_quote;
    let sourceMessage = evidence;
    if (!isConfirmed) {
      if (!tentativeEnabled) {
        reject(evidence.role !== "user" ? "evidence_role" : !userCompatible ? "evidence_incompatible" : "evidence_quote");
        continue;
      }
      // Without user adoption, tool evidence can only create a tentative entry.
      const adopted = reply?.role === "user" && explicitAdoption(reply.text);
      const readback = item.category === "pitfall" &&
        evidence.readback?.some(field => item.content.includes(field) && evidence_quote.includes(field));
      const corroborated = evidence.support && (
        item.category === "pitfall"
          ? evidence.support.kind !== "fact" &&
            supportsConclusion(evidence.support, evidence_quote, item.content)
          : supportsKnowledgeConclusion(evidence.support, evidence_quote, item.content)
      );
      const verified = item.action === "add" && (confidence === "tentative" || confidence === "confirmed") &&
        evidence_quote && evidence.text.includes(evidence_quote) && (readback || corroborated) && !replyVeto;
      // User-provided material (for example pasted interface docs) summarized by the
      // assistant in the same turn is grounded even without an explicit "确认" reply.
      const prevUser = evidence.role === "assistant" && evidencePosition > 0
        ? messages.slice(0, evidencePosition).findLast((message) => message.role === "user")
        : undefined;
      const shared = prevUser ? sharedHighSignalIdentifiers(item.content, prevUser.text) : [];
      const userDocGrounded = Boolean(prevUser) && shared.length >= 2 &&
        Boolean(evidence_quote) && evidence.text.includes(evidence_quote) &&
        !UNCERTAIN_CONCLUSION_RE.test(evidence_quote) && !UNCERTAIN_CONCLUSION_RE.test(item.content);
      const userGrounded = Boolean(prevUser) && !replyVeto &&
        !isBareAdoptionReply(prevUser!.text) &&
        compatibleEvidence(item.content, prevUser!.text) &&
        (userDocGrounded ||
          (!isUncertainEvidenceClause(prevUser!.text, evidence_quote || item.content) &&
            (contentGroundedInEvidence(item.content, prevUser!.text, evidence_quote) ||
              looseEvidenceMatch(prevUser!.text, evidence_quote) ||
              looseEvidenceMatch(prevUser!.text, item.content))));
      const uncertainRejected = verified
        ? UNCERTAIN_CONCLUSION_RE.test(evidence_quote)
        : userGrounded
          ? UNCERTAIN_CONCLUSION_RE.test(item.content) ||
            (Boolean(evidence_quote) && UNCERTAIN_CONCLUSION_RE.test(evidence_quote))
          : UNCERTAIN_CONCLUSION_RE.test(evidence.text);
      if (evidence.role !== "assistant" ||
          (!adopted && !verified && !(userGrounded && item.action === "add")) ||
          uncertainRejected) {
        reject("not_adopted");
        continue;
      }
      if (userGrounded) {
        if (!compatibleEvidence(item.content, prevUser!.text)) {
          reject("evidence_incompatible");
          continue;
        }
        // Anchor to the user's original pasted doc/spec so post-compaction message.get
        // recovers the verbatim original material instead of only the assistant's summary.
        sourceMessage = prevUser!;
      } else if (
        !compatibleEvidence(item.content, evidenceSource) ||
        !contentGroundedInEvidence(item.content, evidenceSource, evidence_quote)
      ) {
        reject("evidence_incompatible");
        continue;
      }
    }

    const relatedFiles =
      !strictVerify && item.related_files.length === 0
        ? (turnFiles?.get(evidence.id) ?? [])
        : item.related_files;

    candidates.push({
      item: {
        ...item,
        related_files: relatedFiles,
        version: previous?.version,
        source_ref: sessionSourceRef(sessionID, sourceMessage.id),
        evidence_at: sourceMessage.created || evidence.created || undefined,
        tentative: !isConfirmed,
      },
      review: {
        action: item.action,
        title: item.title,
        category: item.category,
        content: item.content,
        related_files: relatedFiles,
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
  receipts?: ToolReceipts;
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
    if (!config.autoExtract.verifyEnabled && config.tentative.enabled) {
      const summaries = new Map<string, string[]>();
      const support = new Map<string, ToolSupport>();
      const evidenceMessages = deps.receipts?.expand(sessionID, rawMessages, true) ?? rawMessages;
      const proofs = readbackEvidence(evidenceMessages, config.blockedPatterns, summaries, support);
      for (const message of allMessages) {
        message.actions = summaries.get(message.id);
        message.support = support.get(message.id);
        const fields = proofs.get(message.id);
        if (fields) message.readback = fields;
      }
    }
    let fallbackAfter: number | null = null;
    if (cursor.messageId !== null && !allMessages.some((message) => message.id === cursor.messageId)) {
      // The watermark message is gone (for example after compaction). Fall
      // back to the last committed extraction time or batch watermark; without
      // any anchor, reanchor once so a legacy broken session recovers.
      fallbackAfter = state.last_extracted_at ?? state.watermark_at;
      if (fallbackAfter === null) {
        const last = allMessages.at(-1);
        if (last) {
          const at = last.created > 0 ? last.created : now;
          await deps.service.setSessionState(sessionID, last.id, state.last_extracted_at, at);
          log("auto extraction: watermark lost without anchor, reanchored", { session_id: sessionID });
        } else {
          log("auto extraction: watermark lost without anchor", { session_id: sessionID });
        }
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
    const lastBatchMessage = increment.messages.at(-1);
    const watermarkAt = lastBatchMessage && lastBatchMessage.created > 0 ? lastBatchMessage.created : now;
    // A queued tail should be processed even when shorter than the usual
    // minimum. Skip the success cooldown until the backlog is drained.
    const hasBacklog = cursor.messageId !== null && state.last_extracted_at === null;
    const completedAt = increment.hasMore ? null : now;
    const hasProof = increment.messages.some(m => m.readback?.length || (m.support && m.support.kind !== "fact"));
    if (!hasProof && increment.userCount === 0) {
      // Assistant-only material cannot substantiate a new memory.
      const applied = await deps.service.applyExtractionBatch(
        sessionID, cursor, increment.next, increment.hasMore ? null : state.last_extracted_at, [], undefined, watermarkAt
      );
      return { status: "skipped", reason: applied ? "no_user_text" : "progress_changed", hasMore: !!applied && increment.hasMore };
    }
    const userIds = new Set(increment.messages.filter(m => m.role === "user").map(m => m.id));
    if (increment.next.offset && increment.next.messageId) userIds.delete(increment.next.messageId);
    const verified = config.autoExtract.verifyEnabled ? [] :
      procedures(rawMessages, userIds, sessionID, config.blockedPatterns)
        .filter(item => !item.tentative || config.tentative.enabled);
    const scripts = deps.service.backgroundLearningEnabled && !increment.hasMore
      ? reusableScripts(rawMessages, userIds, deps.service.projectRoot, sessionID, config.blockedPatterns)
      : new Map<AutoMutation, ScriptAttachment>();
    const short = !hasProof && !increment.hasMore && !hasBacklog && increment.totalChars < config.autoExtract.minInputChars;
    if (!increment.hasMore && !hasBacklog && (
      (!hasProof && increment.userCount < config.autoExtract.minNewMessages) ||
      (!verified.length && !scripts.size && short)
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
    let candidates = 0;
    const diag = (): Record<string, unknown> => ({
      session_id: sessionID, candidates,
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

    candidates = parsed.items.length + parsed.skipped + verified.length;
    const turnFiles = collectTurnFiles(rawMessages, deps.service.projectRoot, config.blockedPatterns);
    let grounded: { items: AutoMutation[]; rejected: Record<string, number> };
    try {
      grounded = await timed("verify", () =>
        groundItems(parsed.items, increment.messages, oldMemories, sessionID, config, deps.verify, turnFiles)
      );
    } catch (error) {
      return await failBatch("verify", error);
    }
    rejected = grounded.rejected;
    if (parsed.skipped) rejected.parse = parsed.skipped;
    candidates += scripts.size;
    const recipes = reconcileProcedures(verified, oldMemories);
    const items = [...scripts.keys(), ...recipes, ...grounded.items.filter(item =>
      !recipes.some(recipe => recipe.title === item.title || (recipe.id && recipe.id === item.id))
    )].slice(0, config.autoExtract.maxItems);
    const skipped = candidates - items.length;
    try {
      if (config.autoCaptureDryRun) {
        const captured = appendDryRun(config, sessionID, items, now);
        const applied = await timed("write", () =>
          deps.service.applyExtractionBatch(sessionID, cursor, increment.next, completedAt, [], undefined, watermarkAt)
        );
        if (!applied) return { status: "skipped", reason: "progress_changed" };
        log("auto extraction: dry run captured", { captured, skipped, ...diag() });
        return { status: "ok", added: 0, updated: 0, skippedItems: skipped, dryRun: true, captured, hasMore: increment.hasMore };
      }
      const sources = new Map<AutoMutation, SourceSnapshot>();
      for (const item of items) {
        const parsedRef = parseSessionSourceRef(item.source_ref);
        if (!parsedRef) continue;
        if (scripts.has(item) || item.kind === "experience" || recipes.includes(item)) continue;
        const anchor = allMessages.find(message => message.id === parsedRef.messageID);
        if (!anchor) continue;
        item.source_ref = `local:${anchor.role}`;
        const excerpt = increment.messages.find(message => message.id === anchor.id)?.text;
        const snapshot = buildSourceSnapshot([anchor], anchor.id, item.content, config.blockedPatterns, undefined, excerpt);
        if (snapshot) sources.set(item, snapshot);
      }
      const applied = await timed("write", () =>
        deps.service.applyExtractionBatch(sessionID, cursor, increment.next, completedAt, items, scripts, watermarkAt, sources)
      );
      if (!applied) return { status: "skipped", reason: "progress_changed" };
      const { added, updated, conflicts } = applied;
      const skippedItems = skipped + applied.skipped;
      if (applied.duplicates) rejected.duplicate = applied.duplicates;
      if (applied.skipped > applied.duplicates) rejected.write = applied.skipped - applied.duplicates;
      if (conflicts) rejected.conflict = conflicts;
      await deps.service.archiveStaleTentative(now).catch(() => {});
      log("auto extraction: finished", { added, updated, conflicts, skipped: skippedItems, ...diag() });
      return { status: "ok", added, updated, conflicts, skippedItems, duplicates: applied.duplicates, lastTitle: applied.lastTitle, additions: applied.additions, candidates, rejected, hasMore: increment.hasMore };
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
