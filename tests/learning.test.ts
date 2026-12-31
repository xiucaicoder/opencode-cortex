import { test, expect } from "bun:test";
import type { Context } from "@opencode/plugin/promise/plugin";
import { registerMemoryTools } from "../src/tools.js";
import { createTestRuntime } from "./helpers.js";
import { readbackEvidence, type ToolSupport } from "../src/procedure.js";
import { managerRequest } from "../src/manager.js";
import { runAutoExtraction, type RawSessionMessage } from "../src/extraction.js";
import { ToolReceipts } from "../src/learning.js";

const user = { type: "user", id: "u", text: "请检查测试环境。导出前必须先选择日期范围。" };
const tool = (name: string, input: object, text: string) => ({
  type: "tool", name, state: { status: "completed", input, content: [{type:"text", text}] },
});
const code = 'print("检查通过")';
const filePath = "scripts/check.py";
const write = tool("write", {filePath, content: code}, "written");
const run = tool("bash", {command: "python3 scripts/check.py"}, "检查成功");
const assistant = (...content: object[]) => ({ type: "assistant", id: "a", content });
const experience = {action:"learn", kind:"experience", title:"导出前检查", content:"选择日期范围后执行检查，确认检查成功再导出。", evidence_quote:"检查成功"};
const script = {...experience,kind:"script",script_path:filePath};
async function fixture(messages: RawSessionMessage[], strict = false, autoLearn = true) {
  const r = createTestRuntime();
  r.config.toolMutate.autoLearn = autoLearn;
  const receipts = new ToolReceipts();
  const tools = new Map<string, {execute: (a: object,c: object) => Promise<{content:string}>}>();
  let after: (event: object) => Promise<void>;
  const ctx = {tool:{hook: (name: string, fn: typeof after) => {
    if (name === "execute.after") after = fn;
  }, transform:(fn:Function) => fn({add:(t:any)=>tools.set(t.name,t)})}} as unknown as Context;
  const learned: string[] = [];
  await registerMemoryTools(ctx, r.service, {getMessages:async()=>messages, blockedPatterns:[], onWrite:()=>{},
    onLearn: (_,entry)=>learned.push(entry.id), verifyMutate: strict, receipts});
  async function call(args: object, name = "memory_mutate") {
    return JSON.parse((await tools.get(name)!.execute(args, {sessionID:"s",messageID:"a"})).content);
  }
  async function receipt(fields: object = {}) {
    await after({ sessionID: "s", messageID: "a", codemode: true, tool: "read", status: "completed",
      result: { content: [{ type: "text", text: "检查成功" }] }, ...fields });
  }
  return {...r,call,learned,receipt,receipts};
}

test("background capture uses nested tool evidence without exposing learn or raw payloads", async () => {
  const text = "清算网关必须校验 X-Clearing-Route 请求头才能提交指令。";
  const messages = [
    { ...user, text: "调研清算网关的请求限制，给出可靠的代码结论。" },
    assistant(tool("execute", { code: "return await tools.catalog({})" }, "见附件"), { type: "text", text }),
  ];
  const r = await fixture(messages, false, false);
  try {
    await r.receipt({ tool: "catalog", result: { content: text + "\nPRIVATE_RAW_ONLY" } });
    const result = await runAutoExtraction("s", r.config, {
      service: r.service, receipts: r.receipts, getMessages: async () => messages,
      readPrompt: () => "PROMPT", generate: async prompt => {
        expect(prompt).not.toContain("PRIVATE_RAW_ONLY");
        return JSON.stringify([{ action: "add", kind: "knowledge", category: "domain_rule", title: "清算网关校验",
          content: text, evidence_quote: text, evidence_index: 2, confidence: "tentative" }]);
      },
    });
    expect(result).toMatchObject({ added: 1 });
    expect(await r.store.listActive()).toMatchObject([{ review_note: "tentative", source_ref: "local:assistant" }]);
  } finally { await r.cleanup(); }
});

test("learn records tentative experience immediately, without touching the idle cursor", async () => {
  const r = await fixture([user, assistant(run)]);
  try {
    const saved = await r.call(experience);
    expect(saved).toMatchObject({success:true,tentative:true});
    expect(await r.store.getById(saved.id)).toMatchObject({source:"auto",review_note:"tentative",kind:"experience",title:"导出前检查"});
    expect((await r.store.getSessionState("s")).last_extracted_message_id).toBeNull();
    expect((await r.call(experience)).success).toBe(false);
    expect(r.learned).toEqual([saved.id]);
    expect(await r.store.activityStats()).toMatchObject({learned:1,added:1,successful:0});
  } finally {await r.cleanup();}
});

