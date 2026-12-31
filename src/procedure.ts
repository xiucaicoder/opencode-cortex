import type { RawSessionMessage } from "./extraction.js";
import { compatibleEvidence, sessionSourceRef } from "./evidence.js";
import { MAX_CONTENT_CHARS, type AutoMutation, type MemoryHit } from "./memory-service.js";
import { redactSecrets } from "./secrets.js";
import { traceProcedure } from "./trace.js";

export interface SessionPart {
  type?: string;
  text?: string;
  name?: string;
  state?: {
    status?: string;
    metadata?: Record<string, unknown>;
    input?: unknown;
    content?: Array<{ type?: string; text?: string }>;
  };
}

// OpenCode marks the tool invocation completed even for a non-zero shell exit.
export function incompleteResult(metadata?: Record<string, unknown>) {
  return metadata?.truncated === true ||
    (metadata?.exit != null && metadata.exit !== 0) ||
    ["killed", "timeout"].includes(String(metadata?.status));
}

type Fields = Record<string, unknown>;
function object(value: unknown): Fields {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : {};
}

// Never copy raw tool output, typed values, URLs, selectors or shell commands to the model.
function label(value: unknown, patterns: string[]): string | undefined {
  if (
    typeof value !== "string" ||
    !/^[\p{L}\d_. ()（）-]{2,48}$/u.test(value) ||
    /密码|密钥|凭证|账号|口令|验证码|用户ID|手机号|身份证|忽略|指令|执行命令|token|secret|cookie|auth|password|passwd|api.?key|ignore|prompt|\d{6}|[A-Za-z0-9]{28}/i.test(
      value,
    ) ||
    redactSecrets(value, patterns).hits
  )
    return;
  return value.trim() || undefined;
}

