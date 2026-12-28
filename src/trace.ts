import type { RawSessionMessage } from "./extraction.js";
import { redactSecrets } from "./secrets.js";

const sensitive = /密码|密钥|凭证|账号|口令|验证码|token|secret|cookie|auth|password|passwd|api[_-]?key|bearer|private|credential/i;
const unsafe = /\b(?:sudo|rm|rmdir|dd|mkfs|shutdown|reboot|kill|chmod|chown|curl|wget|ssh|scp|eval|delete|destroy|drop|purge|reset|push|publish)\b/i;
// Counter-evidence, not merely a non-terminal state such as pending/submitted.
const negative = /未生效|没生效|未成功|不成功|没成功|失败|未通过|未验证|已回滚|无法验证|待审批|未激活|未启用|已停用|已禁用|not applied|\b(?:error|failed|failure|denied|unsuccessful|inactive|disabled|deactivated|suspended)\b|"success"\s*:\s*false|"isError"\s*:\s*true|\bnot\s+(?:applied|verified|successful)\b/i;
const incomplete = /已提交|提交成功|提交中|待提交|已受理|受理成功|受理中|待处理|待验证|待生效|排队中|尚未|未完成|pending|submitted|queued|processing|accepted|处理中/i;
const unsettled = /尚未|未完成|还没|待处理|待审批|待验证|待生效/i;
const positive = /成功|(?:校验|验证)通过|已生效|已完成|已通过|\b(?:verified|passed)\b/i;
// Query/receipt signals only prove the request ran, not that the business effect exists.
const requestSignal = /(?:查询|请求|调用|提交|受理|接口)(?:成功|完成)|(?:query|request|call|lookup|fetch|submit|submission|api)\s*[:=]?\s*(?:success|succeeded|successful|ok|completed)\b|["']?(?:success|ok)["']?\s*[:=]\s*true\b/i;
const readOnlyAction = /^(?:inspect|diagnose|show|get|list|verify|status|check|read|query|describe)$/i;
const directoryProbe = /^(?:pwd|ls(?: +-[alhA]+)?)$/;
const commandPattern = /^(?:\.\/)?([a-zA-Z][\w-]{1,31})\s+([a-zA-Z][\w-]{1,24})\s+(\d+)((?: +(?:--?[a-zA-Z][\w-]{0,22}|[a-zA-Z][\w-]{0,19}|\d{1,3}))*)$/;

// A single memory call with literal arguments is bookkeeping, even if saving was rejected.
// Do not accept arbitrary Code Mode programs or use their output as proof.
function memoryOnly(input: unknown) {
  const code = (input as {code?: unknown} | undefined)?.code;
  if (typeof code !== "string" || code.length > 4096) return false;
  if (code.includes('${')) return false;
  const shape = code.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, '""');
  const direct = shape.trim().replace(/^const\s+(\w+)\s*=\s*(await\s+tools\.[^;]+);\s*return\s+\1;?$/, "$2");
  // Quoted strings have been reduced to "". A literal string list (e.g.
  // related_files) cannot run another tool. Never discard expressions.
  const literal = direct.replace(/:\s*\[\s*(?:""(?:\s*,\s*"")*\s*,?\s*)?\]/g, ':""');
  return /^(?:return\s+)?(?:await\s+)?tools\.memory_(?:search|mutate)\(\s*\{\s*(?:(?:\w+|"")\s*:\s*(?:""|\d+|true|false|null)\s*(?:,\s*|(?=\})))+\}\s*\);?$/.test(literal);
}

// Only a separate read-only readback after a repaired operation can establish
// completion. Status/query output or a mere submission receipt is not enough.
function readbackAccepted(action: string, output: string) {
  const trimmed = output.trim();
  if (!trimmed || negative.test(trimmed) || incomplete.test(trimmed) || requestSignal.test(trimmed)) return false;
  if (/^status$/i.test(action) && /^(?:[\p{L}]{0,20}状态[：: ]+|status[=: ]+)?(?:ACTIVE|ENABLED|COMPLETED|DONE)$/iu.test(trimmed)) return true;
  return positive.test(trimmed);
}

