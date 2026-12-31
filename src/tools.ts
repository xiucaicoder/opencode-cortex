import { learn, SCRIPT_REUSE, ToolReceipts, type LearnArgs } from "./learning.js";
import type { Snapshot } from "./activity.js";
import type { Context } from "@opencode/plugin/promise/plugin";
import {
  MAX_CONTENT_CHARS,
  MemoryError,
  type MemoryService,
  type MutateInput,
  type MutateResult,
} from "./memory-service.js";
import { compatibleEvidence, parseSessionSourceRef, type VerifyEvidence } from "./evidence.js";
import { buildSourceSnapshot, SOURCE_SNAPSHOT_MAX_CHARS, toExtractMessages, type RawSessionMessage } from "./extraction.js";
import { log } from "./logger.js";
import { redactSecrets } from "./secrets.js";

interface ToolWriteDeps {
  getMessages: (sessionID: string) => Promise<RawSessionMessage[]>;
  verify?: VerifyEvidence;
  blockedPatterns: string[];
  onWrite: () => void;
  onLearn?: (session: string, entry: Snapshot) => void;
  mutateEnabled?: boolean;
  verifyMutate?: boolean;
  receipts?: ToolReceipts;
}

const SEARCH_INPUT = {
  type: "object",
  properties: {
    script_id: { type: "string", description: "按记忆 ID 读取脚本快照，仅返回数据，不执行代码。与 query / source_id 三选一。" },
    source_id: {
      type: "string",
      description: "按记忆 ID 读取库内脱敏原文片段，可能截断。与 query / script_id 三选一。",
    },
    query: {
      type: "string",
      description: "按业务含义描述要查找的规则、决策、约束或踩坑；不要只写文件名。",
    },
    limit: {
      type: "number",
      description: "返回条数，默认 5，最大 50。",
      minimum: 1,
      maximum: 50,
    },
    related_file: {
      type: "string",
      description: "当前正在查看或修改的文件路径（可选），命中关联文件的记忆会优先召回。",
    },
  },
  additionalProperties: false,
} as const;

const mutationSchema = (enabled: boolean) => ({
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: enabled ? ["learn", "add", "update", "delete"] : ["add", "update", "delete"],
      description: (enabled ? "learn 主动学习；" : "") + "add 手动新增；update 修改；delete 归档。",
    },
    ...(enabled ? {
      kind: { type: "string", enum: ["knowledge", "experience", "script"], description: "learn 学习知识、经验或脚本；可复用脚本用 script。" },
      script_path: { type: "string", description: "kind=script 必填。脚本在项目中的路径，必须本轮先用 write 完整写入，再直接运行成功。" },
    } : {}),
    id: { type: "string", description: "update/delete 必填，来自 memory_search。" },
    version: {
      type: "number",
      description: "update/delete 必填，来自 memory_search 的 version；版本冲突时会被拒绝。",
    },
    title: { type: "string", description: "一句话标题。" },
    category: {
      type: "string",
      enum: ["domain_rule", "arch_decision", "data_constraint", "pitfall"],
      description:
        "domain_rule 业务规则；arch_decision 架构决策及原因；data_constraint 数据与状态约束；pitfall 踩坑及根因。",
    },
    content: {
      type: "string",
      description: `最多 ${MAX_CONTENT_CHARS} 字。记录适用范围、关键步骤、约束、验证结果；脚本注明用途、参数、依赖、验证和副作用。不记流水账。`,
    },
    related_files: {
      type: "array",
      items: { type: "string" },
      description: "相关文件路径，可选。",
    },
    evidence_quote: {
      type: "string",
      description: (enabled ? "learn 必填，引用本轮用户陈述或已完成工具结果原文。" : "") +
        "手动保存先前结论时可引用上一条回答的关键原句。严格模式仅允许当前用户原话。",
    },
  },
  required: ["action"],
  additionalProperties: false,
} as const);

function errorContent(error: unknown): string {
  if (error instanceof MemoryError) {
    return JSON.stringify({
      success: false,
      code: error.code,
      error: error.message,
      ...error.details,
    });
  }
  return JSON.stringify({
    success: false,
    code: "internal_error",
    error: "操作未完成，请重试。",
  });
}

/** Log the error class of a tool failure. Codes only, never content. */
function logToolError(tool: string, error: unknown): void {
  log("memory tool error", {
    tool,
    code: error instanceof MemoryError ? error.code : "internal_error",
  });
}

