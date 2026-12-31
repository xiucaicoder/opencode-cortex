# opencode-cortex

[English](./README.en.md) | 简体中文

跨项目的记忆、经验和脚本插件。内部保留四类业务分类，让新接手的开发者或新会话中的 AI 不翻历史对话就能知道项目为什么这样做。

- `domain_rule`：业务规则
- `arch_decision`：架构决策及原因
- `data_constraint`：数据与状态约束
- `pitfall`：踩坑及根因

## 设计边界

- 同一存储目录内的项目共享一个 Turso 数据库。自动召回和手动搜索优先考虑当前项目，标明来源项目。
- 默认 embedding：`Xenova/bge-base-zh-v1.5`（本地 transformers.js，768 维，CLS pooling，归一化）。
- 不记录用户画像、对话时间线、调试过程、通用技术知识、临时状态和任何密钥。
- 删除只做归档（`status=archived`），不物理删除。
- 新项目只支持全新 schema v1，不兼容旧版 opencode-mem 数据。

## 跨项目共享

全局注册插件后，在不同目录中对话，记忆统一写入 `<storagePath>/projects/shared.db`。切换项目无需手动导入。Memory 中可按来源项目名搜索，详情显示名称和项目标识。项目概览、会话进度、提取队列、过期归档和 Dreaming 按来源项目独立处理。仅凭同名文件触发的召回限当前项目，后台提取和模型工具不能跨项目修改旧条目。管理界面可手动维护整个共享库。

**共享边界**　共享库的标题和匹配正文可进入任一使用该库的项目的模型上下文。请仅在相同信任范围内共享，需要隔离时配置不同的 `storagePath`。同一共享库应使用一致的加密和嵌入配置。多个 Windows 终端建议复用同一个 OpenCode 后台服务，独立写进程仍可能遇到文件锁。

**升级**　先关闭旧版服务，再构建并重启。首次可写打开时自动合并同目录下的 16 位项目哈希库，每个旧库成功导入一次，原库只读保留。保留向量、历史、冲突、归档、脚本和召回统计，重复 ID 会重分配并同步关联记录。不会持续同步旧库后续写入。若旧库被锁或配置不匹配，其他库仍可用，查看「运行动态」和插件日志，处理后重启重试。只读命令不触发迁移。

## 自动记忆与手动写入

默认由 `experimental.idle` 在主会话空闲 3 秒后触发后台提取，每批一次模型调用。主模型不注入主动学习提示词，只在用户明确要求时通过 `memory_mutate` 新增、修改或归档。若旧配置写了 `"toolMutate": {"enabled": false}`，请改为 `true` 或移除这一项；显式关闭仍会隐藏整个写工具。

### 可选：主模型主动学习

Code Mode 中可在同一次 `execute` 内先等待工具完成，再引用真实回执调用 `learn`。需要宿主提供子工具完成事件。插件仅在内存中短暂保留有限的脱敏回执，不接受外层代码、打印日志或记忆工具返回值作证。

仅设置 `toolMutate.autoLearn: true` 时才提醒主模型主动学习并开放 `memory_mutate(action="learn")`。该动作只新增条目，不更新旧规则、不推进后台提取进度。后台提取继续使用原有去重、降权和过期机制，不自动生成 Skill。

- `kind=knowledge` 保存项目事实、规则或约束。引文必须来自本轮用户陈述或已完成的工具输出。
- `kind=experience` 保存有实际工具证据的前置条件、步骤、排障经验和验证方法。模型按实际证据分行记录适用条件、步骤、踩坑和验证。
- `kind=script` 另提供 `script_path`，引文取自运行回执。本轮需用 write 完整写入项目内脚本，随后通过 shell 直接调用解释器并有成功信号。支持 Python、Shell、PowerShell、JS、TS 的常用直接运行形式，不捕获任意命令、重定向、编辑补丁或只有路径的旧脚本。最长 32768 字符，拒绝命中敏感规则、固定 HTTP 地址等内容。脚本快照取自写入记录，不能证明之后磁盘文件没有被外部操作修改。