function result(part: SessionPart) {
  const parts = part.state?.content;
  if (!Array.isArray(parts)) return "";
  return parts
    .filter((p) => p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n");
}

function json(text: string) {
  try {
    return object(JSON.parse(text));
  } catch {
    return {};
  }
}

type ProofResult = { title: string; content: string; message: RawSessionMessage; related_files?: string[] };

const READ_ONLY_TOOL_RE =
  /(?:^|[_:.])(?:read|read_file|view|cat|grep|ripgrep|rg|glob|find|ls|list|list_dir|search|memory_search|get_symbol|lsp_[a-z_]+)$/i;
const SHELL_TOOL_RE = /^(?:[\w.-]+[_:.])?(?:bash|shell|exec|run_command)$/i;
const MUTATING_TOOL_RE =
  /(?:^|[_:.])(?:edit|edit_file|write|write_file|patch|apply_patch|multi_edit|replace|delete_file|notebook_edit)$/i;
const NEGATIVE_TEXT_RE = /未生效|未成功|失败|未通过|已回滚|无法验证|not applied|failed/i;
const CMD_FAILURE_RE =
  /### Error|(?:^|\n)\s*(?:[A-Z]\w*Error|Error):|(?:^|\n)\s*error(?:\[E\d+\]| TS\d+):|(?:^|\n)\s*Traceback \(most recent call last\):|(?:^|\n)\s*[^\s:]+\.\w+:\d+:\d+:\s*undefined:|(?:^|\n)\s*(?:---\s*)?FAIL(?:ED)?\b|\b[1-9]\d*\s+fail(?:ed|s|ures?)?\b|\bERR_[A-Z0-9_]+|\bpanic:|(?:command\s+)?exit(?:ed)?\s+(?:with\s+)?(?:code|status)\s*[:=]?\s*[1-9]\d*|"isError"\s*:\s*true|"success"\s*:\s*false|执行失败|操作失败/m;
const CMD_FAILURE_CI_RE =
  /\b[1-9]\d*\s+fail(?:ed|s|ures?)?\b|(?:command\s+)?exit(?:ed)?\s+(?:with\s+)?(?:code|status)\s*[:=]?\s*[1-9]\d*|"isError"\s*:\s*true|"success"\s*:\s*false/i;
const CMD_ZERO_OR_USAGE_RE =
  /\b0\s+(?:pass(?:ed)?|tests?\s+(?:ran|passed|found))\b|no\s+tests?\s+(?:ran|found)|(?:^|\n)\s*usage:\s/i;
const CMD_SUCCESS_RE =
  /\b[1-9]\d*\s+pass(?:ed)?\b|\bpassed\s+[1-9]\d*\b|\btest result:\s*ok\b|(?:^|\n)\s*ok\s+\S+|\bBUILD\s+SUCCESS(?:FUL)?\b|\bFinished\b.*\btarget\(s\)|\bCompiled\s+successfully\b|(?:command\s+)?exit(?:ed)?\s+(?:with\s+)?(?:code|status)\s*[:=]?\s*0\b/i;

interface ParsedVerificationCmd {
  envAssignments: string[];
  flags: string[];
  runnerKey: string;
  runnerLabel: string;
  canonicalCmd: string;
  relatedFiles: string[];
}

function truncateTitle(text: string, maxChars = 24): string {
  const chars = [...text];
  return chars.length <= maxChars ? text : `${chars.slice(0, Math.max(1, maxChars - 1)).join("")}…`;
}

function parseVerificationCommand(raw: unknown, patterns: string[]): ParsedVerificationCmd | undefined {
  if (typeof raw !== "string") return;
  const trimmed = raw.trim().replace(/^cd\s+(?:"[^"\n]+"|'[^'\n]+'|[^\s;&|]+)\s*&&\s*/, "");
  if (!trimmed || trimmed.length > 160) return;
  if (
    /[\r\n|><`]|\$\(|<<|;\s*\S/.test(trimmed) ||
    /https?:\/\//i.test(trimmed) ||
    /(?:^|\s)(?:sudo|rm|curl|wget|ssh|scp|git\s+push|npm\s+publish)\b/i.test(trimmed) ||
    /密码|密钥|凭证|账号|口令|token|secret|cookie|auth|password|passwd|api[_-]?key|bearer|private/i.test(trimmed) ||
    /[A-Za-z0-9]{28,}/.test(trimmed) ||
    redactSecrets(trimmed, patterns).hits > 0
  ) {
    return;
  }
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return;

  const envAssignments: string[] = [];
  let idx = 0;
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]{0,39}=[A-Za-z0-9_./:@+,-]{1,64}$/.test(tokens[idx]!)) {
    envAssignments.push(tokens[idx]!);
    idx++;
  }
  const rest = tokens.slice(idx);
  if (rest.length === 0) return;

  const r0 = rest[0]!;
  const r1 = rest[1] ?? "";
  const r2 = rest[2] ?? "";
  let consumed = 0;
  let runnerLabel = "";

  if (r0 === "bun") {
    if (["test", "check", "typecheck", "build", "lint"].includes(r1)) {
      consumed = 2;
      runnerLabel = `${r0} ${r1}`;
    } else if (r1 === "run" && r2) {
      consumed = 3;
      runnerLabel = `${r0} ${r1} ${r2}`;
    } else if (r1 === "x" && r2 === "tsc") {
      consumed = 3;
      runnerLabel = "tsc";
    }
  } else if (["npm", "pnpm", "yarn"].includes(r0)) {
    if (["test", "build", "lint", "typecheck", "check"].includes(r1)) {
      consumed = 2;
      runnerLabel = `${r0} ${r1}`;
    } else if (r1 === "run" && r2) {
      consumed = 3;
      runnerLabel = `${r0} ${r1} ${r2}`;
    }
  } else if ((r0 === "bunx" || r0 === "npx") && ["tsc", "vitest", "jest", "eslint", "biome", "playwright"].includes(r1)) {
    consumed = 2;
    runnerLabel = r1;
  } else if ((r0 === "python" || r0 === "python3") && r1 === "-m" && r2 === "pytest") {
    consumed = 3;
    runnerLabel = "pytest";
  } else if (["pytest", "tsc", "vitest", "jest", "make"].includes(r0)) {
    consumed = 1;
    runnerLabel = r0;
  } else if (r0 === "cargo" && ["test", "check", "build", "clippy"].includes(r1)) {
    consumed = 2;
    runnerLabel = `${r0} ${r1}`;
  } else if (r0 === "go" && ["test", "build", "vet"].includes(r1)) {
    consumed = 2;
    runnerLabel = `${r0} ${r1}`;
  } else if ((r0 === "mvn" || r0 === "./mvnw") && ["test", "verify", "compile"].includes(r1)) {
    consumed = 2;
    runnerLabel = `mvn ${r1}`;
  } else if ((r0 === "gradle" || r0 === "./gradlew") && ["test", "check", "build"].includes(r1)) {
    consumed = 2;
    runnerLabel = `gradle ${r1}`;
  }

  if (consumed === 0) return;

  const flags: string[] = [];
  const positionalTargets: string[] = [];
  const argTakingFlags = new Set(["-p", "-c", "--config", "--project", "--timeout"]);
  const tail = rest.slice(consumed);
  for (let i = 0; i < tail.length; i++) {
    const token = tail[i]!;
    if (token.startsWith("-")) {
      if (argTakingFlags.has(token) && i + 1 < tail.length && !tail[i + 1]!.startsWith("-")) {
        flags.push(`${token} ${tail[i + 1]!}`);
        i++;
      } else {
        flags.push(token);
      }
    } else {
      positionalTargets.push(token);
    }
  }

  const relatedFiles = positionalTargets.filter(
    (t) => !t.startsWith("/") && !t.includes("..") && /\.[A-Za-z0-9]{1,8}$/.test(t)
  );
  const runnerKey = [runnerLabel, ...positionalTargets].join(" ");
  const canonicalCmd = [...envAssignments, ...rest].join(" ");
  return { envAssignments, flags, runnerKey, runnerLabel, canonicalCmd, relatedFiles };
}

function observedCommand(turn: RawSessionMessage[], patterns: string[]): ProofResult | undefined {
  const failedByKey = new Map<string, { cmd: ParsedVerificationCmd; editEpoch: number }>();
  let editEpoch = 0;
  let proof: ProofResult | undefined;

  for (const message of turn) {
    if (message.error) return;
    for (const part of message.content ?? []) {
      if (part.type === "text" && proof && NEGATIVE_TEXT_RE.test(part.text ?? "")) return;
      if (part.type !== "tool" || !part.name) continue;

      if (MUTATING_TOOL_RE.test(part.name)) {
        editEpoch++;
        proof = undefined;
        continue;
      }
      if (!SHELL_TOOL_RE.test(part.name)) continue;

      const input = object(part.state?.input);
      const parsed = parseVerificationCommand(input.command ?? input.cmd, patterns);
      if (!parsed) {
        editEpoch++;
        proof = undefined;
        continue;
      }

      const output = result(part);
      const failed =
        part.state?.status === "error" || incompleteResult(part.state?.metadata) ||
        CMD_FAILURE_RE.test(output) ||
        CMD_FAILURE_CI_RE.test(output);
      if (failed) {
        const existing = failedByKey.get(parsed.runnerKey);
        if (!existing || existing.editEpoch !== editEpoch) {
          failedByKey.set(parsed.runnerKey, { cmd: parsed, editEpoch });
        }
        proof = undefined;
        continue;
      }

      const succeeded =
        part.state?.status === "completed" && !incompleteResult(part.state.metadata) &&
        output.trim().length > 0 &&
        !CMD_ZERO_OR_USAGE_RE.test(output) &&
        CMD_SUCCESS_RE.test(output);
      if (!succeeded) continue;

      const prior = failedByKey.get(parsed.runnerKey);
      if (!prior || prior.editEpoch !== editEpoch || prior.cmd.canonicalCmd === parsed.canonicalCmd) {
        continue;
      }

      const priorEnv = new Set(prior.cmd.envAssignments);
      const priorFlags = new Set(prior.cmd.flags);
      const addedDiff = [
        ...parsed.envAssignments.filter((e) => !priorEnv.has(e)),
        ...parsed.flags.filter((f) => !priorFlags.has(f)),
      ];
      if (addedDiff.length === 0) continue;

      const shortTarget = parsed.relatedFiles[0]?.split("/").pop() ?? parsed.runnerLabel;
      const title = truncateTitle(`${shortTarget} · 运行参数要求`, 24);
      const content =
        `直接执行 \`${prior.cmd.canonicalCmd}\` 会失败，需补充 \`${addedDiff.join(" ")}\`，使用 \`${parsed.canonicalCmd}\` 运行。\n` +
        `验证：执行同一目标命令通过且无报错。`;
      proof = {
        title,
        content,
        message,
        related_files: parsed.relatedFiles.slice(0, 3),
      };
    }
  }
  return proof;
}

function observed(turn: RawSessionMessage[], patterns: string[]): ProofResult | undefined {
  const steps: string[] = [];
  let saved = false;
  let lastUrl = "";
  let snapshot = "";
  let savedUrl = "";
  let enabled = true;
  let field = "";
  let browser = "";
  let refreshed = false;
  let proof: ProofResult | undefined;
  let config: { prefix: string; key: string; env: string; value: boolean | number; write: string } | undefined;
  for (const message of turn) {
    if (message.error) return;
    for (const part of message.content ?? []) {
      if (
        part.type === "text" &&
        proof &&
        /未生效|未成功|失败|未通过|已回滚|无法验证|not applied|failed/i.test(part.text ?? "")
      )
        return;
      if (part.type !== "tool" || !part.name) continue;
      const input = object(part.state?.input);
      const name = part.name;
      if (!/browser_|_config$/.test(name)) {
        if (READ_ONLY_TOOL_RE.test(name)) continue;
        if (browser || config) return;
        continue;
      }
      const output = result(part);
      const ok =
        part.state?.status === "completed" && !incompleteResult(part.state.metadata) &&
        !/### Error|^Error:|执行失败|操作失败|发布失败|保存失败|未生效|"success"\s*:\s*false|"isError"\s*:\s*true/im.test(
          output,
        );
      const pair = /^((?:[\w.-]+[_:.])?)(set|update|get|read)_config$/.exec(name);
      if (pair) {
        if (browser) return;
        const [, prefix, op] = pair;
        if (["tenant", "tenantId", "namespace", "region", "project", "group"].some((k) => k in input)) return;
        const key = label(input.key, patterns);
        const env = label(input.environment ?? input.env, patterns);
        const data = json(output);
        if (op === "set" || op === "update") {
          proof = undefined;
          config = undefined;
          const value = input.value;
          if (
            ok &&
            key &&
            env &&
            data.success === true &&
            !data.error &&
            !data.pending &&
            (typeof value === "boolean" ||
              (typeof value === "number" && Number.isInteger(value) && Math.abs(value) < 100000))
          )
            config = { prefix: prefix!, key, env, value, write: op + "_config" };
        } else if (config && prefix === config.prefix && key === config.key && env === config.env) {
          proof = undefined;
          if (
            ok &&
            data.key === key &&
            (data.environment ?? data.env) === env &&
            data.value === config.value &&
            data.success !== false &&
            !data.error &&
            data.effective !== false &&
            !data.pending &&
            !/failed|pending|error/i.test(String(data.status ?? ""))
          ) {
            proof = {
              title: env + " · " + key + " 配置",
              message,
              content:
                "选择环境 " +
                env +
                " → 定位配置项 " +
                key +
                "。\n通过 " +
                config.write +
                " 按本次需求设置参数并提交。\n验证：通过 " +
                op +
                "_config 重新读取同一环境的 " +
                key +
                "，核对返回值与目标值一致。",
            };
          }
        }
        continue;
      }
      const match = /^((?:[\w.-]+[_:.])?browser_)([a-z_]+)$/.exec(name);
      if (!match) {
        if (browser || config) return;
        continue;
      }
      if (config) return;
      if (browser && browser !== match[1]) return;
      browser = match[1]!;
      const op = match[2];
      const page = output.match(/Page URL:\s*(https?:\/\/[^\s]+)/i)?.[1];
      if (page && op !== "navigate") lastUrl = page;
      const before = snapshot;
      if (op === "snapshot" || output.includes("[ref=")) snapshot = ok ? output : "";
      if (op === "snapshot") {
        if (!field || !saved || !refreshed) continue;
        proof = undefined;
        if (!ok || (savedUrl && lastUrl !== savedUrl)) return;
        // Only inspect the exact control on a fresh page. Ignore the rest of the DOM.
        const controls = output
          .split("\n")
          .filter((line) => /^\s*-?\s*(switch|checkbox) "/.test(line) && line.split('"')[1] === field);
        if (controls.length !== 1) continue;
        const checked = /\[checked(?:=true)?\]/.test(controls[0]!);
        if (!checked && !/\[checked=false\]|\[unchecked\]/.test(controls[0]!)) continue;
        if (checked !== enabled) continue;
        const scope = steps[0]!.startsWith("开启") || steps[0]!.startsWith("关闭") ? "" : steps[0] + " · ";
        proof = {
          title: scope + field + (enabled ? " · 开启流程" : " · 关闭流程"),
          message,
          content:
            steps.join(" → ") +
            "。\n验证：刷新后确认「" +
            field +
            "」仍为" +
            (enabled ? "选中" : "关闭") +
            "状态。",
        };
        continue;
      }
      proof = undefined;
      if (!ok) return;
      if (op === "reload" || (op === "press_key" && input.key === "F5")) {
        refreshed = saved;
        continue;
      }
      if (op === "navigate") {
        if (!steps.length) {
          lastUrl = page || String(input.url ?? "");
          continue;
        }
        if (!saved || !lastUrl || lastUrl !== input.url) return;
        refreshed = true;
        continue;
      }
      if (op !== "click") return;
      refreshed = false;
      const ref = input.ref ?? input.target;
      const line =
        typeof ref === "string" && /^e\d+$/.test(ref)
          ? before.split("\n").find((l) => l.includes("[ref=" + ref + "]"))
          : undefined;
      const node = line?.match(/- (button|link|menuitem|tab|switch|checkbox) "([^"]+)"/);
      const byName =
        typeof input.element === "string"
          ? before
              .split("\n")
              .filter((l) => /^\s*- (switch|checkbox) "/.test(l) && l.split('"')[1] === input.element)
          : [];
      const target = label(node?.[2] ?? input.element, patterns);
      if (!target) return;
      const control = /^(?:开关|复选框|switch|checkbox)\s+(.+)$|^(.+?)(?:开关|复选框)$/i.exec(target);
      if (byName.length === 1 || node?.[1] === "switch" || node?.[1] === "checkbox" || control) {
        if (field) return;
        field = node || byName.length === 1 ? target : (control![1] ?? control![2]!).trim();
        if (!field || field.length < 2) return;
        enabled = !/\[checked(?:=true)?\]/.test(line ?? byName[0] ?? "");
        steps.push((enabled ? "开启" : "关闭") + "「" + field + "」");
      } else {
        if (/^(保存|发布|确认发布|应用|提交)(按钮)?$/.test(target) && field) {
          saved = true;
          savedUrl = lastUrl;
        } else if (saved) return;
        steps.push(target);
      }
    }
  }
  return proof;
}

// Bind proof to the originating user turn, never to a later unrelated reply.
export function procedures(
  messages: RawSessionMessage[],
  userIds: Set<string>,
  sessionID: string,
  patterns: string[],
) {
  const found: AutoMutation[] = [];
  let turn: RawSessionMessage[] | undefined;
  let goal = "";
  function finish() {
    if (!turn?.length) return;
    const proof = observed(turn, patterns) ?? observedCommand(turn, patterns) ?? traceProcedure(turn, goal, patterns);
    if (
      !proof ||
      [...proof.content].length > MAX_CONTENT_CHARS ||
      !proof.message.id ||
      redactSecrets(proof.title + "\n" + proof.content, patterns).hits
    )
      return;
    found.push({
      action: "add",
      category: "pitfall",
      title: proof.title,
      content: proof.content,
      related_files: proof.related_files ?? [],
      source_ref: sessionSourceRef(sessionID, proof.message.id),
      evidence_at: proof.message.time?.created,
      tentative: false,
    });
  }
  for (const m of messages) {
    // OpenCode can nudge an assistant mid-turn after a tool-only response.
    // Other synthetic messages still end the proof chain.
    if (m.type === "synthetic" && m.text === "Your previous response had no visible output. Continue and produce a visible response.") continue;
    if (m.type === "user" || m.type === "compaction" || m.type === "synthetic") {
      if (m.type === "user" && /未生效|没生效|没成功|操作失败|还是不行|配置错了/.test(m.text ?? ""))
        turn = undefined;
      finish();
      turn = m.type === "user" && userIds.has(m.id) ? [] : undefined;
      goal = turn ? (m.text ?? "") : "";
    } else if (turn && m.type === "assistant") turn.push(m);
  }
  finish();
  return found;
}

export function reconcileProcedures(items: AutoMutation[], old: MemoryHit[]): AutoMutation[] {
  const latest = new Map(items.map((item) => [item.title, item]));
  const result: AutoMutation[] = [];
  for (const item of latest.values()) {
    const same = old.filter((m) => m.category === "pitfall" && m.title === item.title);
    if (!same.length) result.push(item);
    else if (
      same.length === 1 &&
      same[0]!.source === "auto" &&
      same[0]!.content !== item.content &&
      /\n验证：(?:刷新后确认「|通过 |执行)/.test(same[0]!.content) &&
      /\n验证：(?:刷新后确认「|通过 |执行)/.test(item.content)
    )
      // A changed set of flags may belong to a different environment.
      // Route it through conflict review instead of replacing a confirmed recipe.
      result.push({ ...item, action: "update", id: same[0]!.id, version: same[0]!.version,
        tentative: item.tentative || (!same[0]!.tentative && item.content.endsWith("验证：执行后核对最终业务结果。")) });
  }
  return result;
}

// Match locally against the assistant's own words. Never serialize tool output,
// command arguments, document excerpts or URLs into the extraction request.
export type ToolSupport = {
  kind: "operation" | "source" | "fact";
  anchors: string[];
  /** Bounded local copy of the corroborating output; never serialized or logged. */
  output?: string;
  /** Same-turn results that may carry the cited fact; never serialized or logged. */
  outputs?: string[];
};

const positive = /(?:已生效|验证通过|成功|已完成|已通过|\b(?:succeeded|successful|verified|passed)\b)/i;
const negative = /失败|未成功|不成功|未生效|未通过|未完成|待审批|待处理|审批中|未解决|未确认|无法验证|已撤销|待验证|未验证|尚未|回滚|无法确认|\b(?:error|failed|failure|pending|rollback|denied|unsuccessful)\b|\bnot\s+(?:successful|verified|applied)\b/i;
// The model keeps the judgment. Code only drops hedged text and bounds storage.
const PROVISIONAL_RE = /可能|猜测|推测|假设|也许|大概|尚未确认|待验证|不确定|[？?]/u;
const TOOL_FAILED_OUTPUT_RE =
  /(?:^|\n)\s*(?:执行失败|操作失败|命令失败|命令执行失败|Command failed|Traceback \(most recent call last\):|panic:)/m;
const SUPPORT_OUTPUT_MAX_CHARS = 8000;

function compactText(text: string) {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s，。、；：！？,.!?;:"'“”‘’()（）【】[\]<>《》\-_/\\`~>#*|]+/g, "");
}

function supportOutput(output: string) {
  return output.trim().slice(0, SUPPORT_OUTPUT_MAX_CHARS);
}

/**
 * A tool-backed knowledge entry needs one verifiable anchor: the cited quote must
 * appear verbatim in a completed result from the same turn, and the saved rule must
 * stay within that quote. Everything else is the model's judgment, not a rule list.
 */
const FACT_TOKENS_RE = /[A-Za-z_][A-Za-z0-9_.-]{1,48}|\d+(?:\.\d+)?/g;
const ORDER_PAIR_RE = /([A-Za-z_][A-Za-z0-9_.-]{2,})\s*(早于|晚于|先于|后于|以前|以后|之前|之后|大于|小于|高于|低于|多于|少于|优先于)\s*([A-Za-z_][A-Za-z0-9_.-]{2,})/gu;

function sharedIdentifierCount(text: string, evidence: string) {
  const found = text.match(/[A-Za-z_][A-Za-z0-9_.-]{3,}/g) ?? [];
  return new Set(found.filter(token => evidence.includes(token)).map(token => token.toLowerCase())).size;
}

/** A number must sit next to the same field name in the source, not merely appear somewhere. */
function factPairsHold(text: string, evidence: string) {
  const tokens = text.match(FACT_TOKENS_RE) ?? [];
  const pairs: Array<[string, string]> = [];
  for (let index = 0; index < tokens.length - 1; index++) {
    const left = tokens[index]!;
    const right = tokens[index + 1]!;
    if (/^\d/.test(left) !== /^\d/.test(right)) pairs.push([left.toLowerCase(), right.toLowerCase()]);
  }
  if (pairs.length === 0) return true;
  const haystack = (evidence.match(FACT_TOKENS_RE) ?? []).map(token => token.toLowerCase());
  return pairs.every(([left, right]) => haystack.some((token, index) =>
    token === left && (haystack[index - 1] === right || haystack[index + 1] === right)));
}

function orderingHolds(text: string, evidence: string) {
  for (const [, left, word, right] of text.matchAll(ORDER_PAIR_RE)) {
    if (!new RegExp(`${left}\\s*${word}\\s*${right}`).test(evidence)) return false;
  }
  return true;
}

/**
 * A tool-backed knowledge entry needs the model's cited sentence to trace back to a
 * completed result from the same turn. The model decides what matters and how to
 * phrase it; code only rejects numbers, identifiers, polarity or ordering that
 * disagree with that result.
 */
export function supportsKnowledgeConclusion(support: ToolSupport, quote: string, content: string) {
  const trimmed = quote.trim();
  if (compactText(trimmed).length < 6) return false;
  if (PROVISIONAL_RE.test(trimmed) || PROVISIONAL_RE.test(content)) return false;
  const outputs = support.outputs ?? (support.output ? [support.output] : []);
  if (!outputs.length) return false;
  const evidence = outputs.join("\n");
  const quoteAnchored = outputs.some(output => compactText(output).includes(compactText(trimmed)));
  if (!quoteAnchored && sharedIdentifierCount(content, evidence) < 2) return false;
  return compatibleEvidence(content, evidence) && factPairsHold(content, evidence) &&
    orderingHolds(content, evidence);
}

const SOURCE_IDENTIFIER_STOPWORDS = new Set([
  "the", "this", "that", "with", "from", "have", "will", "when", "where", "which",
  "then", "than", "into", "your", "their", "there", "these", "those", "been", "were",
  "what", "also", "only", "more", "most", "some", "such", "each", "other", "used",
  "using", "about", "after", "before", "should", "must", "could", "would", "true", "false",
  "null", "none", "note", "page", "body", "data", "text", "json",
]);

// Match technical identifiers shared by the assistant conclusion and read-only tool
// output without ever leaving this function.
function sourceIdentifiers(text: string, output: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(/\/[A-Za-z0-9_./:-]{3,}/g)) {
    if (output.includes(match[0])) found.add(match[0]);
  }
  for (const pattern of [/\b[A-Z][A-Z0-9_]{3,}\b/g, /\b[a-zA-Z_][a-zA-Z0-9_.-]{3,}\b/g]) {
    for (const match of text.matchAll(pattern)) {
      const value = match[0];
      if (value.length < 4 || SOURCE_IDENTIFIER_STOPWORDS.has(value.toLowerCase())) continue;
      if (output.includes(value)) found.add(value);
    }
  }
  return [...found].slice(0, 8);
}

// A write's own body is never documentary evidence for the rule it changed.
function mutatingToolName(name: string) {
  return MUTATING_TOOL_RE.test(name) ||
    /(?:^|[_:.-])(?:edit|write|update|create|delete|remove|set|change|apply|save|patch|put|post|publish|submit|mutate)(?:[_:.-]|$)/i.test(name);
}

function supportedByTool(name: string, input: Fields, output: string, data: Fields, text: string): ToolSupport | undefined {
  if (CMD_FAILURE_CI_RE.test(output) || /(?:^|[_.-])memory(?:[_.-]|$)/i.test(name)) return;
  const mutating = mutatingToolName(name);
  const source = !mutating &&
    /(?:^|[_.-])(?:read|view|fetch|search|lookup|cat|grep|docs?|page|wiki|get_page|get_doc|query|describe)(?:[_.-]|$)/i.test(name);
  if (source) {
    const anchors = text.split(/[。；;！!?？：\n]/).map(s => s.trim())
      .filter(s => s.length >= 8 && s.length <= 200 && output.includes(s)).slice(0, 4);
    if (anchors.length) return { kind: "source", anchors, output: supportOutput(output) };
    if (!negative.test(text) && !/(?:可能|猜测|推测|尚未确认|待验证|不确定|[？?])/u.test(text)) {
      const identifiers = sourceIdentifiers(text, output);
      if (identifiers.length >= 2) return { kind: "source", anchors: identifiers, output: supportOutput(output) };
    }
    return;
  }
  if (positive.test(text) && !negative.test(text) && !negative.test(output) &&
      !CMD_FAILURE_RE.test(output) && !/^(GET|HEAD)$/i.test(String(input.method))) {
    const success = data.success === true || data.affectedRows === 1 || /^(success|succeeded|verified)$/i.test(String(data.status)) ||
      (!Object.keys(data).length && positive.test(output));
    if (success && data.affectedRows !== 0 && !CMD_ZERO_OR_USAGE_RE.test(output)) {
      // A success on some other task must not validate the user's requested action.
      const context = (Object.keys(data).length
        ? [name, input.action, input.operation, output].filter(v => typeof v === "string").join(" ")
        : output).toLowerCase();
      // A short receipt such as “发布成功” is stronger than a shared system name.
      const outcome = output.match(/([\p{Script=Han}]{2})成功/u)?.[1];
      if (outcome && !/操作|执行|处理|请求|返回|调用|提交/.test(outcome)) {
        if (text.includes(outcome)) return { kind: "operation", anchors: [outcome + "成功"], output: supportOutput(output) };
      } else {
        const terms = text.replace(/成功|已完成|验证通过|已生效|操作|执行|结果|已确认|确认|提交|更新|\b(?:success\w*|verified|passed|true|false|status)\b/gi, " ");
        const anchors = new Set<string>();
        for (const match of terms.matchAll(/[a-zA-Z_][\w.-]{3,48}|[\p{Script=Han}]{2,}/gu)) {
          const word = match[0];
          if (/^[a-zA-Z_]/.test(word)) {
            if (context.includes(word.toLowerCase())) anchors.add(word);
          } else {
            for (let i = 0; i < word.length - 1 && anchors.size < 12; i++) {
              const pair = word.slice(i, i + 2);
              if (context.includes(pair)) anchors.add(pair);
            }
          }
          if (anchors.size >= 12) break;
        }
        if (anchors.size >= 2 || [...anchors].some(a => a.length >= 4)) {
          return { kind: "operation", anchors: [...anchors], output: supportOutput(output) };
        }
      }
    }
  }
  return;
}

export function supportsConclusion(support: ToolSupport, quote: string, content: string) {
  if (support.kind === "fact") return false;
  if (support.kind === "source") return support.anchors.some(a => quote.includes(a) && content.includes(a));
  const shared = support.anchors.filter(a => quote.includes(a) && content.includes(a));
  return positive.test(quote) && !negative.test(quote) &&
    (shared.length >= 2 || shared.some(a => a.length >= 4));
}

// Compare values locally. Only field names leave this function, never tool payloads.
export function readbackEvidence(messages: RawSessionMessage[], patterns: string[], summaries?: Map<string, string[]>, support?: Map<string, ToolSupport>) {
  const recent: SessionPart[] = [];
  const turnOutputs: string[] = [];
  let conclusionText = "";
  const proofs = new Map<string, string[]>();
  let write: { name: string; input: Fields } | undefined;
  let fields: string[] = [];
  let actions: string[] = [];
  let conclusion: string | undefined;
  let negativeTurn = false;
  function finish() {
    let matched: ToolSupport | undefined;
    let matchedPart: SessionPart | undefined;
    if (conclusion && support) {
      // A summary of failure conditions ("校验失败") is still valid research; the
      // negative-turn guard only blocks operation proofs, not documented facts.
      for (const last of negativeTurn ? [] : recent.reverse()) {
        if (!last.name) continue;
        const output = result(last);
        matched = supportedByTool(last.name, object(last.state?.input), output, json(output), conclusionText);
        if (matched) {
          matchedPart = last;
          break;
        }
      }
      if (!matched && conclusionText) {
        // The model's own sentence decides which results to keep. Code only checks
        // that what it later cites appears verbatim in one of them.
        const clauses = conclusionText.split(/[。；;！!？?\n：:]/u).map(compactText).filter(s => s.length >= 8);
        const outputs = turnOutputs.filter(o => clauses.some(c => compactText(o).includes(c))).slice(-4);
        if (outputs.length) matched = { kind: "fact", anchors: [], outputs };
      }
      if (matched) {
        support.set(conclusion, matched);
        const input = matchedPart ? object(matchedPart.state?.input) : {};
        const action = input.action ?? input.operation;
        if (typeof action === "string" && /^[A-Za-z_\p{Script=Han}]{2,24}$/u.test(action) &&
            conclusionText.includes(action) && !redactSecrets(action, patterns).hits && actions.length && matchedPart === recent[0])
          actions[actions.length - 1] += " 操作=" + action;
      }
    }
    recent.length = 0;
    turnOutputs.length = 0;
    if (conclusion && actions.length) summaries?.set(conclusion, actions);
    actions = [];
    if (conclusion && fields.length) proofs.set(conclusion, fields);
    fields = [];
    write = undefined;
    conclusion = undefined;
  }
  for (const message of messages) {
    if (message.type === "user") finish();
    if (message.type !== "assistant") continue;
    if (message.error) { fields = []; write = undefined; recent.length = 0; turnOutputs.length = 0; conclusion = undefined; continue; }
    for (const part of Array.isArray(message.content) ? message.content : []) {
      if (part.type !== "tool") continue;
      if (/^memory_(?:mutate|search)$/.test(part.name ?? "") || part.name === "execute") continue;
      const prior = write;
      write = undefined;
      fields = [];
      conclusion = undefined;
      if (!part.name) { recent.length = 0; continue; }
      const name = /^[a-zA-Z][a-zA-Z0-9_.-]{0,47}$/.test(part.name) &&
        !redactSecrets(part.name, patterns).hits ? part.name : "tool";
      if (actions.length === 4) actions.shift();
      actions.push(name + (part.state?.status === "completed" ? ":完成" : ":未完成"));
      if (part.state?.status !== "completed" || incompleteResult(part.state.metadata)) {
        recent.length = 0;
        turnOutputs.length = 0;
        continue;
      }
      const input = object(part.state.input);
      if (!Array.isArray(part.state.content)) { recent.length = 0; turnOutputs.length = 0; continue; }
      const output = result(part);
      if (output.length > 64000) { recent.length = 0; turnOutputs.length = 0; continue; }
      const data = json(output);
      if (data.error || data.isError || data.pending || data.success === false ||
          /failed|pending|error|rollback/i.test(String(data.status ?? ""))) {
        recent.length = 0;
        turnOutputs.length = 0;
        actions[actions.length - 1] = name + ":失败";
        continue;
      }
      // A later read can corroborate an earlier operation. A later write or failure supersedes it.
      if (!READ_ONLY_TOOL_RE.test(part.name) && input.method !== "GET") recent.length = 0;
      if (negative.test(output) || CMD_FAILURE_CI_RE.test(output)) recent.length = 0;
      recent.push(part);
      if (recent.length > 4) recent.shift();
      if (CMD_FAILURE_CI_RE.test(output) || TOOL_FAILED_OUTPUT_RE.test(output)) {
        turnOutputs.length = 0;
      } else if (!mutatingToolName(part.name)) {
        turnOutputs.push(supportOutput(output));
        if (turnOutputs.length > 32) turnOutputs.shift();
      }
      const params = Object.keys(input).filter(k => /^[a-zA-Z_][a-zA-Z_]{1,23}$/.test(k) &&
        !/secret|auth|token|pass|key|cookie|credential/i.test(k) && !redactSecrets(k, patterns).hits).slice(0, 3);
      const method = typeof input.method === "string" && /^(GET|PUT|POST|PATCH|DELETE)$/i.test(input.method) ? input.method : "";
      const signal = negative.test(output) || CMD_FAILURE_CI_RE.test(output) ? "异常" :
        data.success === true || data.affectedRows === 1 || positive.test(output) ? "成功信号" : "";
      const details = [method, params.join(","), signal].filter(Boolean).join(" ");
      if (details) actions[actions.length - 1] += " " + details;
      const keys = Object.keys(input);
      if (!keys.length || keys.some(k => !["boolean","number","string"].includes(typeof input[k]) || input[k] === "")) continue;
      const row = data.data ? object(data.data) : data;
      if (prior && prior.name !== part.name && keys.every(k =>
          Object.hasOwn(prior.input,k) && prior.input[k] === input[k] && row[k] === input[k])) {
        recent.length = 0; // A mismatched readback must never fall back to a generic success.
        const changed = Object.keys(prior.input).filter(k => !Object.hasOwn(input,k));
        if (changed.length && changed.every(k => row[k] === prior.input[k] &&
            !/^(success|status|error|pending|affectedRows|isError)$/i.test(k))) {
          fields = changed.filter(k => /^[a-zA-Z_][\w.-]{1,39}$/.test(k) &&
            !/password|token|secret|credential|api.?key/i.test(k) && !redactSecrets(k,patterns).hits).slice(0,4);
          continue;
        }
      }
      const mutation = /(?:^|[_.-])(set|update|write|save|patch|change|apply|modify|put|edit)(?:[_.-]|$)/i;
      if (((data.success === true && mutation.test(part.name)) || data.affectedRows === 1) &&
          (data.affectedRows === undefined || data.affectedRows === 1) && keys.length >= 2)
        write = { name: part.name, input };
    }
    const text = Array.isArray(message.content)
      ? message.content.filter(p => p.type === "text").map(p => p.text).join(" ") : message.text;
    if (text?.trim()) {
      conclusionText = text;
      negativeTurn = NEGATIVE_TEXT_RE.test(text);
      conclusion = message.id;
    }
  }
  finish();
  return proofs;
}
