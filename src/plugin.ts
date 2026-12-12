import { dream } from "./dream.js";
import { ExtractionQueue } from "./extraction-queue.js";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Context, Plugin } from "@opencode/plugin/promise/plugin";
import type { Message } from "@opencode/ai/effect";
import { log } from "./logger.js";
import {
  buildAutoRecallBlock,
  buildInjectionText,
  extractFileHint,
  InjectionCache,
  RECALL_BLOCK_TAG,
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

const RECALL_TAG_RE = new RegExp(`<${RECALL_BLOCK_TAG}>[\\s\\S]*?</${RECALL_BLOCK_TAG}>`, "g");

function extractUserMessageText(message: Message): string {
  if (message.role !== "user" || !Array.isArray(message.content)) return "";
  return message.content
    .filter((part): part is Extract<(typeof message.content)[number], { type: "text" }> => part.type === "text")
    .map((part) => part.text.replace(RECALL_TAG_RE, "").trim())
    .filter(Boolean)
    .join("\n");
}

function appendRecallToUserMessage(message: Message, block: string): Message {
  if (!block || message.role !== "user" || !Array.isArray(message.content)) return message;
  const alreadyPresent = message.content.some(
    (part) => part.type === "text" && part.text.includes(`<${RECALL_BLOCK_TAG}>`)
  );
  if (alreadyPresent) return message;
  return {
    ...message,
    content: [...message.content, { type: "text", text: block }],
  } as Message;
}

const OpenCodeCortexPlugin: Plugin = {
  id: "opencode-cortex",
  async setup(ctx) {
    const runtime = createRuntime(ctx.location.directory);
    const { config, service } = runtime;

    // Session-level system prompt snapshot: frozen for the session lifetime when
    // injectOn="first" so background writes never invalidate inference prefix cache.
    const injectionCache = new InjectionCache(async () =>
      buildInjectionText(
        await service.getOverview(),
        await service.listTitles(config.injectMaxTitles),
        config.injectMaxTitles,
        await service.listConflictSummaries()
      )
    );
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

    // One lossless database snapshot per project per day, kept for seven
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
        const userIndices: number[] = [];
        for (let i = 0; i < event.messages.length; i++) {
          if (event.messages[i]?.role === "user") userIndices.push(i);
        }
        if (userIndices.length === 0) return;

        const lastUserPos = userIndices[userIndices.length - 1]!;
        let ordinal = 0;
        for (const index of userIndices) {
          const msg = event.messages[index]!;
          const turnKey = msg.id ? `id:${msg.id}` : `u:${ordinal}`;
          ordinal++;

          if (turnRecallCache.has(event.sessionID, turnKey)) {
            const cached = turnRecallCache.get(event.sessionID, turnKey) ?? "";
            if (cached) {
              event.messages[index] = appendRecallToUserMessage(msg, cached);
            }
            continue;
          }

          // Never retroactively alter historical user turns (e.g. after plugin reload),
          // so prior conversation prefix stays cache-stable.
          if (index !== lastUserPos) {
            turnRecallCache.set(event.sessionID, turnKey, "");
            continue;
          }

          const userText = extractUserMessageText(msg);
          if ([...userText.trim()].length < 4) {
            turnRecallCache.set(event.sessionID, turnKey, "");
            continue;
          }

          const started = Date.now();
          const fileHint = extractFileHint(userText);
          const hits = await service.searchForAutoRecall(userText, fileHint);
          const block = buildAutoRecallBlock(hits, config.autoRecall.maxChars);
          recordRecall(block ? "hit" : "miss", Date.now() - started);
          turnRecallCache.set(event.sessionID, turnKey, block);
          if (block) {
            event.messages[index] = appendRecallToUserMessage(msg, block);
            log("memory auto recall", {
              session_id: event.sessionID,
              hits: hits.length,
              chars: block.length,
              has_file_hint: Boolean(fileHint),
              ms: Date.now() - started,
            });
          }
        }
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
      (await ctx.session.context({ sessionID })) as unknown as RawSessionMessage[];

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

    await registerMemoryTools(ctx, service, {
      getMessages,
      verify: createVerifyForSession(),
      blockedPatterns: config.blockedPatterns,
      // Do not clear session system caches on write: keeps active sessions' prefix cache intact.
      onWrite: () => {},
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
      });
      if (result.status === "skipped") log("auto extraction: skipped", { reason: result.reason });
      return result;
    });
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