当用户明确要求生成可复用脚本并给出文件名时，空闲提取还会检查本轮唯一一次完整写入和同一文件的成功运行记录。后台补存需要宿主提供零退出码、可识别的 Python 输出断言、没有后续失败并通过敏感信息检查。断言通过也不保证业务规则正确。后台补存不依赖主模型主动学习开关。

命令行经验还可来自同一轮的失败重试。当前只识别用户提到的工具及数字编号、短参数、相同目标的失败与成功重试、最终成功回执。同一对象重试后再独立查询并验证成功，可直接保存为已确认经验。编号替换为占位符，原始输出不入库。遇到不确定的复合命令或后续反证会跳过。

脚本作为共享库内独立附件保存，沿用共享库的加密配置和数据库备份。普通检索、召回和文本导出不包含代码。用 `memory_search(script_id="记忆ID")` 按需读取原始快照，或在 Memory → 脚本中查看。归档后不可读取，恢复后可以读取。插件不会执行脚本。代码也可能包含规则未识别的敏感数据，使用前需检查来源、参数和副作用。

主动学习按证据决定是否需要复核。完整引用的明确业务规则保留用户原句；可从工具回执还原的流程保留实际步骤；脚本通过独立输出断言后直接确认。仅有成功提示、缺少限定条件等弱证据仍可能待确认。升级不批量确认历史记录。

关闭自动提取、暂定记忆或写入工具，开启试运行或任意严格核验模式时，主动学习关闭。已有显式写入流程保持独立。运行动态的今日新增包含主动学习，候选统计仅覆盖后台提取。

## 工具

只暴露两个工具：

### `memory_search(query, limit = 5)`

仅检索 `active` 条目，返回：

```json
[
  {
    "id": "…",
    "title": "…",
    "category": "domain_rule",
    "content": "…",
    "related_files": [],
    "source": "manual",
    "updated_at": 1760000000000,
    "version": 1
  }
]
```

有来源的记忆在搜索结果中还会带上 `source_ref`；另存有原文的条目会带 `original: true`，可据此用 `memory_search(source_id=...)` 展开。

### `memory_search(source_id="记忆ID")`

新知识的摘要限 800 字。原文有额外细节时，按记忆 ID 在同一数据库、同一事务保存引用消息的脱敏片段（最多 12000 个 Unicode 字符，截断时标记 `truncated`）。不复制整场会话或工具原始输出。保存调研结论时，原文指有依据的助手回答，不等同于所调研的整个代码库。手动保存上一条回答时，可用 `evidence_quote` 指定其中的原句。

迁移请用完整数据库备份与匹配的加密、嵌入配置，不能用 Markdown 导出代替。新知识不依赖 OpenCode 会话。旧记录优先使用已有快照，只有缺快照的旧会话引用才尝试回查宿主；无法回查时返回正文及 `original_available: false`。提取进度和队列仍使用会话 ID。

### `memory_mutate(action, evidence_quote, id?, version?, title?, category?, content?, related_files?)`

- `content` 最多 800 字。
- 新增条目的 `id` 为 8 位十六进制短 id；冲突时自动重试并延长位数。打开阶段 2 旧库时，已有 UUID 会就地缩短为短 id（冲突时重试），并记录迁移条数。
- `update` / `delete` 必须带 `id` 和 `version`；版本冲突会被拒绝并要求重新检索。
- `add` 前做相似检索：
  - 相似度达到 `dedupRejectThreshold`（默认 0.92）时，核验等价、适用范围不同或存疑。等价则去重，范围不同可并存，存疑则隔离。
  - 写入成功时总是返回最近 `dedupRelatedLimit`（默认 3）条相似度 ≥ `dedupRelatedThreshold`（默认 0.75）的 active 条目，含 `id`、`title`、`content`、`similarity`，由宿主 AI 判断是否应合并。
- 标题、正文、`related_files`、`source_ref` 命中内置或自定义敏感信息规则时拒绝写入。
- 开启 `toolMutate.verifyEnabled` 时必须引用当前开发者原话并通过独立核验。显式新增标记 `manual`，导入标记 `import`，自动提取标记 `auto`。
- `delete` 只归档。

工具错误统一返回：

```json
{ "success": false, "code": "duplicate", "error": "…", "id": "…", "similarity": 0.93 }
```

