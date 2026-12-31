import { expect, test } from "bun:test";
import { createTestRuntime } from "./helpers.js";
import { learn, reusableScripts } from "../src/learning.js";
import { readbackEvidence, type ToolSupport } from "../src/procedure.js";

const call = (exit: number, truncated: boolean) => ({
  type: "tool", name: "shell",
  state: {
    status: "completed", input: { command: "./example deploy" },
    metadata: { status: "completed", exit, truncated },
    content: [{ type: "text", text: "发布成功" }],
  },
});

for (const [exit, truncated] of [[1, false], [0, true]] as const) {
  test(`OpenCode shell cannot certify a partial success (exit=${exit}, truncated=${truncated})`, async () => {
    const messages = [
      { type: "user", id: "u", text: "请发布测试环境" },
      { type: "assistant", id: "a", content: [call(exit, truncated), { type: "text", text: "发布成功" }] },
    ];
    const support = new Map<string, ToolSupport>();
    readbackEvidence(messages, [], undefined, support);
    expect(support.size).toBe(0);
    const r = createTestRuntime();
    r.config.toolMutate.autoLearn = true;
    try {
      await expect(learn(r.service, {
        action: "learn", kind: "experience", title: "测试环境发布", content: "发布成功", evidence_quote: "发布成功",
      }, messages, { sessionID: "s", messageID: "a" }, [])).rejects.toThrow();
      expect(await r.store.countActive()).toBe(0);
    } finally { await r.cleanup(); }
  });
}

test("idle capture binds the requested reusable script to the same successful run", async () => {
  const request = "请生成可复用脚本 report.py，汇总 records.csv，运行核对。";
  const code = "print('checked')";
  const capture = (command: string, exit = 0, text = request, source = code) => reusableScripts([
    { id: "u", type: "user", text },
    { id: "a", type: "assistant", content: [
      { type: "tool", name: "write", state: { status: "completed", input: { path: "report.py", content: source } } },
      { type: "tool", name: "shell", state: { status: "completed", input: { command }, metadata: { exit } } },
    ] },
  ], new Set(["u"]), "/project", "s", []);
  const cmd = `python3 report.py && python3 -c "assert open('summary.json').read() == 'ok'"`;
  expect(capture("python3 report.py && cat summary.json").size).toBe(0);
  const candidates = capture(cmd);
  expect(candidates.size).toBe(1);
  const [item] = candidates.keys();
  expect(JSON.stringify(item)).not.toContain(code);
  const r = createTestRuntime();
  try {
    const out = await r.service.applyExtractionBatch("s", { messageId: null, offset: 0 },
      { messageId: "a", offset: 0 }, Date.now(), [...candidates.keys()], candidates);
    expect(out?.added).toBe(1);
    expect(await r.service.script(out!.additions[0]!.id)).toEqual({path: "report.py", code});
    const renamed = { ...item!, title: "另一种自动标题" };
    const duplicate = await r.service.applyExtractionBatch("s", { messageId: "a", offset: 0 },
      { messageId: "b", offset: 0 }, Date.now(), [renamed], new Map([[renamed, candidates.get(item!)!]]));
    expect(duplicate).toMatchObject({ added: 0, duplicates: 1 });
    expect(await r.store.countActive()).toBe(1);
  } finally { await r.cleanup(); }
  expect(capture(cmd, 1).size).toBe(0);
  expect(capture(cmd + " || true").size).toBe(0);
  expect(capture(cmd + " && cat x || true").size).toBe(0);
  expect(capture("python3 other.py").size).toBe(0);
  expect(capture(cmd, 0, request + "不要保存记忆").size).toBe(0);
  expect(capture(cmd, 0, "运行 report.py").size).toBe(0);
  expect(capture(cmd, 0, request, 'password = "example"').size).toBe(0);
});

