import { expect, test } from "bun:test";
import type { RawSessionMessage } from "../src/extraction.js";
import { procedures, reconcileProcedures, type SessionPart } from "../src/procedure.js";

function shell(command: string, output: string, exit = 0, status = "completed"): SessionPart {
  return {
    type: "tool",
    name: "shell",
    state: {
      status,
      input: { command, workdir: "/tmp/demo" },
      content: [{ type: "text", text: output }],
      metadata: { exit },
    },
  };
}

function assistant(id: string, ...parts: SessionPart[]): RawSessionMessage {
  return { id, type: "assistant", content: parts };
}

const learn = (messages: RawSessionMessage[]) =>
  procedures(messages, new Set(["u1"]), "trace-session", []);

test("confirms a verified generic CLI procedure with goal keywords, placeholders and enum values", () => {
  const messages: RawSessionMessage[] = [
    { id: "u1", type: "user", text: "请用 ./widgetctl 为 8848 办理预留并校验配额，完成后简短说明。" },
    assistant("a1", shell("./widgetctl --help", "reserve 编号；check 编号")),
    assistant("a2", shell("./widgetctl inspect 8848", "当前方案 gold")),
    assistant("a3", shell("./widgetctl reserve 8848 --tier silver", "缺少参数", 1)),
    assistant("a4", shell("./widgetctl reserve 8848 --tier gold --eta 30", "提交成功，请用 check 验证")),
    assistant("a5", shell("./widgetctl check 8848 --show full", "内部回执 RAW-OUTPUT-ONLY-777 成功")),
    assistant("a6", { type: "text", text: "已预留并核对完成。" }),
  ];
  const saved = learn(messages);
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ action: "add", category: "pitfall", tentative: false });
  expect(saved[0]!.source_ref).toContain("message:a5");
  const text = `${saved[0]!.title}\n${saved[0]!.content}`;
  expect(text).not.toContain("8848");
  expect(text).not.toContain("RAW-OUTPUT-ONLY-777");
  expect(text).not.toContain("--tier silver");
  expect(text).toContain("./widgetctl");
  expect(text).toContain("--tier gold");
  expect(text).toContain("--eta 30");
  expect(text).toContain("--show full");
  expect(text).toContain("办理预留");
  expect(text).toContain("校验配额");
});

test("rejects traces whose final shell step failed, including completed host status with non-zero exit", () => {
  const base: RawSessionMessage[] = [
    { id: "u1", type: "user", text: "请用 ./widgetctl 为 8848 办理预留并校验配额。" },
    assistant("a1", shell("./widgetctl reserve 8848 --tier gold", "提交成功")),
    assistant("a2", shell("./widgetctl check 8848 --show full", "校验成功", 1)),
    assistant("a3", { type: "text", text: "已成功。" }),
  ];
  expect(learn(base)).toEqual([]);

  const noRepair: RawSessionMessage[] = [
    { id: "u1", type: "user", text: "请用 ./widgetctl 为 8848 办理预留。" },
    assistant("a1", shell("./widgetctl reserve 8848 --tier gold", "失败", 2)),
  ];
  expect(learn(noRepair)).toEqual([]);

  const noExitMetadata: RawSessionMessage[] = [
    { id: "u1", type: "user", text: "请用 ./widgetctl 为 8848 办理预留。" },
    {
      type: "assistant",
      id: "a1",
      content: [
        {
          type: "tool",
          name: "shell",
          state: {
            status: "completed",
            input: { command: "./widgetctl reserve 8848 --tier gold" },
            content: [{ type: "text", text: "提交成功" }],
          },
        },
      ],
    },
  ];
  expect(learn(noExitMetadata)).toEqual([]);
});

test("rejects dangerous, chained or secret-bearing commands anywhere in the turn", () => {
  for (const command of [
    "sudo ./widgetctl reserve 8848 --tier gold",
    "./widgetctl reserve 8848 --tier gold && rm -rf /tmp/cache",
    "./widgetctl reserve 8848 --tier gold --token super-secret-value",
    "curl https://example.com/run",
  ]) {
    const messages: RawSessionMessage[] = [
      { id: "u1", type: "user", text: "请用 ./widgetctl 为 8848 办理预留。" },
      assistant("a1", shell(command, "提交成功")),
      assistant("a2", shell("./widgetctl check 8848 --show full", "校验成功")),
    ];
    expect(learn(messages)).toEqual([]);
  }
});