```json
{ "success": true, "id": "…", "version": 1, "related": [{ "id": "…", "title": "…", "content": "…", "similarity": 0.88 }] }
```

## 上下文注入

会话开始时插件会向系统提示注入当前项目标识、跨项目使用提醒和历史记忆目录。

- 项目概览（最多 500 字，由 `scripts/import.ts` 的 `{"type":"overview","content":"…"}` 记录维护）。
- `active` 条目标题目录，包含来源项目，最多 150 条，当前项目优先，各组按创建时间升序。
- 系统目录只含标题。每轮另按用户问题检索，默认最多附上 3 条相关正文，历史轮次复用已缓存结果。用户问题和工具触发共用会话去重，同一版本只注入一次。版本更新或上下文压缩后可重新召回。自动召回次数只统计实际注入，主动调用 `memory_search` 仍可重复查询。

`injectOn` 默认 `first`，只在该会话第一次模型请求时注入；设为 `always` 则每个请求都注入最新目录。上下文被压缩（compaction）后会清除缓存并在下一次请求重新注入，因此压缩不会永久丢失记忆索引。

注入失败只记日志，不影响宿主会话。

## 记忆管理器

在 OpenCode 终端点击侧边栏 Memory 标题或状态行或输入 `/memory`。原生管理界面复用当前项目插件的数据库连接，不启动网页服务，不额外打开写连接。原来的 `cortex web` 命令已移除。更新后需重新构建并重启 OpenCode。

- **内容类型**　「全部」为未归档的记忆、经验和脚本之和。待确认、冲突、最近召回是交叉视图。主动学习和后台提取按用途判断类型，只有验证过的脚本附件进入脚本栏。手动新增默认为记忆，改标题不会改变类型。原有四类业务分类仍用于内部校验和整理。
- **旧库升级**　首次以可写方式打开时自动补充类型字段。有脚本附件的条目归入脚本，原有 pitfall 或「【经验】」条目归入经验，其余归入记忆。保留原文、版本和向量，不重新调用模型。
- **全屏浏览**　宽屏左侧筛选、中间列表、右侧详情。窄屏收起筛选栏，超窄屏按 Enter 或点击条目查看详情。点击详情中的来源会话可跳转，未加载标题时显示「打开来源会话」。按 Esc 返回列表或原会话。
- **搜索与导航**　按 / 搜索标题、正文、文件和来源，按 F 切换筛选。滚轮或 ↑↓ 连续浏览，←→ 跨页，PgUp/PgDn 滚动正文，R 刷新，D 查看运行动态。默认按更新时间倒序，最近召回按召回时间倒序。
- **管理记忆**　按 N 新增，选中记忆后点击详情区按钮或按 Enter 打开操作菜单，可编辑、确认、归档、取消归档、查看脚本快照或恢复历史版本。新增和编辑时用 Shift+Enter 换行，Enter 进入下一步，保存前需要确认。编辑、确认和恢复会生成新的手动版本。
- **运行动态**：显示当前会话状态、共享库今日自动新增、更新、召回命中次数和提取失败次数。候选、写入、未写入原因及最近五次提取的来源会话尾号从升级后首次记录起统计，按本地日期重置。Dreaming 显示最近一次完成的检查和处理对数以及下次最早可执行时间，实际运行还需空闲。旧版本没有记录的整理结果不会推算。

## 查看记忆效果

构建后在目标项目目录执行 `cortex stats`，也可运行 `bun /path/to/opencode-cortex/scripts/cortex.js stats`。命令只读，不加载嵌入模型。旧库首次由新版插件打开时会自动增加队列和统计表，无须重建。

统计最近 7 天的成功和失败批次（含重试）、新增、更新、跳过及其中的重复数。试运行单列。自动召回按新查询计数，命中指实际附加正文，平均耗时和 P95 包含未命中及冷启动，不含历史缓存重放或失败请求。待确认数和排队数为当前值。统计不记录对话内容，写入时清除 7 天以前的事件，无法追溯升级前的数据。

## 空闲整理（Dreaming）

