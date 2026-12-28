import { expect, test } from "bun:test";
import type { RawSessionMessage } from "../src/extraction.js";
import { procedures, type SessionPart } from "../src/procedure.js";

type HostPart = SessionPart & {
  state: NonNullable<SessionPart["state"]> & { metadata?: { exit?: number } };
};

function shell(command: string, text: string, exit = 0): HostPart {
  return {
    type: "tool",
    name: "shell",
    state: {
      status: "completed",
      input: { command, workdir: "/tmp/demo-project" },
      content: [{ type: "text", text: exit === 0 ? text : `${text}\nExit code: ${exit}` }],
      metadata: { exit },
    },
  };
}

function step(id: string, ...parts: SessionPart[]): RawSessionMessage {
  return { id, type: "assistant", content: parts };
}

function trace(
  options: { renewCommand?: string; renewExit?: number; verifyExit?: number } = {},
): RawSessionMessage[] {
  const { renewCommand = "./democli renew 417 --mode safe --proof alpha-9", renewExit = 0, verifyExit = 0 } =
    options;
  return [
    { id: "u1", type: "user", text: "请用 ./democli 为 417 办理续期并核对结果，完成后简短说明。" },
    step("a1", shell("./democli --help", "democli inspect 编号；democli renew 编号；democli status 编号")),
    step("a2", shell("./democli inspect 417", "当前版本 V2，执行 renew 编号 --mode safe")),
    step("a3", shell("./democli renew 417 --mode safe", "需要补充 --proof alpha-9", 1)),
    step("a4", shell(renewCommand, "提交成功，请用 status 编号 --view log 验证", renewExit)),
    ...(renewExit === 0
      ? [step("a5", shell("./democli status 417 --view log", "续期成功，回执 K-417", verifyExit))]
      : []),
    step("a6", { type: "text", text: "已续期，回执 K-417。" }),
  ];
}

const learn = (messages: RawSessionMessage[]) => procedures(messages, new Set(["u1"]), "s1", []);

test("captures a reusable procedure with key parameters without extra user confirmation or verbose final text", () => {
  const saved = learn(trace());
  expect(saved.length).toBeGreaterThan(0);
  expect(saved[0]).toMatchObject({ action: "add", category: "pitfall", tentative: false });
  const text = saved.map((item) => `${item.title}\n${item.content}`).join("\n");
  expect(text).not.toContain("417");
  for (const key of ["./democli", "--mode safe", "--proof alpha-9", "--view log"]) {
    expect(text).toContain(key);
  }
});

test("never saves procedures backed by a non-zero exit code", () => {
  expect(learn(trace({ renewExit: 1 }))).toEqual([]);
  expect(learn(trace({ verifyExit: 1 }))).toEqual([]);
});

test("never saves procedures containing dangerous commands", () => {
  for (const command of [
    "./democli renew 417 --mode safe --proof alpha-9 && rm -rf /tmp/demo-cache",
    "sudo ./democli renew 417 --mode safe --proof alpha-9",
  ]) {
    expect(learn(trace({ renewCommand: command }))).toEqual([]);
  }
});

test("a prior failure is never enough to learn across unrelated targets, opt-outs, or ordinary reads", () => {
  expect(learn(trace({renewCommand: "./democli renew 928 --mode safe --proof alpha-9"}))).toEqual([]);
  const optedOut = trace();
  optedOut[0]!.text += " 不要记录这次操作。";
  expect(learn(optedOut)).toEqual([]);
  expect(learn([
    { id: "u1", type: "user", text: "请用 democli 核对 417" },
    step("a1", shell("./democli inspect 417", "查询成功")),
    step("a2", shell("./democli check 417", "验证通过")),
  ])).toEqual([]);
});

test("a shell trailer reporting the underlying exit is not proof that a failed repair worked", () => {
  const msg = trace();
  msg[4] = step("a4", shell('./democli renew 417 --mode safe --proof alpha-9; echo "exit=$?"', "提交成功\nexit=1"));
  expect(learn(msg)).toEqual([]);
  msg[4] = step("a4", shell('./democli renew 417 --mode safe --proof alpha-9; echo "exit=$?"', "提交成功\nexit=0"));
  expect(learn(msg)).toHaveLength(1);
});