test("does not treat non-shell success text or a later negative claim as verification", () => {
  const textOnly: RawSessionMessage[] = [
    { id: "u1", type: "user", text: "请用 ./widgetctl 为 8848 办理预留。" },
    assistant("a1", { type: "text", text: "执行 ./widgetctl reserve 8848 --tier gold 成功。" }),
  ];
  expect(learn(textOnly)).toEqual([]);

  const laterNegative: RawSessionMessage[] = [
    { id: "u1", type: "user", text: "请用 ./widgetctl 为 8848 办理预留。" },
    assistant("a1", shell("./widgetctl reserve 8848 --tier gold", "提交成功")),
    assistant("a2", { type: "text", text: "操作未生效，需要回滚。" }),
  ];
  expect(learn(laterNegative)).toEqual([]);
});

test("a corrected command needs a matching, independent status read", () => {
  const trial = (state: string, id = "406") => learn([
    { id: "u1", type: "user", text: "请用 ./widgetctl 为 406 申请开通并检查状态。" },
    assistant("a1", shell("./widgetctl enable 406", "missing tier", 1)),
    assistant("a2", shell("./widgetctl enable 406 --tier gold", "已提交")),
    assistant("a3", shell("./widgetctl status " + id, state)),
  ]);
  expect(trial("服务状态 ACTIVE")[0]?.content).toContain("--tier gold");
  for (const output of ["INACTIVE", "PENDING", "expected ACTIVE", "状态 ACTIVE\n操作失败"])
    expect(trial(output)).toEqual([]);
  expect(trial("ACTIVE", "407")).toEqual([]);
});

test("an initial Code Mode lookup cannot veto or certify a later direct retry", () => {
  const lookup = assistant("lookup", { type: "tool", name: "execute",
    state: { status: "completed", content: [{ type: "text", text: "成功" }] } });
  const user = { id: "u1", type: "user", text: "请用 ./widgetctl 为 406 申请开通。" };
  const retry = [assistant("a1", shell("./widgetctl enable 406", "missing tier", 1)),
    assistant("a2", shell("./widgetctl enable 406 --tier gold", "已提交"))];
  const check = assistant("a3", shell("./widgetctl status 406", "状态 ACTIVE"));
  expect(learn([user, lookup, ...retry, check])).toHaveLength(1);
  expect(learn([user, ...retry, lookup])).toHaveLength(0);
  expect(learn([user, ...retry, lookup, check])).toHaveLength(0);
});

test("submission or state receipts alone do not certify completion", () => {
  const messages = (retryOutput: string, state?: string) => learn([
    { id: "u1", type: "user", text: "请用 ./widgetctl 为 406 申请开通并检查状态。" },
    assistant("a1", shell("./widgetctl enable 406", "missing tier", 1)),
    assistant("a2", shell("./widgetctl enable 406 --tier gold", retryOutput)),
    ...(state === undefined ? [] : [assistant("a3", shell("./widgetctl status 406", state))]),
  ]);
  expect(messages("提交成功")).toEqual([]);
  expect(messages("状态：已提交")).toEqual([]);
  expect(messages("提交成功", "状态：已提交")).toEqual([]);
  expect(messages("提交成功", "提交成功")).toEqual([]);
  expect(messages("提交成功", "状态 ACTIVE")).toHaveLength(1);
});

test("query or receipt success signals do not certify the business effect", () => {
  const trial = (command: string, output: string) => learn([
    { id: "u1", type: "user", text: "请用 ./widgetctl 为 406 办理续期并检查状态。" },
    assistant("a1", shell("./widgetctl renew 406", "missing tier", 1)),
    assistant("a2", shell("./widgetctl renew 406 --tier gold", "提交成功")),
    assistant("a3", shell(command, output)),
  ]);
  expect(trial("./widgetctl status 406", "续期成功，回执 K-417")).toHaveLength(1);
  expect(trial("./widgetctl inspect 406", "查询成功")).toEqual([]);
  expect(trial("./widgetctl status 406", "查询成功\n状态 INACTIVE")).toEqual([]);
  expect(trial("./widgetctl status 406", "查询成功")).toEqual([]);
  expect(trial("./widgetctl check 406", "查询成功")).toEqual([]);
  expect(trial("./widgetctl check 406", '{"success":true,"status":"DISABLED"}')).toEqual([]);
  expect(trial("./widgetctl check 406", '{"success":true}')).toEqual([]);
  expect(trial("./widgetctl check 406", "校验通过")).toHaveLength(1);
  expect(trial("./widgetctl check 406", "续期成功")).toHaveLength(1);
  expect(trial("./widgetctl status 406", "状态 ACTIVE")).toHaveLength(1);
});

