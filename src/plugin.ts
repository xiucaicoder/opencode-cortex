import { LEARN_PROMPT, ToolReceipts } from "./learning.js";
import { managerRequest } from "./manager.js";
import { Activities, activityRpc, liveHistory, withLiveCounts } from "./activity.js";
import { dream } from "./dream.js";
import { ExtractionQueue } from "./extraction-queue.js";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Context, Plugin } from "@opencode/plugin/promise/plugin";
import type { Message } from "@opencode/ai/effect";
import { log } from "./logger.js";
import {
  applyAutoRecallToMessages,
  buildInjectionText,
  InjectionCache,
  TurnRecallCache,
} from "./inject.js";
import { runAutoExtraction, type RawSessionMessage } from "./extraction.js";
import { createRuntime } from "./runtime.js";
import { captureModelOutput } from "./debug-capture.js";
import { createDecisionVerifier, createEvidenceVerifier, type VerifyEvidence } from "./evidence.js";
import { registerMemoryTools } from "./tools.js";

export type ModelRef = { providerID: string; id: string; variant?: string };

async function resolveModelRef(
  ctx: Context,
  config: ReturnType<typeof createRuntime>["config"],
  sessionModel?: ModelRef
): Promise<ModelRef> {
  const raw = config.opencodeModel.trim();
  const variant =
    config.opencodeVariant && config.opencodeVariant !== "default"
      ? config.opencodeVariant
      : undefined;
  const withVariant = (ref: { providerID: string; id: string }): ModelRef =>
    variant ? { ...ref, variant } : ref;

  if (raw === "inherit") {
    if (sessionModel) return withVariant({ providerID: sessionModel.providerID, id: sessionModel.id });
    const fallback = await ctx.model.default({ location: { directory: ctx.location.directory } });
    if (!fallback.data) throw new Error("opencodeModel=inherit 但宿主没有默认模型");
    return withVariant({ providerID: fallback.data.providerID, id: fallback.data.id });
  }
  if (raw.includes("/")) {
    const index = raw.indexOf("/");
    return withVariant({ providerID: raw.slice(0, index), id: raw.slice(index + 1) });
  }
  return withVariant({ providerID: config.opencodeProvider, id: raw });
}

