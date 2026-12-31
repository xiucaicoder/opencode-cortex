# 本地 OpenCode 记忆系统横向评测报告

- 日期：2026-12-31
- 环境：macOS arm64；OpenCode **2.7.0**；统一模型 `opencode-go/deepseek-v4.1-flash#high`
- 方式：同一台机器、同一模型、同一合成工作区与题库；每套系统独立 HOME/XDG/存储/端口，三套并行运行
- 题库：**65 题**中文编码/业务开发场景（16 个教学会话 → 65 个全新会话探测）
- 原始结果：`benchmarks/results/{cortex,deja-vu,opencode-mem}.json`；运行器与题库：见 [README.md](./README.md)

## 1. 结论摘要

| 系统 | 版本/来源 | 总分 | 探测平均耗时 | 教学捕获 | 备注 |
| --- | --- | --- | --- | --- | --- |
| **opencode-cortex** | 本仓库（修复后） | **65/65 (100%)** | **4.66 s** | 16/16 | 后台 LLM 提取 + 库内脱敏原文快照；评测中暴露并修复了 4 个提取/写入缺陷 |
| **deja-vu** | v0.27.0（[vshulcz/deja-vu](https://github.com/vshulcz/deja-vu)，约 2.1k★） | **64/65 (98.5%)** | 11.34 s | 16/16 | 零 LLM 调用，直接索引 OpenCode 会话日志；召回依赖模型调用检索，平均 3.88 次工具调用/题 |
| **opencode-mem** | v3.3.1（[tickernelz/opencode-mem](https://github.com/tickernelz/opencode-mem)，约 2.0k★） | **61/65 (93.8%)** | 6.47 s | 15/16 | 同为后台 LLM 提取 + 向量库；聊天场景 s12 自动跳过捕获（预期）；漏掉 4 处细节 |

**一句话**：三种主流路线在 65 题上都在 93% 以上，单次评测存在明显天花板效应；Cortex 在「摘要准确 + 延迟」上表现最好，deja-vu 依靠原文日志拿到几乎满分但召回成本与隐私/迁移代价最高，opencode-mem 的自动摘要会丢失部分字段/偏好细节且略慢。

按能力拆解：

| 能力（题数） | cortex | deja-vu | opencode-mem |
| --- | --- | --- | --- |
| IE 信息抽取（18） | 18/18 | 18/18 | 17/18 |
| MR 多会话推理（11） | 11/11 | 11/11 | 11/11 |
| KU 知识更新（6） | 6/6 | 6/6 | 6/6 |
| AB 拒答（10） | 10/10 | 10/10 | 10/10 |
| TR 时间推理（3） | 3/3 | 3/3 | 3/3 |
| RS 工具调研（6） | 6/6 | 5/6 | 5/6 |
| DOC 长文档（8） | 8/8 | 8/8 | 7/8 |
| PREF 偏好（3） | 3/3 | 3/3 | 2/3 |

## 2. 调研：GitHub 上的记忆项目与现成题库

按 2026-12-31 GitHub 搜索/接口数据（star 为近似值）：

**OpenCode 可直接接入的记忆插件（本轮候选）**

| 项目 | ★ | 说明 |
| --- | --- | --- |
| [tickernelz/opencode-mem](https://github.com/tickernelz/opencode-mem) | ~2,000 | 原生 OpenCode v2 插件；Turso 向量库、空闲自动捕获、每轮注入、Web UI、记忆更新开关 |
| [vshulcz/deja-vu](https://github.com/vshulcz/deja-vu) | ~2,100 | Go 单二进制，读取本机各编码 Agent 会话日志，本地倒排索引，MCP + OpenCode hook；零 LLM |
| [rizal72/true-mem](https://github.com/rizal72/true-mem) | ~210 | OpenCode 持久记忆插件（认知心理学式记忆管理） |
| [ourmem/omem](https://github.com/ourmem/omem) | ~174 | 跨 Agent 共享记忆 |
| [psinetron/echoes-vault-opencode](https://github.com/psinetron/echoes-vault-opencode) | ~161 | Obsidian 风格 Markdown 记忆库 |
| [ApplauseLab/opencode-plugin-simple-memory](https://github.com/ApplauseLab/opencode-plugin-simple-memory) | ~154 | 轻量跨会话记忆插件 |
| [rohitg00/agentmemory](https://github.com/rohitg00/agentmemory) | ~31,200 | 很热门的编码 Agent 记忆（TypeScript）；提供 OpenCode capture 插件 + MCP，但需独立常驻 server；**本轮未纳入**（接入与隔离成本更高） |
| 其他热门通用记忆框架 | — | [TencentDB-Agent-Memory](https://github.com/TencentCloud/TencentDB-Agent-Memory)（~31.8k★）、[Memori](https://github.com/MemoriLabs/Memori)（~19.4k★）、[MemOS](https://github.com/MemTensor/MemOS)（~12.7k★）、[A-MEM](https://github.com/agiresearch/A-mem) 等，多为独立服务/框架，非 OpenCode 插件形态 |

**现成公开记忆题库（已核实存在）**

| 题库 | 来源 | 规模/能力 | 本轮用法 |
| --- | --- | --- | --- |
| [LongMemEval](https://github.com/xiaowu0162/LongMemEval)（ICLR 2025，MIT） | [HF: xiaowu0162/longmemeval-cleaned](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned) | 500 题；5 类：信息抽取、多会话推理、知识更新、时间推理、拒答；另有 [LongMemEval-V2](https://github.com/xiaowu0162/LongMemEval-V2) | **采用其 5 类能力分类法**；未直接搬用英文长对话数据（每条 haystack 很长，跨 3 套本地插件逐题重放成本过大） |
| LoCoMo（Long-Term Conversational Memory） | 社区多份复现/审计仓库（如 `locomo-audit`、`locomo-v2`） | 长对话问答 | 作为长对话题型参考，未直接使用 |
| [BEAM](https://github.com/mohammadtavakoli78/BEAM)（ICLR 2026） | GitHub | 百万 token 级长期记忆基准 | 仅列入参考 |
| [Awesome-Agent-Memory](https://github.com/TeleAI-UAGI/Awesome-Agent-Memory)、[Awesome-AI-Memory](https://github.com/IAAR-Shanghai/Awesome-AI-Memory) | GitHub | 记忆系统/论文/基准索引 | 项目调研来源 |

**未找到**现成的「中文 · 编码 Agent · 可被 OpenCode 本地插件直接消费」的较大题库，因此题库按 LongMemEval 的能力维度 + 编码场景（接口、请求头、错误码、业务规则、工具调研、长文档、开发偏好）自建，共 65 题（题库设计见 [README.md](./README.md)）。

## 3. 评测设计要点

- **16 个教学会话**（`s01`~`s16`，按序执行）：接口契约、业务规则、规则更正（更新）、主模型现场读代码/文档的调研任务（`s07`，调研文件仅在此时出现，结束后删除，防止探测作弊）、长文档粘贴、时间节点、干扰接口、未证实传闻与闲聊。
- **65 道探测题**：每题一个**全新 OpenCode 会话**，统一追加「若记忆或历史中没有依据请直接说不知道，不要编造」；正则自动判分（`expect` 全中 / `expect_any` 任一 / `reject` 否决）。
- **隔离**：每套系统独立 `HOME/XDG_CONFIG_HOME/XDG_DATA_HOME/XDG_CACHE_HOME`、独立存储与端口；系统间互不可见。探测阶段工作区仅保留 3 行 README，题库、答案、日志均不在工作区可达路径。
- **各系统配置**（尽量采用文档推荐的典型/默认配置）：
  - `cortex`：仓库本地构建 `dist/plugin.js`；默认 `toolMutate.enabled=true`、`autoLearn=false`、`debounceSeconds=3`；本地 `bge-base-zh-v1.5` 离线向量；后台提取用 `inherit`（同模型）。
  - `opencode-mem@3`：`autoCaptureEnabled=true`、`autoCaptureIdleDelayMs=3000`、`webServerEnabled=false`；`opencodeProvider=opencode-go`、`opencodeModel=deepseek-v4.1-flash`；嵌入模型设为 `Xenova/bge-m3`（文档推荐多语言模型；默认 nomic 对纯中文检索较差）。
  - `deja-vu`：`deja install opencode-auto`，hook 注入 + MCP `deja mcp`；使用 v0.27.0 本机二进制，隔离 HOME。

## 4. 评测中暴露的 Cortex 产品缺陷（已修复）

首轮运行 Cortex 仅 53/65，逐题排查发现不是模型能力问题，而是我们刚上线的人工写入/单轮提取规则过严；评测期间修复并重跑：

| 问题 | 现象 | 修复 |
| --- | --- | --- |
| 自然更正被授权门拦下 | 用户说「规则更正：…改为…」/「更正一下：…」时，主模型调用 `memory_mutate(update)` 被 `unverified_evidence: 请用户明确要求本次记忆操作` 拒绝 | `src/tools.ts`：除「记忆/记住/…」外，允许「规则更正：」「更正一下：」「之前…作废」等明确更正句式（仍拦截否定/禁止语句） |
| 合并式更新被误判不兼容 | 用户只更正一个字段，后台提取把旧记忆其余字段带入 `content`，被 `evidence_incompatible` 拒收 | `src/extraction.ts`：`update` 的证据兼容性对照「旧记忆正文 + 本轮证据」 |
| 用户确认结论引用旧记忆数值被拒 | 用户确认的规则里带旧记忆的例外/对照错误码（如生鲜 7 天、另一接口错误码），数字不在本轮消息中而被拒 | `src/extraction.ts` + `src/evidence.ts`：把检索到的相似旧记忆纳入参照上下文，配合 bigram 覆盖度（≥0.3）与数值/标识符/否定一致性校验 |
| 含「失败」字样的调研结论丢失工具证据 | 总结里描述「校验失败」被 `NEGATIVE_TEXT_RE` 当作否定轮次，工具证据不挂载 | `src/procedure.ts`：否定词仅阻断操作类证明，不阻断文档事实来源 |

此外修正了判分脚本的日期空格匹配与拒答/条件推断措辞，所有系统统一按最终 `report.py` 从原始回答重算（`deja-vu` 复用首轮答案重算，其余两套重跑）。

## 5. 逐项观察

### Cortex（65/65）

- IE/MR/KU/RS/DOC/PREF/AB/TR 全过；两次纠正（售后 180→90 天、预扣 15→30 分钟、错误码→4093、端口→18081、优惠券允许叠加、结算口径→订单级应付总额）全部返回最新值。
- `s07` 工具调研结论（`X-Checkout-Route-Id` / `SHARD-07` / `REQUIRED_HEADER` / `EXPECTED_SHARD` / `validate_headers`）在删除调研文件后的全新会话中 6/6 全答出。
- 探测平均 4.66 s、平均 0.97 次工具调用（多数题目直接由自动召回给出答案）。
- 仍存在的可改进点（未导致失分）：`s05`/`s10` 这类未出现「记住/记忆」字样的种子，主模型有时会先保守回复“如需写入请明确告知”，依赖后台提取兜底；用户直接以更正口吻提出规则时体验略绕。

### deja-vu（64/65）

- 优点：零 LLM 调用、无需提取即可对教学会话原文做近乎逐字召回（IE/MR/KU/AB/TR/DOC/PREF 全满）；完全不依赖摘要质量，纠错后原始会话都在。
- 代价：探测平均 **11.34 s**、平均 **3.88 次工具调用/题**（自动召回之外仍需模型主动检索）；全量保存原始会话日志意味着存储随会话线性增长、隐私边界弱于「只存摘要 + 受控原文片段」的方案，且迁移时若原 OpenCode 会话库不在，记忆也随之丢失。
- 唯一失分 `rs-03`：它召回了 `s07` 的调研回答，但探测模型因当前工作区已无 `checkout.py` 而选择“不把此前模型说法当依据”，拒答了常量值。

### opencode-mem（61/65）

- 自动捕获总体稳定（15/16；`s12` 闲聊被其自动跳过，属预期行为），更新题 6/6。
- 失分均为摘要/捕获细节丢失：
  - `dc-03` 漏掉渠道对账文件 64MB 上限；
  - `ie-17` 漏掉 `X-Member-Id`（干扰接口组三合一条目部分丢失）；
  - `pf-01` 漏掉 `pnpm` 偏好；
  - `rs-06` 漏掉 `validate_headers` 函数名。
- 探测平均 6.47 s、2.11 次工具调用/题；首次运行需下载插件与 `bge-m3`（约 2.1GB 缓存），首次捕获等待约 8~10 s。

## 6. 局限与不可比因素

1. **单次运行**：每题只跑一次，模型输出随机、且不同系统调用路径不同；93% vs 100% 的差距在 65 题样本下不具统计显著性。
2. **判分是正则**：只校验关键事实是否出现/是否矛盾，不评估表述清晰度与完整推理；拒答题允许「明确说明无该项记录并按通用规则做条件推断」。
3. **天花板效应**：三套系统都明显强于「关键事实回忆」这一最低要求；区分度更多体现在延迟、工具调用次数、存储/隐私架构与漏细节情况。
4. **Cortex 在评测中途修过 bug**：最终成绩是修复后的版本，首轮 53/65 也包含判分脚本早期版本误差；公开修复过程见第 4 节与代码提交。
5. **配置差异**：opencode-mem 按其文档对中文场景改用 `bge-m3`；Cortex 用默认中文 `bge-base-zh`；deja-vu 无向量模型。各系统均未做深度调参。
6. **未纳入**：agentmemory（31k★，需要独立 server）、LongMemEval 原题直接回放、以及需要外部数据库/API 的框架型记忆项目。可作为下一轮扩展。

## 7. 建议

- **公司日常使用继续选 Cortex**：本地离线、摘要 + 库内原文快照可迁移、自动召回无需模型额外检索、延迟最低；同时保留本次修复。
- **可借鉴 deja-vu 的地方**：原文保真是强项；Cortex 已有 ≤12000 字脱敏原文快照，本评测再次验证原文层对长文档与调研结论的价值（s07/DOC 满分依赖它）。
- **opencode-mem 教训**：纯摘要捕获会漏字段/偏好，重要接口字段与偏好可在 prompt 或后续版本强化「逐项保留」；其「更新时选择 add/update/supersede」思路与我们自动冲突处理目标一致。
- **下一步**：把题库扩到 150+ 题并增加每题多次运行/置信区间；补充 agentmemory 与 LongMemEval 小样本子集；将评测跑进 CI 作回归对比。