test("learn accepts knowledge supported by a user statement", async () => {
  const r = await fixture([user]);
  try {
    const saved = await r.call({action:"learn",kind:"knowledge",title:"日期范围",content:"导出前必须先选择日期范围", evidence_quote:"导出前必须先选择日期范围"});
    expect(saved).toMatchObject({success:true,tentative:false});
    expect(await r.store.getById(saved.id)).toMatchObject({category:"domain_rule",review_note:null});
  } finally {await r.cleanup();}
});

test("script snapshot is separate, retrieved on demand, hidden on archive and restored with memory", async () => {
  const r = await fixture([user,assistant(write,run,{type:"tool",name:"execute",state:{status:"running"}})]);
  try {
    const {id} = await r.call(script);
    expect(id).toBeTruthy();
    expect(await r.call({script_id:id},"memory_search")).toEqual({path:filePath,code});
    expect(JSON.stringify(await r.call({query:"检查"},"memory_search"))).not.toContain("print(");
    expect(JSON.parse(await managerRequest(r, JSON.stringify({action:"script",id}))).value.code).toBe(code);
    await r.service.mutate({action:"delete",id,version:1},"human");
    expect((await r.call({script_id:id},"memory_search")).success).toBe(false);
    await r.service.manage("unarchive",id,2);
    expect((await r.call({script_id:id},"memory_search")).code).toBe(code);
  } finally {await r.cleanup();}
});

test("rejects mismatched, secret, stale and unverified scripts and cross-turn evidence", async () => {
  const messages: RawSessionMessage[] = [user];
  const r = await fixture(messages);
  try {
    for (const parts of [[run], [write], [write, run, write], [write,tool("bash",{command:"python another.py"},"检查成功")],
      [write,run,tool("bash",{},"执行失败")], [tool("write",{filePath,content:'token = "example"'}, "written"),run]]) {
      messages.splice(1,Infinity,assistant(...parts));
      expect((await r.call(script)).success).toBe(false);
    }
    messages.splice(1,Infinity,assistant(write,run), {...user,id:"new"});
    messages[1]!.id="old";
    expect((await r.call(script)).success).toBe(false);
    expect(await r.store.countActive()).toBe(0);
  } finally {await r.cleanup();}
});

test("strict and dry-run modes disable proactive writes",async()=>{
  for(const strict of [true,false]){
    const r = await fixture([user,assistant(run)],strict);
    try {
      r.config.autoCaptureDryRun = !strict;
      expect((await r.call(experience)).success).toBe(false);
      expect(await r.store.countActive()).toBe(0);
    } finally {await r.cleanup();}
  }
});

test("background proof survives follow-up read but not a later failure",()=>{
  for(const [output,expected] of [["已核对",true],["执行失败",false]] as const){
    const support = new Map<string,ToolSupport>();
    readbackEvidence([user,assistant(run,tool("read",{},output),{type:"text",text:"选择日期后检查成功"})],[],undefined,support);
    expect(support.has("a")).toBe(expected);
  }
});

test("refuses questions, read-only requests and negative receipts even with cherry-picked quotes", async () => {
  const messages: RawSessionMessage[] = [{ ...user, text: "必须先选择日期范围吗？" }];
  const r = await fixture(messages);
  try {
    const knowledge = { ...experience, kind: "knowledge", evidence_quote: "必须先选择日期范围" };
    expect((await r.call(knowledge)).success).toBe(false);
    messages.splice(0, Infinity, { ...user, text: "只读分析，不要保存" }, assistant(run));
    expect((await r.call(experience)).success).toBe(false);
    messages.splice(0, Infinity, user, assistant(tool("shell", {}, "检查成功，已回滚")));
    expect((await r.call(experience)).success).toBe(false);
    expect(await r.store.countActive()).toBe(0);
  } finally { await r.cleanup(); }
});

test("a verified script can coexist with similar experience and keeps its attachment after rename", async () => {
  const r = await fixture([user, assistant(write, run)]);
  try {
    expect((await r.call(experience)).success).toBe(true);
    const { id } = await r.call(script);
    expect(await r.store.getById(id)).toMatchObject({ kind: "script", title: script.title });
    await r.service.mutate({ action: "update", id, version: 1, title: "改名后", category: "pitfall", content: script.content }, "human");
    expect((await r.store.getById(id))?.kind).toBe("script");
    expect((await r.service.script(id)).code).toBe(code);
    expect((await r.store.listActiveTitles(10)).map(m => m.kind).sort()).toEqual(["experience", "script"]);
  } finally { await r.cleanup(); }
});