function readExtractionPrompt(): string {
  const path = join(dirname(fileURLToPath(import.meta.url)), "..", "prompts", "extract.md");
  return readFileSync(path, "utf-8");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const OpenCodeCortexPlugin: Plugin = {
  id: "opencode-cortex",
  async setup(ctx) {
    const runtime = createRuntime(ctx.location.directory);
    const { config, service } = runtime;
    const activity = new Activities(config.autoExtract.enabled);
    const registration = await ctx.rpc?.register?.(activityRpc, {
      manage: async input => managerRequest(runtime, String(input)),
      history: async id => JSON.stringify(await liveHistory(
        activity.history(String(id)), memoryId => runtime.store.getById(memoryId)
      )),
      read: async id => {
        const sid = String(id);
        const live = await liveHistory(activity.history(sid), memoryId => runtime.store.getById(memoryId));
        return JSON.stringify({
          ...withLiveCounts(activity.get(sid), live),
          total: await runtime.store.countActive(),
        });
      },
    }).catch(() => { log("activity RPC unavailable"); });

    // Session-level system prompt snapshot: frozen for the session lifetime when
    // injectOn="first" so background writes never invalidate inference prefix cache.
    const injectionCache = new InjectionCache(async () => {
      const index = buildInjectionText(
        await service.getOverview(),
        await service.listTitles(config.injectMaxTitles),
        config.injectMaxTitles,
        await service.listConflictSummaries()
      );
      return index ? `当前项目 #${runtime.project.key?.slice(0, 6)}。其他项目记忆仅供参考，先核对环境、路径和配置，不直接套用。\n` + index : "";
    });
    const turnRecallCache = new TurnRecallCache();
    const sessionModels = new Map<string, ModelRef>();
    const pendingReinject = new Set<string>();
    const metrics = new Set<Promise<void>>();
    const recordRecall = (kind: "hit" | "miss" | "recall_error", ms = 0) => {
      const task = runtime.store.recordActivity(kind, { ms })
        .catch(() => log("recall metrics unavailable"))
        .finally(() => metrics.delete(task));
      metrics.add(task);
    };

    // One lossless database snapshot per shared store per day, kept for seven
    // days under <storagePath>/backups. Failures are logged and never
    // affect the host.
    void runtime.service.createDailyBackup().catch((error) => {
      log("memory backup failed", { error: errorMessage(error) });
    });

    const active = new Set<string>();
    let dreamTimer: ReturnType<typeof setTimeout> | undefined;
    let dreaming: Promise<void> | undefined;
    let cancelDream: AbortController | undefined;
    const pauseDream = () => {
      clearTimeout(dreamTimer);
      cancelDream?.abort();
    };

    await ctx.session.hook("prompt", async (event) => {
      // Cancel any pending idle extraction so background LLM calls never compete
      // with the user's active turn on self-hosted GPUs.
      pauseDream();
      active.add(event.sessionID);
      queue.pause(event.sessionID);
      if (config.injectOn === "always") injectionCache.clear(event.sessionID);
    });

    await ctx.session.hook("context", async (event) => {
      if (event.model?.providerID && event.model?.id) {
        sessionModels.set(event.sessionID, {
          providerID: event.model.providerID,
          id: event.model.id,
        });
      }
      try {
        event.system.push({
          type: "text",
          text: "仅在实际采用历史记忆时，用一句话说明沿用了什么，每个任务最多一次。只依据当前对话时不提记忆，遵守用户指定的输出格式。" +
            (service.learningEnabled ? "\n" + LEARN_PROMPT : ""),
        });
        const text = await injectionCache.get(event.sessionID);
        if (text) event.system.push({ type: "text", text });
        if (pendingReinject.delete(event.sessionID)) {
          log("memory context: reinjected after compaction", {
            session_id: event.sessionID,
            injected: Boolean(text),
          });
        }
      } catch (error) {
        log("memory context injection failed", { error: errorMessage(error) });
      }

      if (!config.autoRecall.enabled || !Array.isArray(event.messages) || event.messages.length === 0) {
        return;
      }

      try {
        await applyAutoRecallToMessages({
          sessionID: event.sessionID,
          messages: event.messages,
          service,
          turnRecallCache,
          maxItems: config.autoRecall.maxItems,
          maxChars: config.autoRecall.maxChars,
          projectRoot: service.projectRoot,
          onUserRecall: ({ entries, hits, chars, hasFileHint, ms, hit }) => {
            recordRecall(hit ? "hit" : "miss", ms);
            if (hit) {
              activity.recall(event.sessionID, entries, "用户提问");
              log("memory auto recall", {
                session_id: event.sessionID,
                hits,
                chars,
                has_file_hint: hasFileHint,
                ms,
              });
            }
          },
          onActionRecall: ({ entries, hits, chars, hasFileCue, hasErrorCue, ms }) => {
            recordRecall("hit", ms);
            activity.recall(event.sessionID, entries, hasErrorCue ? (hasFileCue ? "文件与报错" : "工具报错") : "文件操作");
            log("memory action recall", {
              session_id: event.sessionID,
              hits,
              chars,
              has_file_cue: hasFileCue,
              has_error_cue: hasErrorCue,
              ms,
            });
          },
        });
      } catch (error) {
        recordRecall("recall_error");
        log("memory auto recall failed", { error: errorMessage(error) });
      }
    });

    const createGenerateForSession =
      (sessionID?: string, cancel?: AbortSignal) =>
      async (prompt: string): Promise<string> => {
        const model = await resolveModelRef(ctx, config, sessionID ? sessionModels.get(sessionID) : undefined);
        const response = await ctx.experimental.generate.text(
          { prompt, model },
          { signal: cancel ? AbortSignal.any([cancel, AbortSignal.timeout(config.autoExtract.timeoutMs)])
            : AbortSignal.timeout(config.autoExtract.timeoutMs) }
        );
        return response.text;
      };

    // debugCapture appends the redacted raw model output of extraction and
    // verification calls to a 0600 file with three-day retention. No-op when
    // the option is off (the default).
    const withCapture =
      (kind: "extract" | "verify", sessionID?: string) =>
      async (prompt: string): Promise<string> => {
        const text = await createGenerateForSession(sessionID)(prompt);
        captureModelOutput(config, kind, text);
        return text;
      };

    const getMessages = async (sessionID: string): Promise<RawSessionMessage[]> =>
      ctx.session.context({ sessionID });

    const createVerifyForSession = (sessionID?: string): VerifyEvidence => {
      const verifyText = createEvidenceVerifier(withCapture("verify", sessionID));
      const verifyDecisions = createDecisionVerifier(async (input, questions) => {
        const model = await resolveModelRef(ctx, config, sessionID ? sessionModels.get(sessionID) : undefined);
        const result = await ctx.experimental.generate.decisions(
          { model, input: [{ type: "text", text: input }], questions },
          { signal: AbortSignal.timeout(config.autoExtract.timeoutMs) }
        );
        return new Map(result.answers.flatMap((answer) =>
          answer.type === "choice" && typeof answer.choice === "string" ? [[answer.name, answer.choice]] : []));
      });
      return async (reviews) => {
        try {
          return await verifyDecisions(reviews);
        } catch {
          // Some providers only support text generation. Both paths require explicit evidence decisions.
          return verifyText(reviews);
        }
      };
    };

    const receipts = new ToolReceipts();
    await registerMemoryTools(ctx, service, {
      receipts,
      getMessages,
      verify: createVerifyForSession(),
      blockedPatterns: config.blockedPatterns,
      // Do not clear session system caches on write: keeps active sessions' prefix cache intact.
      onWrite: () => {},
      onLearn: (session, entry) => {
        activity.learned(session, entry);
      },
      mutateEnabled: config.toolMutate.enabled,
      verifyMutate: config.toolMutate.verifyEnabled,
    });

    const queue = new ExtractionQueue(runtime.store, config.autoExtract, async (job) => {
      const sessionID = job.session_id;
      const info = await ctx.session.get({ sessionID });
      if (info.parentID) return { status: "skipped", reason: "sub_session" };
      if (job.model && !sessionModels.has(sessionID)) sessionModels.set(sessionID, JSON.parse(job.model));
      const result = await runAutoExtraction(sessionID, config, {
        service,
        generate: withCapture("extract", sessionID),
        verify: createVerifyForSession(sessionID),
        readPrompt: readExtractionPrompt,
        getMessages,
        receipts,
      });
      if (result.status === "skipped") log("auto extraction: skipped", { session_id: sessionID, reason: result.reason });
      return result;
    }, activity);
    await queue.restore().catch(() => log("extraction queue restore failed"));
    await ctx.session.hook("experimental.idle", async (event) => {
      active.delete(event.sessionID);
      clearTimeout(dreamTimer);
      if (config.dreaming && config.autoExtract.enabled && !config.autoCaptureDryRun && !active.size && !event.background?.length) {
        dreamTimer = setTimeout(() => {
          if (active.size || dreaming) return;
          cancelDream = new AbortController();
          const signal = cancelDream.signal;
          dreaming = dream(runtime, createGenerateForSession(event.sessionID, signal), getMessages, signal)
            .catch(() => { if (!signal.aborted) log("dream failed"); })
            .finally(() => { dreaming = undefined; cancelDream = undefined; });
        }, 300_000);
        dreamTimer.unref?.();
      }
      await queue.idle(event.sessionID, JSON.stringify(sessionModels.get(event.sessionID)) ?? null)
        .catch(() => log("extraction queue persist failed"));
    });

    const controller = new AbortController();
    const watcher = (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          const location = (event as { location?: { directory?: string } }).location?.directory;
          if (location && location !== ctx.location.directory) continue;
          if (event.type === "session.execution.failed" || event.type === "session.execution.interrupted") {
            active.delete(event.data.sessionID);
            activity.set(event.data.sessionID, "会话中断");
          } else if (event.type === "session.compaction.ended") {
            log("memory context: compaction event received", {
              session_id: event.data.sessionID,
              reason: event.data.reason,
            });
            injectionCache.clear(event.data.sessionID);
            turnRecallCache.clear(event.data.sessionID);
            pendingReinject.add(event.data.sessionID);
            log("memory context: cache cleared", { session_id: event.data.sessionID });
          } else if (event.type === "session.deleted") {
            const sessionID = (event.data as { sessionID?: string }).sessionID;
            if (sessionID) {
              active.delete(sessionID);
              await queue.remove(sessionID).catch(() => log("extraction queue cleanup failed"));
              injectionCache.clear(sessionID);
              turnRecallCache.clear(sessionID);
              sessionModels.delete(sessionID);
              pendingReinject.delete(sessionID);
            }
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          log("memory event bridge failed", { error: errorMessage(error) });
        }
      }
    })();

    return async () => {
      pauseDream();
      await dreaming;
      await queue.close();
      await registration?.dispose().catch(() => {});
      await Promise.all(metrics);
      controller.abort();
      injectionCache.clearAll();
      turnRecallCache.clearAll();
      sessionModels.clear();
      pendingReinject.clear();
      await watcher;
      await service.close();
    };
  },
};

export default OpenCodeCortexPlugin;
