import type { RawSessionMessage } from "./extraction.js";
import { sessionSourceRef } from "./evidence.js";
import { MAX_CONTENT_CHARS, type AutoMutation, type MemoryHit } from "./memory-service.js";
import { redactSecrets } from "./secrets.js";

export interface SessionPart {
  type?: string;
  text?: string;
  name?: string;
  state?: {
    status?: string;
    input?: unknown;
    content?: Array<{ type?: string; text?: string }>;
  };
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

function observed(turn: RawSessionMessage[], patterns: string[]) {
  const steps: string[] = [];
  let saved = false;
  let lastUrl = "";
  let snapshot = "";
  let savedUrl = "";
  let enabled = true;
  let field = "";
  let browser = "";
  let refreshed = false;
  let proof: { title: string; content: string; message: RawSessionMessage } | undefined;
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
        if (browser || config) return;
        continue;
      }
      const output = result(part);
      const ok =
        part.state?.status === "completed" &&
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
  function finish() {
    if (!turn?.length) return;
    const proof = observed(turn, patterns);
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
      related_files: [],
      source_ref: sessionSourceRef(sessionID, proof.message.id),
      evidence_at: proof.message.time?.created,
      tentative: false,
    });
  }
  for (const m of messages) {
    if (m.type === "user" || m.type === "compaction" || m.type === "synthetic") {
      if (m.type === "user" && /未生效|没生效|没成功|操作失败|还是不行|配置错了/.test(m.text ?? ""))
        turn = undefined;
      finish();
      turn = m.type === "user" && userIds.has(m.id) ? [] : undefined;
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
      same[0]!.content.includes("\n验证：刷新后确认「") &&
      item.content.includes("\n验证：刷新后确认「")
    )
      result.push({ ...item, action: "update", id: same[0]!.id, version: same[0]!.version });
  }
  return result;
}