async function readMemorySource(
  sourceID: string,
  service: MemoryService,
  deps: Pick<ToolWriteDeps, "getMessages" | "blockedPatterns">,
  started: number
): Promise<Record<string, unknown>> {
  const item = await service.getActive(sourceID);
  if (!item) throw new MemoryError("not_found", `记忆 ${sourceID} 不存在或已归档`, { id: sourceID });
  const base = { id: item.id, title: item.title, content: item.content };
  const parsed = parseSessionSourceRef(item.source_ref);
  const snapshot = await service.getSourceSnapshot(item.id);
  const selected = snapshot?.messages ?? [];
  const via = selected.length ? "snapshot" : "context";
  let sessionUnavailable = false;
  // Legacy records may predate local snapshots. New knowledge never needs the host.
  if (!selected.length && parsed) {
    try {
      const messages = toExtractMessages(await deps.getMessages(parsed.sessionID));
      const index = messages.findIndex((message) => message.id === parsed.messageID);
      if (index >= 0) {
        const anchor = messages[index]!;
        if (anchor.role === "assistant") {
          const previousUser = messages.slice(0, index).findLast((message) => message.role === "user");
          if (previousUser) selected.push({ id: previousUser.id, role: previousUser.role, text: previousUser.text });
          selected.push({ id: anchor.id, role: anchor.role, text: anchor.text });
        } else {
          selected.push({ id: anchor.id, role: anchor.role, text: anchor.text });
          const next = messages[index + 1];
          if (next?.role === "assistant") selected.push({ id: next.id, role: next.role, text: next.text });
        }
      }
    } catch {
      sessionUnavailable = true;
    }
  }
  if (selected.length === 0) {
    if (!parsed) {
      log("memory source read", {
        source_id: item.id, hit: false, original_available: false, chars: 0, ms: Date.now() - started,
      });
      return { ...base, original_available: false, note: "未另存原文，以上为当前完整正文" };
    }
    const reason = sessionUnavailable ? "session_unavailable" : "message_missing";
    log("memory source read", {
      source_id: item.id, hit: true, original_available: false, reason,
      chars: 0, ms: Date.now() - started,
    });
    return {
      ...base,
      original_available: false,
      note: sessionUnavailable ? "来源会话不可用，以上为当前完整正文" : "未在来源会话中找到原始消息，以上为当前完整正文",
    };
  }
  let remaining = SOURCE_SNAPSHOT_MAX_CHARS;
  let truncated = snapshot?.truncated ?? false;
  let chars = 0;
  const out: Array<{ id: string; role: string; text: string }> = [];
  for (const [position, message] of selected.entries()) {
    const text = redactSecrets(message.text, deps.blockedPatterns).text;
    const points = [...text];
    if (points.length > remaining) {
      if (remaining > 0) {
        out.push({ id: message.id, role: message.role, text: points.slice(0, remaining).join("") });
        chars += remaining;
        remaining = 0;
      }
      truncated = true;
      break;
    }
    out.push({ id: message.id, role: message.role, text });
    chars += points.length;
    remaining -= points.length;
    if (remaining === 0) {
      if (position < selected.length - 1) truncated = true;
      break;
    }
  }
  log("memory source read", {
    source_id: item.id, hit: true, original_available: true, via, chars, truncated, ms: Date.now() - started,
  });
  return { ...base, original_available: true, messages: out, truncated };
}