默认开启。项目空闲 5 分钟后尝试整理，每个项目 24 小时最多完成一次。中断或失败的任务可在下次空闲时重试。新提问会取消等待并中断后续处理，已提交的变更保留。关闭自动提取或开启试运行时不会整理。单独关闭可设置 `"dreaming": false`。

每次最多扫描 10 条变更的已确认自动记忆，给每条找同类的相似记忆。候选一次提交给现有模型分类，不让模型撰写替换正文。无候选时不调用模型。进度在共享库中按项目保存，不新增表。

- 只合并同标题的条目。重复内容通过校验后保留较新条目，互补内容合并原文和关联文件。超过 800 字则不合并。
- 同一标题的规则冲突时，只有能回查较新的用户原话、证据时间且明确更正为新正文，才自动归档旧条目。例如「更正：订单支付后扣减库存」。其他明确冲突保留两条记录，用 `cortex list --conflicts` 复核。
- 不处理手动、导入、待确认或已有冲突的条目。每对变更在同一事务内完成，旧版本可用 `cortex history <id>` 查看。

## 从工具操作中学习

默认单次提取模式下，插件会在同一轮用户请求中检查 OpenCode 返回的结构化工具结果。匹配以下流程时，按实际操作顺序生成一条 `pitfall`，无需另发“记住”。短指令通过验证后可直接写入，不增加模型调用。新会话仍通过原有检索召回，插件不会自动执行操作。

- 浏览器工具（`browser_*`，可带服务前缀）：通过可辨识的菜单和开关或复选框执行点击，保存或发布，刷新（reload、F5 或重新访问同一地址），再通过 `browser_snapshot` 读取同名控件。只在明确的选中状态与操作目标相符时记录。回读证明界面状态，不能保证下游服务已生效。相同标题的自动流程可由更新的已验证路径替换。
- 配置工具：`set_config` 或 `update_config` 返回 JSON 成功后，同一服务用 `get_config` 或 `read_config` 回读。要求环境（`env` 或 `environment`）、键（`key`）和布尔或小整数值（`value`）一致。只保留操作方法，不保存实际参数值。
- 不复制页面全文、输入框内容、地址、截图或原始工具输出。上述确定性流程每轮最多保留一条。无法判定的操作沿用对话提取，不猜测步骤。开启 `autoExtract.verifyEnabled` 后仍只核验开发者原话。试运行、敏感信息过滤和受保护来源规则保持不变。

默认单次提取且启用暂定记忆时，每轮最多附带四个工具摘要，包括工具名、参数名、请求方法和结果信号。插件在本地比对最近几次工具结果与 AI 总结，匹配时可附带总结已提及的短操作名。原始命令、参数和返回正文不会通过工具摘要发送给模型。

没有用户确认时，以下证据可支持新增暂定记忆，不能据此更新旧记忆：
- 有明确成功回执，且操作对象与 AI 引文和正文相符，或写入后同范围独立回读一致，可记录可复用的操作流程和排障方法。
- 读取代码、文档等资料后，总结、引文和正文保留资料中的关键原句，可记录对应知识。

仅有调用完成、退出码为零、截图或无法核对的转述不够。后续操作可能覆盖前面的证据，只有摘要且没有可复用步骤时仍可能漏记。

### 会话记忆状态

重新构建并重启 OpenCode 后，侧栏 Memory 显示共享库未归档总数、状态和会话计数。默认空闲 3 秒开始提取，继续提问会取消倒计时。侧栏不显示秒数，不弹窗。点击「召回」可搜索实际自动注入的片段，查看触发原因和时间。点击「新增」可查看主动学习和后台提取写入时的内容，不含更新、手动录入或导入。计数只统计本次服务运行期间、当前仍未归档的召回与新增条数（归档后立即扣减，取消归档后恢复计入），明细各保留最近 100 条，服务重启后清空。召回不代表模型实际采用。插件提示模型仅在实际采用历史记忆时简述依据，每个任务最多提一次。点击 Memory 标题或输入 `/memory` 进入管理和运行动态。


## 自动提取

会话进入 idle 后，插件按增量读取对话并尝试提炼四类记忆：