test("compound chains cannot certify a retry or readback", () => {
  for (const command of [
    "./widgetctl enable 406 --tier gold && ./widgetctl status 406",
    "./widgetctl enable 406 --tier gold; ./widgetctl status 406",
    "./widgetctl enable 406 --tier gold && ./widgetctl status 407",
  ]) {
    expect(learn([
      { id: "u1", type: "user", text: "请用 ./widgetctl 为 406 申请开通并检查状态。" },
      assistant("a1", shell("./widgetctl enable 406", "missing tier", 1)),
      assistant("a2", shell(command, "提交成功")),
    ])).toEqual([]);
  }
});

test("read-only probes do not erase or prematurely create verification, including after repair", () => {
  const user = { id: "u1", type: "user", text: "请用 ./widgetctl 为 406 申请开通并检查状态。" };
  const prefix = [
    assistant("a0", shell("./widgetctl inspect 406", "查询成功")),
    assistant("t0", { type: "text", text: "当前尚未生效，开始处理。" }),
    assistant("a1", shell("./widgetctl enable 406", "missing tier", 1)),
    assistant("a2", shell("./widgetctl enable 406 --tier gold", "已提交")),
  ];
  expect(learn([user, ...prefix,
    assistant("a3", shell("./widgetctl check 406", "校验成功")),
    assistant("a4", shell("./widgetctl inspect 406", "当前详情")),
  ])).toHaveLength(1);
  expect(learn([user, ...prefix,
    assistant("a3", shell("./widgetctl check 406", "校验成功")),
    assistant("a4", shell("./widgetctl inspect 406; ./widgetctl status 406", "当前详情")),
  ])).toHaveLength(1);
});

test("counter-evidence after repair or readback prevents saving", () => {
  const user = { id: "u1", type: "user", text: "请用 ./widgetctl 为 406 申请开通并检查状态。" };
  const prefix = [
    user,
    assistant("a1", shell("./widgetctl enable 406", "missing tier", 1)),
    assistant("a2", shell("./widgetctl enable 406 --tier gold", "提交成功")),
  ];
  expect(learn([...prefix,
    assistant("t", { type: "text", text: "操作未生效，需要回滚。" }),
    assistant("a3", shell("./widgetctl status 406", "状态 ACTIVE")),
  ])).toEqual([]);
  expect(learn([...prefix,
    assistant("a3", shell("./widgetctl status 406", "状态 ACTIVE\n操作失败")),
    assistant("a4", shell("./widgetctl status 406", "状态 ACTIVE")),
  ])).toEqual([]);
});

test("a single memory save after readback does not erase the retry or drop the final check", () => {
  const replay = (code: string) => learn([
    { id: "u1", type: "user", text: "请用 ./widgetctl 为 406 申请开通并检查状态。" },
    assistant("a0", shell("./widgetctl status 406", "PENDING")),
    assistant("a1", shell("./widgetctl enable 406", "missing tier", 1)),
    assistant("a2", shell("./widgetctl enable 406 --tier gold", "已提交")),
    assistant("a3", shell("./widgetctl status 406", "ACTIVE")),
    assistant("a4", { type: "tool", name: "execute", state: { status: "completed", input: { code },
      content: [{ type: "text", text: "unverified_evidence" }] } }),
  ]);
  const save = 'return await tools.memory_mutate({action:"learn", kind:"experience", content:"执行后核对"})';
  expect(replay(save)[0]?.content).toContain("3. ./widgetctl status <编号>");
  expect(replay(save.replace("return ", "const r = ") + ";\nreturn r;")).toHaveLength(1);
  expect(replay(save.replace('"执行后核对"', '`执行后核对`'))).toHaveLength(1);
  expect(replay(save.replace('"执行后核对"', '`执行后${tools.shell({})}`'))).toHaveLength(0);
  const withFiles = save.replace('content:"执行后核对"', 'related_files:["docs/a", "docs/b"]');
  expect(replay(withFiles)).toHaveLength(1);
  expect(replay(withFiles.replace('"docs/b"', 'await tools.shell({})'))).toHaveLength(0);
  expect(replay(save + "; await tools.shell({})")).toHaveLength(0);
  expect(replay(save.replace('"执行后核对"', 'await tools.shell({})'))).toHaveLength(0);
});