test("learn sees completed nested tool results while the calling execute is still running", async () => {
  const wrapper = { type: "tool", name: "execute", state: {
    status: "running", input: { code: "await tools.read({}); await tools.memory_mutate({})" },
  } };
  const r = await fixture([user, assistant(wrapper)]);
  try {
    await r.receipt();
    expect(await r.call(experience)).toMatchObject({ success: true, tentative: true });
    expect((await r.store.listActive())[0]?.source_ref).toBe("opencode-session:s/message:a");
  } finally { await r.cleanup(); }
});

test("wrapper code, printed text, memory tools and other messages cannot certify learn", async () => {
  const wrapper = tool("execute", { code: 'console.log("检查成功")' }, "检查成功");
  const r = await fixture([user, assistant(wrapper)]);
  try {
    await r.receipt({ sessionID: "other" });
    await r.receipt({ messageID: "earlier" });
    await r.receipt({ tool: "memory_search" });
    await r.receipt({ tool: "memory_mutate" });
    await r.receipt({ codemode: false });
    expect((await r.call(experience)).success).toBe(false);
    await r.receipt({ status: "error" });
    expect((await r.call(experience)).success).toBe(false);
    await r.receipt();
    await r.receipt({ tool: "shell", status: "error" });
    expect((await r.call(experience)).success).toBe(false);
    expect(await r.store.countActive()).toBe(0);
  } finally { await r.cleanup(); }
});

test("a paraphrase with complete evidence stores the scoped original, not model additions", async () => {
  const quote = "青松商城测试环境结算走渠道 HX427，退款冻结 13 个自然日。";
  const r = await fixture([{...user,text:quote+"列出验收要点。"}]);
  try {
    const saved = await r.call({action:"learn",kind:"knowledge",title:"青松商城退款",
      content:"青松商城测试环境结算走渠道 HX427；退款冻结 13 个自然日，自动通知客服。", evidence_quote:quote});
    expect(saved).toMatchObject({success:true,tentative:false});
    expect(await r.store.getById(saved.id)).toMatchObject({content:quote,review_note:null});
  } finally {await r.cleanup();}
});

test("a caller cannot promote a quote stripped of its environment", async () => {
  const r = await fixture([{...user,text:"仅测试环境，导出前必须先选择日期范围。"}]);
  try {
    const saved = await r.call({action:"learn",kind:"knowledge",title:"日期范围",tentative:false,
      content:"导出前必须先选择日期范围",evidence_quote:"导出前必须先选择日期范围"});
    expect(saved).toMatchObject({success:true,tentative:true});
    expect((await r.store.getById(saved.id))?.review_note).toBe("tentative");
  } finally {await r.cleanup();}
});

function shell(command:string, text:string, exit=0) {
  const part=tool("shell",{command},text);
  return {...part,state:{...part.state,metadata:{exit}}};
}

test("active learning uses the verified operation, not the model's unrelated instructions",async () => {
  const r=await fixture([{...user,text:"请用 ./widgetctl 为 8848 办理预留并校验配额。"},
    assistant(shell("./widgetctl reserve 8848","缺少参数",1),
      shell("./widgetctl reserve 8848 --tier gold","提交成功，请用 check 验证"),
      shell("./widgetctl check 8848","内部回执 成功"))]);
  try {
    const saved=await r.call({...experience,content:"未经验证的其他指令",evidence_quote:"内部回执 成功"});
    expect(saved).toMatchObject({success:true,tentative:false});
    const record=await r.store.getById(saved.id);
    expect(record?.content).toContain("--tier gold");
    expect(record?.content).not.toContain("未经验证");
    expect(record?.review_note).toBeNull();
  } finally {await r.cleanup();}
});

test("only an independent output assertion confirms an actively learned script",async () => {
  const r=await fixture([user,assistant(tool("write",{path:"calc.py",content:"print(91)"},"written"),
    shell("python3 calc.py 44","91"),
    shell(`python3 -c 'import subprocess; out = subprocess.check_output(["python3", "calc.py", "44"], text=True); assert out.strip() == "91"'`,""))]);
  try {
    const saved=await r.call({...script,script_path:"calc.py",evidence_quote:"91"});
    expect(saved).toMatchObject({success:true,tentative:false});
    expect(await r.store.getById(saved.id)).toMatchObject({kind:"script",review_note:null});
  } finally {await r.cleanup();}
});