- 每个会话按消息顺序分批处理。过长的单条消息从保存的偏移量继续处理。
- 子会话（`parentID` 非空）直接跳过，不提取子代理的内部对话。
- 新增量不足（`minNewMessages` / `minInputChars`）或处于冷却期时跳过。长会话的剩余批次会自动续跑，不受最小长度或成功冷却限制。
- idle 发生后先将会话编号、模型标识和调度信息存入共享库，默认等待 3 秒再提取。新提问暂停定时任务，下次 idle 重新计时。重启进入同一项目后恢复未完成任务。未触发 idle 就退出的对话无法保证恢复。
- 发送前用与写入拦截相同的规则对对话文本脱敏，命中片段替换为 `[REDACTED]`；日志只记命中次数和规则名。
- 默认单次提取，模型判断知识价值和可靠性，本地核对出处。来自用户资料或工具结果且有可核对依据的 AI 结论，无须再追问用户即可新增为待确认记忆。没有独立依据时，仍需相邻用户明确采纳。开启独立核验后只接受开发者原话。
- 正式写库与处理进度一起提交。模型调用、解析、核验或写库失败时保留原进度，默认依次等待 1、2、5 分钟主动重试，耗尽后等下次 idle 再尝试。
- 自动提取只能 `add` / `update`，不能 `delete`；不能修改 `manual` / `import` 条目。
- 相似且存疑的候选单独保存。确认存在冲突时，受影响的旧版本暂停检索和注入。仅关系未判定时，原规则继续可查。后续消息照常提取。同范围规则的明确变更可更新自动记忆。手工或导入的规则需通过带证据的 `memory_mutate` 更新。
- 更新或归档时，数据库保存之前的版本及来源。历史只从启用此功能后的变更开始记录。在项目目录运行 `bun run /path/to/opencode-cortex/scripts/export.ts --conflicts` 获取存疑条目的 id 和版本。开发者明确说明采用的规则后，可带该 id 和版本调用 `memory_mutate` 的 `update`。
- 输出要求中文，`category` 使用四个英文枚举值。
- `autoCaptureDryRun: true` 时只把候选项追加到 `<storagePath>/dry-run.jsonl`（默认 `~/.opencode-cortex/dry-run.jsonl`，含会话 id、时间、动作和脱敏后的字段），不写记忆条目，便于先观察提取质量；会话水位仍会推进，避免重复捕获同一增量。

二次核验使用同一配置的模型。上线前可用实际模型运行下方回放，核对业务正确率。

## 查看记忆

在目标项目目录运行 `cortex list` 查看可用记忆，`cortex list --conflicts` 查看待处理冲突，`cortex list --all` 包含归档及被冲突屏蔽的条目。命令需要 Bun，安装本包后提供 `cortex`。

Windows 上，`cortex list` 和 `export.ts` 以只读方式访问已有库，可以在 OpenCode 运行时使用。`import.ts` 需要写入；如果数据库被锁定，先停止占用它的 OpenCode 后台服务再导入。

## 配置

全局配置：`~/.config/opencode/opencode-cortex.jsonc`  
项目配置：`<项目>/.opencode/opencode-cortex.jsonc`（覆盖全局；不允许设置加密密钥）

参考 [`opencode-cortex.example.jsonc`](./opencode-cortex.example.jsonc)。

主要配置项：

| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| `storagePath` | `~/.opencode-cortex` | 数据库、日志、模型缓存目录 |
| `embeddingModel` | `Xenova/bge-base-zh-v1.5` | 本地 ONNX 模型 |
| `embeddingOffline` | `false` | 设为 `true` 禁止联网拉取 HuggingFace，仅从本地缓存加载 |
| `embeddingDtype` | `q8` | ONNX 权重精度 |
| `embeddingDimensions` | `768` | 必须与模型一致 |
| `dedupRejectThreshold` | `0.92` | 达到即拒绝新增 |
| `dedupRelatedThreshold` | `0.75` | 写入成功后返回相似条目的下限 |
| `dedupRelatedLimit` | `3` | 写入成功后最多返回的相似条目数 |
| `blockedPatterns` | `[]` | 额外敏感信息正则 |
| `autoCaptureDryRun` | `false` | 只写 `dry-run.jsonl`，不写记忆条目 |
| `debugCapture` | `false` | 把脱敏后的模型原始输出写入 `debug-capture.jsonl`（权限 0600，保留 3 天） |
| `databaseEncryptionEnabled` | `false` | 可选 Turso 加密 |
| `databaseEncryptionKey` | 自动生成 | 64 位十六进制 AES-256 密钥，仅限全局配置 |
| `opencodeProvider` | `opencode-go` | 提取模型 provider；`opencodeModel` 含 `/` 时由该值解析 |
| `opencodeModel` | `inherit` | 默认跟随当前会话模型（兜底宿主默认模型），也可指定固定模型 |
| `opencodeVariant` | 未设置 | 可选推理档位（如 `low`/`high`），仅在模型支持时配置 |
| `injectOn` | `first` | `first` 会话首次注入并冻结 system 快照（保 Prefix Cache），`always` 每次重算 |
| `injectMaxTitles` | `150` | 注入标题目录的最大条数（按创建时间升序稳定排列） |
| `autoRecall.enabled` | `true` | 每轮自动用本地嵌入召回 Top-K 正文，按消息挂载（不改动 system） |
| `autoRecall.maxItems` | `3` | 每轮自动召回最大条数 |
| `autoRecall.minScore` | `0.48` | 自动召回最低相关性阈值 |
| `autoRecall.maxChars` | `2400` | 单轮自动召回正文字符预算 |
| `tentative.enabled` | `true` | 允许 AI 归纳+简短确认的结论先入库为待确认记忆 |
| `tentative.ttlDays` | `14` | 待确认记忆超过该天数未被召回时自动归档 |
| `tentative.scorePenalty` | `0.85` | 待确认记忆在召回排序中的降权系数 |
| `toolMutate.enabled` | `true` | 是否向主模型暴露 `memory_mutate` 兜底工具 |
| `toolMutate.autoLearn` | `false` | 额外开放 `learn` 与主动学习提示词；不控制后台提取 |
| `toolMutate.verifyEnabled` | `false` | 是否开启 `memory_mutate` 同步二次 LLM 核验（默认关闭） |
| `autoExtract.enabled` | `true` | 是否启用 idle 自动提取 |
| `autoExtract.minNewMessages` | `1` | 至少新增用户消息数 |
| `autoExtract.minInputChars` | `30` | 增量文本最小字符数，不足则跳过 |
| `autoExtract.cooldownMinutes` | `0` | 同一会话两次成功提取的最小间隔（分钟） |
| `autoExtract.debounceSeconds` | `3` | 会话空闲防抖秒数；期间有新消息自动取消 |
| `autoExtract.failureBackoffMinutes` | `[1, 2, 5]` | 批次失败后的递增退避（分钟） |
| `autoExtract.verifyEnabled` | `false` | 是否开启后台二次 LLM 核验（默认单次提取） |
| `autoExtract.maxInputChars` | `12000` | 每批对话输入的最大字符数 |
| `autoExtract.maxAssistantChars` | `4000` | 每批中单条助手消息的字符上限 |
| `autoExtract.maxMessages` | `40` | 单次最多读取的增量消息数 |
| `autoExtract.maxItems` | `3` | 单次最多接受的提取条目数 |
| `autoExtract.timeoutMs` | `60000` | 单次模型调用超时 |

项目身份规则：从工作目录向上查找 `.opencode-cortex-project`；找到则整个子树使用该根目录的项目标识。否则使用 git common dir，再否则使用目录路径。

数据库记录 embedding 模型、维度、dtype 与 pooling。任一不一致时拒绝读写，并给出明确错误；不做自动重嵌入或迁移。

## 导入与导出

导入和导出不占用 tool，避免 AI 误用：

```bash
# JSONL 导入（支持 {"type":"overview","content":"…"} 设置项目概览）
bun run scripts/import.ts memories.jsonl

# Markdown 导出，供人工审阅并提交进 git
bun run scripts/export.ts memories.md
bun run scripts/export.ts memories.md --all             # 包含已归档条目
bun run scripts/export.ts memories.md --source auto     # 只看自动提取
bun run scripts/export.ts memories.md --since 2026-01-01 --source manual
```

`--source` 支持 `auto` / `manual` / `import`；`--since` 按 `updated_at` 过滤，支持 `YYYY-MM-DD`、ISO 时间或毫秒时间戳，可与 `--all` 组合。