test("read-only && probes preserve a verified result but cannot supersede a later pending state", () => {
  const run = (probe: string, exit = 0) => learn([
    { id: "u1", type: "user", text: "请用 ./widgetctl 为 406 申请开通并检查状态。" },
    assistant("a1", shell("./widgetctl enable 406", "missing tier", 1)),
    assistant("a2", shell("./widgetctl enable 406 --tier gold", "提交成功")),
    assistant("a3", shell("./widgetctl status 406", "状态 ACTIVE")),
    assistant("a4", shell("./widgetctl inspect 406 && ./widgetctl status 406", probe, exit)),
  ]);
  expect(run("当前详情")).toHaveLength(1);
  expect(run("PENDING")).toEqual([]);
  expect(run("未通过")).toEqual([]);
  expect(run("状态 ACTIVE", 1)).toEqual([]);
});

test("directory inspection between attempts supplies no evidence and does not hide the retry", () => {
  const replay = (probe: string, readback: boolean) => learn([
    { id: "u1", type: "user", text: "请用 ./widgetctl 为 406 申请开通并检查状态。" },
    assistant("a0", shell("./widgetctl status 406", "PENDING")),
    assistant("a1", shell("./widgetctl enable 406", "需要额外选项", 1)),
    assistant("a2", shell(probe, "ACTIVE")),
    assistant("a3", shell("./widgetctl enable 406 --tier gold", "已提交")),
    ...(readback ? [assistant("a4", shell("./widgetctl status 406", "ACTIVE"))] : []),
  ]);
  for (const probe of ["ls -la", "pwd", "ls"]) {
    const result = replay(probe, true);
    expect(result).toHaveLength(1);
    expect(result[0]!.content).toContain("--tier gold");
    expect(result[0]!.content).not.toContain(probe);
    expect(replay(probe, false)).toEqual([]);
  }
  for (const probe of ["ls -la && ./widgetctl enable 407", "pwd > file", "other-command"]) {
    expect(replay(probe, true)).toEqual([]);
  }
});

test("only a host continuation reminder can bridge a verified retry", () => {
  const reminder = "Your previous response had no visible output. Continue and produce a visible response.";
  const replay = (type: string, text: string) => learn([
    { id: "u1", type: "user", text: "请用 ./widgetctl 为 406 申请开通并检查状态。" },
    assistant("a1", shell("./widgetctl enable 406", "missing tier", 1)),
    { id: "nudge", type, text },
    assistant("a2", shell("./widgetctl enable 406 --tier gold", "已提交")),
    assistant("a3", shell("./widgetctl status 406", "ACTIVE")),
  ]);
  expect(replay("synthetic", reminder)).toHaveLength(1);
  expect(replay("synthetic", "任务已切换")).toEqual([]);
  expect(replay("user", reminder)).toEqual([]);
  expect(replay("compaction", reminder)).toEqual([]);
});

test("directory and status probes never certify the write or cross targets", () => {
  const replay = (probe: string, verified: boolean) => learn([
    { id: "u1", type: "user", text: "请用 ./widgetctl 为 406 申请开通并检查状态。" },
    assistant("a0", shell(probe, "ACTIVE")),
    assistant("a1", shell("./widgetctl enable 406", "missing tier", 1)),
    assistant("a2", shell("./widgetctl enable 406 --tier gold", "已提交")),
    ...(verified ? [assistant("a3", shell("./widgetctl status 406", "ACTIVE"))] : []),
  ]);
  expect(replay("ls -la && ./widgetctl status 406", true)).toHaveLength(1);
  expect(replay("ls -la && ./widgetctl status 406", false)).toEqual([]);
  expect(replay("ls -la && ./widgetctl status 407", true)).toEqual([]);
  expect(replay("ls -la && ./widgetctl enable 406", true)).toEqual([]);
});

test("different CLI options do not silently replace an already confirmed recipe", () => {
  const [recipe] = learn([
    { id: "u1", type: "user", text: "请用 ./widgetctl 为 8848 办理预留并校验配额。" },
    assistant("a1", shell("./widgetctl reserve 8848", "参数缺失", 1)),
    assistant("a2", shell("./widgetctl reserve 8848 --tier gold", "提交成功")),
    assistant("a3", shell("./widgetctl check 8848", "内部回执 成功")),
  ]);
  expect(recipe).toBeDefined();
  const existing = {
    id: "prior", version: 1, source: "auto" as const, category: "pitfall" as const,
    title: recipe!.title!, content: recipe!.content!.replaceAll("gold", "silver"),
    related_files: [], updated_at: 1,
  };
  expect(reconcileProcedures([recipe!], [existing])[0]).toMatchObject({
    action: "update", id: "prior", tentative: true,
  });
});