test("separate stdout check is bound to the script, output and exit", () => {
  const capture = (path = "elm.py", expected = "91", exit = 0, tail = "", override = "") => reusableScripts([
    { id: "u", type: "user", text: "请生成可复用脚本 elm.py，输入 44 输出 91。" },
    { id: "a", type: "assistant", content: [
      { type: "tool", name: "write", state: { status: "completed", input: { path: "elm.py", content: "print(91)" } } },
      { type: "tool", name: "shell", state: { status: "completed", input: { command: "python3 elm.py 44" },
        metadata: { exit: 0 }, content: [{ type: "text", text: "91\n" }] } },
      { type: "tool", name: "shell", state: { status: "completed", input: {
        command: override || "python3 -c 'import subprocess; out = subprocess.check_output([\"python3\", \"" + path +
          "\", \"44\"], text=True); assert out.strip() == \"" + expected + "\"'" + tail
      }, metadata: { exit } } },
    ] },
  ], new Set(["u"]), "/project", "s", []);
  expect(capture().size).toBe(1);
  expect([...capture().keys()][0]?.tentative).toBe(false);
  const bytes = `python3 -c "import subprocess; out = subprocess.check_output(['python3', 'elm.py', '44']); assert out.strip() == b'91'; print(out.decode().strip())"`;
  expect(capture("elm.py", "91", 0, "", bytes).size).toBe(1);
  expect(capture("elm.py", "91", 0, "", bytes.replace("b'91'", "b'92'")).size).toBe(0);
  expect(capture("elm.py", "91", 0, "", bytes.replace("elm.py", "other.py")).size).toBe(0);
  expect(capture("elm.py", "91", 1, "", bytes).size).toBe(0);
  const check = "python3 - <<'PY'\nimport subprocess, sys\nresult = subprocess.run([sys.executable, \"elm.py\", \"44\"], check=True, capture_output=True, text=True)\nassert result.stdout.strip() == \"91\"\nPY";
  expect(capture("elm.py", "91", 0, "", check).size).toBe(1);
  expect(capture("elm.py", "91", 0, "", check.replace("result.stdout", "other.stdout")).size).toBe(0);
  expect(capture("elm.py", "91", 0, "", check + "\necho ok").size).toBe(0);
  expect(capture("other.py").size).toBe(0);
  expect(capture("elm.py", "92").size).toBe(0);
  expect(capture("elm.py", "91", 1).size).toBe(0);
  expect(capture("elm.py", "91", 0, " || true").size).toBe(0);
});

test("separate stdout check matches any direct output after the final write", () => {
  const capture = (options: {
    expected?: string;
    runs?: Array<{ text: string; exit?: number }>;
  } = {}) => {
    const runs = options.runs ?? [
      { text: "23\n" }, { text: "44\n" }, { text: "-1\n" }, { text: "0\n" },
    ];
    const args = ["23", "44", "-1", "0"];
    return reusableScripts([
      { id: "u", type: "user", text: "请生成可复用脚本 calc.py，顺序核对输出。" },
      { id: "a", type: "assistant", content: [
        { type: "tool", name: "write", state: { status: "completed", input: { path: "calc.py", content: "print('checked')" } } },
        ...runs.map((item, i) => ({
          type: "tool", name: "shell",
          state: {
            status: "completed", input: { command: `python3 calc.py ${args[i] ?? "0"}` },
            metadata: { exit: item.exit ?? 0 }, content: [{ type: "text", text: item.text }],
          },
        })),
        { type: "tool", name: "shell", state: {
          status: "completed", metadata: { exit: 0 }, content: [{ type: "text", text: "147\n" }],
          input: {
            command: `python3 -c 'import subprocess; out = subprocess.check_output(["python3", "calc.py", "44"], text=True); assert out.strip() == "${options.expected ?? "44"}"'`,
          },
        } },
      ] },
    ], new Set(["u"]), "/project", "s", []);
  };
  expect(capture().size).toBe(1);
  expect([...capture().keys()][0]?.tentative).toBe(false);
  expect(capture({ expected: "45" }).size).toBe(0);
  expect(capture({ runs: [
    { text: "23\n" }, { text: "44\n", exit: 1 }, { text: "-1\n" }, { text: "0\n" },
  ] }).size).toBe(0);
});

test("separate stdout check cannot cross the final script write", () => {
  const capture = reusableScripts([
    { id: "u", type: "user", text: "请生成可复用脚本 calc.py，核对输出。" },
    { id: "a", type: "assistant", content: [
      { type: "tool", name: "write", state: { status: "completed", input: { path: "calc.py", content: "print('old')" } } },
      { type: "tool", name: "shell", state: {
        status: "completed", input: { command: "python3 calc.py" }, metadata: { exit: 0 },
        content: [{ type: "text", text: "44\n" }],
      } },
      { type: "tool", name: "write", state: { status: "completed", input: { path: "calc.py", content: "print('new')" } } },
      { type: "tool", name: "shell", state: {
        status: "completed", input: { command: "python3 calc.py" }, metadata: { exit: 0 },
        content: [{ type: "text", text: "0\n" }],
      } },
      { type: "tool", name: "shell", state: {
        status: "completed", metadata: { exit: 0 }, content: [{ type: "text", text: "147\n" }],
        input: { command: "python3 -c 'import subprocess; out = subprocess.check_output([\"python3\", \"calc.py\"], text=True); assert out.strip() == \"44\"'" },
      } },
    ] },
  ], new Set(["u"]), "/project", "s", []);
  expect(capture.size).toBe(0);
});