导入沿用同一套长度、分类、密钥拦截和去重校验；相同内容重复导入会跳过。被去重拒绝的条目会连同已有 `existing_id`、相似度写入当前目录的 `rejected.jsonl`，便于人工合并。

## 备份与恢复

插件每天首次启动时，把共享库完整快照到 `<storagePath>/backups/`（默认 `~/.opencode-cortex/backups/`），保留最近 7 份，文件名为 `shared-YYYY-MM-DD.db`。备份失败只记日志，不影响使用；加密库的备份保持加密。

恢复是整库级别的，条目的全部字段（含 `status`、`version`、`source`、`related_files`）与向量保持一致：

```bash
# 恢复整个共享库（目标库已存在时需 --force，原库保留为 .pre-restore.bak）
bun run /path/to/opencode-cortex/scripts/restore.ts <backup.db>
# 恢复到指定路径
bun run /path/to/opencode-cortex/scripts/restore.ts <backup.db> --to <目标库路径>
```

## 安装

需要 [Bun](https://bun.sh)。首次使用会自动下载约 113 MB 的本地 embedding 模型（`Xenova/bge-base-zh-v1.5`，缓存在 `<storagePath>/.cache`，仅一次；下载发生在第一次记忆操作时，无进度提示）。

```bash
git clone https://github.com/xiucaicoder/opencode-cortex
cd opencode-cortex
bun install
bun run build
```

在 `opencode.json(c)` 的 `plugins` 数组中注册**仓库根目录**。必须注册目录本身，不能写 `dist/plugin.js` 文件路径——OpenCode 会静默跳过单个文件路径。全局安装（对所有项目生效）：

```jsonc title="~/.config/opencode/opencode.jsonc"
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/opencode-cortex"]
}
```

只在单个项目生效（相对路径以该配置文件为基准）：

```jsonc title="<项目>/.opencode/opencode.jsonc"
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["../../opencode-cortex"]
}
```

注册后重启 OpenCode（或运行 `opencode service restart`）。在项目里对话并明确陈述业务规则，会话空闲后自动提取；`cortex list` 可以查看结果。

### 禁用与卸载

- 临时禁用自动提取：配置 `autoExtract.enabled: false`；完全禁用插件：删除 `plugins` 数组中的条目（或按官方语法加 `-` 前缀禁用 id `opencode-cortex`）。
- 卸载：删除 `plugins` 条目后按需删除 `<storagePath>`（默认 `~/.opencode-cortex`，含共享数据库和旧项目库、日志与模型缓存）。

### 隐私

- Embedding 在本地运行，检索不把对话内容发送到任何服务。
- 自动提取与证据核验会把**脱敏后**的对话片段和候选规则发送给 `opencodeModel`（默认 `opencode-go/glm-5.3-flash`）。内置与 `blockedPatterns` 命中的密钥、令牌、内网地址等会先替换为 `[REDACTED]` 再发送；配置自托管或内网模型即可让数据不出你的网络。
- 数据库默认不加密，可开启 `databaseEncryptionEnabled` 做本地静态加密。

## 开发

```bash
bun run typecheck
bun run build
bun test
bun run scripts/smoke.ts   # 真实模型 + Turso + 相似度校准，需要下载 ONNX 权重
```

## 许可

MIT。本项目 fork 自 [`tickernelz/opencode-mem`](https://github.com/tickernelz/opencode-mem)，保留原作者版权声明，详见 [`LICENSE`](./LICENSE)。


## 商城跨会话回放

在插件仓库执行，数据全为合成。每例先写入独立临时数据库，重新打开后只向读模型提供检索结果，并和关闭记忆的回答比较。

```sh
CORTEX_EVAL_URL=http://127.0.0.1:1234/v1 CORTEX_EVAL_MODEL=your-model bun run evaluate
```

`CORTEX_EVAL_KEY` 可选，由本机环境注入。服务支持 JSON Schema 时可设置 `CORTEX_EVAL_JSON_SCHEMA=1`。命令末尾可追加用例 id，只运行对应场景。输出包含提取结果、过期规则检查、回答正确性和耗时。