export async function registerMemoryTools(ctx: Context, service: MemoryService, deps: ToolWriteDeps): Promise<void> {
  const receipts = deps.receipts ?? new ToolReceipts();
  if (service.backgroundLearningEnabled && !deps.verifyMutate) {
    await ctx.tool.hook?.("execute.after", async event => {
      // codemode is supplied by newer hosts, absent in older SDK typings.
      if (!("codemode" in event) || event.codemode !== true) return;
      const content = event.status === "completed" ? event.result.content : undefined;
      const text = typeof content === "string" ? content :
        content?.flatMap(p => p.type === "text" ? [p.text] : []).join("\n") ?? "";
      receipts.record(event.sessionID, event.messageID, event.tool, event.status, text, deps.blockedPatterns, event.input,
        event.status === "completed" ? event.result.metadata : undefined);
    });
  }
  await ctx.tool.transform((editor) => {
    editor.add({
      name: "memory_search",
      options: { codemode: true, pinned: true },
      description:
        "跨项目检索，当前项目优先。先核对来源项目及适用环境。可查找业务规则、架构决策、数据约束、踩坑记录和可复用脚本。写新脚本前先搜索已有脚本，命中后用 script_id 读取快照。" + SCRIPT_REUSE + "在修改业务逻辑、数据结构或状态流转之前，必须先调用本工具确认既有约束，避免只按代码字面实现而违反业务规则。仅返回可用的 active 条目。带 original=true 的条目另存有脱敏原文，摘要缺少所需细节时先用 memory_search(source_id=记忆ID) 展开，不要直接说没有。需要修改或归档时，使用返回的 id 和 version。",
      input: SEARCH_INPUT as unknown as never,
      execute: async (args: { script_id?: string; source_id?: string; query?: string; limit?: number; related_file?: string }, context) => {
        const started = Date.now();
        try {
          if (args.script_id) return { content: JSON.stringify(await service.script(args.script_id)) };
          if (args.source_id) return { content: JSON.stringify(await readMemorySource(args.source_id, service, deps, started)) };
          if (!args.query?.trim()) throw new MemoryError("missing_field", "请提供 query、script_id 或 source_id");
          const hits = await service.search(args.query ?? "", args.limit ?? 5, false, args.related_file);
          log("memory search", {
            session_id: context.sessionID,
            query_chars: (args.query ?? "").length,
            limit: args.limit ?? 5,
            has_related_file: Boolean(args.related_file),
            hits: hits.length,
            ms: Date.now() - started,
          });
          return { content: JSON.stringify(hits) };
        } catch (error) {
          logToolError("memory_search", error);
          return { content: errorContent(error) };
        }
      },
    });

    if (deps.mutateEnabled === false) return;
    const strictVerify = deps.verifyMutate === true;

    const enabled = service.learningEnabled && !strictVerify;
    editor.add({
      name: "memory_mutate",
      options: { codemode: true, pinned: true },
      description:
        "手动写入/更新/归档项目记忆。add/update/delete 仅限用户明确要求，修改前先查版本，仅修改当前项目条目。" +
        (enabled ? "原样复用脚本无需再存。本轮新建并成功验证可复用脚本后，调用 learn(kind=script, script_path, evidence_quote=运行输出原文) 保存；下次同类任务先 memory_search 查找并复用已有脚本，读取快照。" + SCRIPT_REUSE + "发现经本轮证据验证的高价值知识或经验时也主动 learn；不得把未验证的方案当作成功经验。" : ""),
      input: mutationSchema(enabled) as unknown as never,
      execute: async (args: (MutateInput & { evidence_quote?: string }) | LearnArgs, context) => {
        try {
          if (args.action === "learn") {
            if (!enabled) throw new MemoryError("learning_disabled", "主动学习已关闭");
            const { result, entry } = await learn(service, args, await deps.getMessages(context.sessionID), context, deps.blockedPatterns, receipts);
            deps.onLearn?.(context.sessionID, entry);
            return { content: JSON.stringify(result) };
          }
          const { action, id, version, title, category, content, related_files } = args;
          if (action !== "add" && action !== "update" && action !== "delete") {
            throw new MemoryError("invalid_action", "未知记忆操作");
          }
          if (typeof content === "string" && [...content.trim()].length > MAX_CONTENT_CHARS) {
            throw new MemoryError("content_too_long", `记忆正文最多 ${MAX_CONTENT_CHARS} 字`);
          }
          const messages = toExtractMessages(await deps.getMessages(context.sessionID));
          const callIndex = messages.findIndex((message) => message.id === context.messageID);
          const user = messages.slice(0, callIndex < 0 ? undefined : callIndex + 1)
            .findLast((message) => message.role === "user");
          const quote = typeof args.evidence_quote === "string" ? args.evidence_quote.trim() : "";
          const evidence = user ? redactSecrets(user.text, deps.blockedPatterns).text : "";
          const prior = user && messages[messages.indexOf(user) - 1];
          const previousAnswer = prior?.role === "assistant" ? prior : undefined;
          if (!user || !evidence) throw new MemoryError("unverified_evidence", "缺少本轮用户请求");
          // The explicit path is privileged (manual records are protected). Never take
          // authorization from assistant text, tool output or a previous user turn.
          if (!strictVerify) {
            const target = /记忆|记住|记下|记一下|memory_mutate|\b(?:memor(?:y|ies|ize)|remember|forget)\b/iu;
            const correction = /(?:规则|记录)?(?:更正|纠正|修正|变更)(?:一下)?[：:，,\s]|规则变更|(?:之前|以前|原来).{0,24}(?:作废|不再|不用)/u;
            const request = action === "add" ? /记住|记下|记一下|写入|存入|加到|加入|添加|新增|保存|记录|存到|存为|收录|\b(?:add|save|store|memorize|remember)\b/iu
              : action === "update" ? /更[新正]|修改|修正|改为|改成|替换|\b(?:edit|update|change|correct)\b/iu
              : /删除|归档|移除|忘掉|忘记|\b(?:archive|delete|remove|forget)\b/iu;
            const authorized = target.test(evidence) || (action !== "add" && correction.test(evidence));
            if (!authorized || !request.test(evidence) ||
                /(?:不要|不许|禁止|无需|别|不用).{0,12}(?:记住|记下|记忆|写入|保存|归档|删除|修改)|\b(?:don't|do not|never)\s+(?:remember|save|store|update|delete|archive|forget)\b/iu.test(evidence))
              throw new MemoryError("unverified_evidence", "请用户明确要求本次记忆操作");
          }

          if (strictVerify) {
            if (!user || !quote || quote.includes("[REDACTED]") || !evidence.includes(quote) ||
                !compatibleEvidence(content ?? "", quote)) {
              throw new MemoryError("unverified_evidence", "当前开发者消息没有可核实的证据");
            }
          } else if (quote) {
            if (quote.includes("[REDACTED]") || (!evidence.includes(quote) && !previousAnswer?.text.includes(quote)) ||
                (content && !compatibleEvidence(content, quote))) {
              throw new MemoryError("unverified_evidence", "提供的引文含脱敏占位或与正文数值/否定方向矛盾");
            }
          }

          const previous = action !== "add" && id ? await service.getActive(id) : undefined;
          if (action !== "add" && (!previous || previous.version !== version)) {
            throw new MemoryError("version_conflict", "请提供当前记忆的 id 和版本");
          }
          const redact = (value: string | undefined) => value === undefined ? undefined
            : redactSecrets(value, deps.blockedPatterns).text;
          const safeTitle = redact(title);
          const safeContent = redact(content);
          const safeFiles = related_files?.map((file) => redact(file)!);
          if (safeTitle !== title || safeContent !== content ||
              safeFiles?.some((file, index) => file !== related_files?.[index])) {
            throw new MemoryError("blocked_secret", "候选含敏感信息");
          }

          let comparisons: Array<{ id: string; version: number; relation: "same" | "distinct" | "conflict" }> | undefined;
          if (strictVerify) {
            if (!deps.verify) {
              throw new MemoryError("internal_error", "启用严格核验但未配置核验器");
            }
            const neighbors = action === "add" && content ? await service.search(content, 5, true) : [];
            const quoteStart = evidence.indexOf(quote);
            if (quote.length > 2000) throw new MemoryError("unverified_evidence", "请提供短引文");
            const excerpt = evidence.slice(Math.max(0, quoteStart - 5000), quoteStart + quote.length + 5000);
            const [decision] = await deps.verify([{
              action, title, category, content, related_files, evidence: excerpt, quote, previous, neighbors,
            }]);
            if (!decision?.supported) {
              throw new MemoryError("unverified_evidence", "证据不足以支持此操作");
            }
            comparisons = neighbors.flatMap(({ id: neighborId, version: neighborVersion }) => {
              const relation = decision.conflicts_with?.includes(neighborId) ? "conflict"
                : decision.same_as?.includes(neighborId) ? "same"
                : decision.distinct_from?.includes(neighborId) ? "distinct" : undefined;
              return relation ? [{ id: neighborId, version: neighborVersion, relation }] : [];
            });
          }

          const anchor = !strictVerify && previousAnswer && !evidence.includes(quote || content || "") &&
            previousAnswer.text.includes(quote || content || "") ? previousAnswer : user;
          const source = action !== "delete" && content && (anchor !== user || quote || evidence.length > content.length)
            ? buildSourceSnapshot(messages, anchor.id, content, deps.blockedPatterns, undefined, quote) : undefined;
          const result: MutateResult = await service.mutateVerified({
            action, id, version, title, category, content, related_files,
            source_ref: `local:${anchor.role}`,
            evidence_at: user?.created || Date.now(),
            ...(comparisons !== undefined ? { comparisons } : {}),
          }, source);
          deps.onWrite();
          return { content: JSON.stringify(result) };
        } catch (error) {
          logToolError("memory_mutate", error);
          if (error instanceof MemoryError && error.code === "possible_conflict") deps.onWrite();
          return { content: errorContent(error) };
        }
      },
    });
  });
}