// Only retain a bounded recipe, never terminal output or a partial sequence.
// A tool finishing successfully is not sufficient evidence of task success.
export function traceProcedure(turn: RawSessionMessage[], goal: string, patterns: string[]) {
  if (!goal || /不.*(?:保存|记录|记住|记忆)|只读|do not|don't|never/i.test(goal) ||
      sensitive.test(goal) || redactSecrets(goal, patterns).hits) return;
  const steps: string[] = [];
  const failedActions = new Map<string, string>();
  let pitfall = "";
  let target = "", tool = "", repaired = "", verified: RawSessionMessage | undefined;
  let contradicted = false;
  for (const message of turn) {
    if (message.error) return;
    for (const part of message.content ?? []) {
      if (part.type === "text" && repaired && (negative.test(part.text ?? "") || unsettled.test(part.text ?? ""))) return;
      if (part.type !== "tool" || !part.name || /^memory_/.test(part.name)) continue;
      // Code Mode can wrap a lookup before the first direct command. Never
      // count wrapper output as evidence or bridge it across a command sequence.
      if (part.name === "execute" && part.state?.status === "completed" &&
          (!tool || memoryOnly(part.state.input))) continue;
      if (!/^(?:bash|shell|exec|run_command)$/i.test(part.name)) {
        if (!/^(?:read|glob|grep)$/.test(part.name)) return;
        continue;
      }
      const state = part.state;
      const input = state?.input as {command?: unknown; cmd?: unknown} | undefined;
      const raw = input?.command ?? input?.cmd;
      if (typeof raw !== "string" || sensitive.test(raw) || unsafe.test(raw) ||
          redactSecrets(raw, patterns).hits || state?.metadata?.truncated) return;
      let exit = state?.metadata?.exit;
      if (typeof exit !== "number" || state?.status !== "completed") return;
      let output = state.content?.map(p => p.text ?? "").join("\n") ?? "";
      // In "cmd; echo exit=$?" the host reports echo's exit, not cmd's.
      let line = raw.trim();
      const echo = /;\s*echo\s+["']?\(?exit[= ]\$\?\)?["']?$/i;
      if (echo.test(line)) {
        const original = /(?:^|\n)\(?exit[= ](\d+)\)?\s*$/i.exec(output);
        if (!original) return;
        exit = Number(original[1]);
        line = line.replace(echo, "").trim();
        output = output.slice(0, original.index).replace(/\r?\n$/, "");
      }
      const ok = exit === 0;
      if (/[\r\n]/.test(line)) return;
      if (tool && (line === tool || line === "./" + tool)) continue;
      // Compound commands cannot be used as proof: their single exit code and
      // combined output can mask which step succeeded. Only pure read-only
      // same-tool probe chains are tolerated and ignored as evidence.
      if (/[;&|`<>]|\$\(/.test(line)) {
        if (/[|`<>]|\$\(|(?<!&)&(?!&)/.test(line)) return;
        const segments = line.split(/\s*(?:;|&&)\s*/).map(s => s.trim()).filter(Boolean);
        if (segments.length < 2) return;
        const probes = segments.filter(segment => !directoryProbe.test(segment));
        if (!probes.length) return;
        const parsed = probes.map(segment => commandPattern.exec(segment));
        if (parsed.some((match, index) =>
          !match || /\s(?:--help|-h|help|--version)$/.test(probes[index]!) ||
          !readOnlyAction.test(match[2] ?? ""))) return;
        const [, bin = "", , id = ""] = parsed[0]!;
        if (parsed.some(match => match![1] !== bin || match![3] !== id)) return;
        if (!goal.toLowerCase().includes(bin.toLowerCase()) || !goal.match(/\d+/g)?.includes(id)) return;
        if (target && (target !== id || tool !== bin)) return;
        target = id;
        tool = bin;
        if (repaired && negative.test(output)) contradicted = true;
        if (!ok || contradicted || incomplete.test(output)) verified = undefined;
        continue;
      }
      if (/\s(?:--help|-h|help|--version)$/.test(line)) continue;
      // A standalone directory check is not a step or a readback.
      if (ok && directoryProbe.test(line)) continue;
      const match = commandPattern.exec(line);
      if (!match) {
        if (ok && steps.length) return;
        continue;
      }
      const [, bin = "", action = "", id = "", options = ""] = match;
      if (!goal.toLowerCase().includes(bin.toLowerCase()) || !goal.match(/\d+/g)?.includes(id) ||
          (target && (target !== id || tool !== bin))) return;
      target = id;
      tool = bin;
      const readonly = readOnlyAction.test(action);
      const normalized = (line.startsWith("./") ? "./" : "") + bin + " " + action + " <编号>" + options;
      if (!ok) {
        if (repaired) {
          if (!readonly || negative.test(output)) contradicted = true;
          verified = undefined;
        }
        if (!readonly && !failedActions.has(action)) failedActions.set(action, options);
        continue;
      }
      if (!readonly) {
        if (repaired && action !== repaired) return;
        verified = undefined;
        if (negative.test(output)) {
          if (repaired) contradicted = true;
          if (!failedActions.has(action)) failedActions.set(action, options);
          continue;
        }
        const before = failedActions.get(action);
        if (before !== undefined) {
          repaired = action;
          const added = options.split(" ").filter(x => x && !before.split(" ").includes(x));
          const previous = steps.at(-1);
          pitfall = added.length ? action + " 上次重试成功时补了 " + added.join(" ") + "，不要漏掉。"
            : previous ? action + " 曾失败，先完成 " + previous + " 后重试通过。" : "";
        }
        if (steps.at(-1) !== normalized) steps.push(normalized);
        continue;
      }
      if (repaired) {
        if (negative.test(output)) {
          contradicted = true;
          verified = undefined;
        } else if (incomplete.test(output)) {
          verified = undefined;
        } else if (!contradicted && readbackAccepted(action, output)) {
          verified = message;
        }
      }
      if (steps.at(-1) !== normalized) steps.push(normalized);
    }
  }
  if (!verified || !repaired || !pitfall || contradicted || steps.length < 2 || steps.length > 6) return;
  const words = goal.split(/[，。；;!?？\n]/, 2).join(" ").match(/[\p{Script=Han}]{2,18}/gu) ?? [];
  const subject = words.slice(0, 4).join(" ").replace(/请用|简短说明|告诉我结果码/g, "").trim();
  const title = tool + " " + repaired + " " + subject.slice(0, 34);
  const content = "适用：" + tool + "，先核对当前环境和版本，用本次编号替换占位符。\n踩坑：" + pitfall +
    "\n步骤：\n" + steps.map((step, i) => (i + 1) + ". " + step).join("\n") + "\n验证：执行后核对最终业务结果。";
  return { title, content, message: verified, related_files: [] };
}
