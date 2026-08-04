# Changelog
## [Unreleased]

### Added — TUI 活动日志落盘
- **`tui.log` 双写**：右面板每一条活动日志（`📥 暂存` / `📤 注入 user_say` / 工具调用 / 确认决策等）
  现同步以 `tui_activity` 事件写入工程日志文件（`logs/ailycode.log`），事后可全量追溯；
  `log(text, level, fields?)` 新增可选结构化字段参数，便于插桩时携带上下文（如 `{value, noteMode}`）

### Added — 双面板 TUI
- **`lib/tui/`（blessed 双面板终端界面）**：有 TTY 前台启动自动进入，无 TTY 自动回落原 readline 行为。
  - 左面板：`local_ask_user` 提问与边界确认共用，串行展示（仅第一个可见，其余排队）
  - 右面板：blessed `log` 组件人话活动日志流（时间 + 调用方 + 动作 + 关键入参 + 结果），
    自带滚动条 / 滚轮 / PgUp·PgDn；TUI 激活时工程日志不再写 stderr（防冲垮界面），仍按 `log.file` 落盘
  - 底部 `textbox` 常驻输入：有提问时作答（编号选选项 / 自由文本）；空闲时输入内容进入 `user_say` 缓冲，
    下一次 `tools/call` 时作为 `user_say` 字段注入工具响应（原子消费、一次性、空则不插入）
  - `Ctrl+C` 走服务优雅关闭流程
- `consent.js` / `question.js` 改为向 TUI 传结构化字段；`registry.js` / `server.js` 插桩「动作 + 结果」
  两条人话记录与认证 / 服务生命周期事件

### Changed
- 依赖：移除 `ink` / `react`，新增 `blessed`（CJS 现成 TUI 组件，无构建步骤）

### Fixed — user_say 注入失效（静默丢数据 + 消费范围 + 面板残留）
**根因**：`stageNote`（`lib/tui/index.js`）用 `userSay = v || null` 接收空回车——空串被折叠成 `null`，
且 `if (userSay)` 把关日志的 `📥` 吞掉。操作者在注入缓冲模式按一次空回车，就会**不留任何日志地清空**
已暂存提示词，导致下一次 `tools/call` 时 `injectUserSay` 的 `consumeUserSay()` 返回空、整体早退，
客户端永远收不到 `user_say`（日志里只见 `📥` 暂存、不见 `📤 注入`）。
- **空回车改为 no-op**：`stageNote` 对空输入直接 `return`，不清空缓冲，不再静默丢失；
  清空路径收敛到唯一的 Esc（`handleEscape`，仍有 `已清空` 日志）。修复后 `📥`/`📤`/`已清空`
  三条日志构成完整审计链，盲区消除
- **收紧注入消费范围**：`auth` 工具与未认证拒绝路径（`server.js` 的 `tools/call` 分支）原本也走
  `injectUserSay`，会顺带抽空 `user_say` 缓冲；现在只有真实工具的执行结果（成功 / 错误）
  才消费缓冲，auth 类响应不再耗尽它
- **消费后刷新左面板**：`consumeUserSay` 清空缓冲后补调 `renderLeft()` + `render()`，
  左面板不再残留「📥 已暂存待注入提示词」的过期状态

## [2.6.1] - 2026-07-29

修复[issue#2](https://github.com/Nyaecho/ailycode-mcp/issues/2)


## [2.6.0] - 2026-07-27

Streamable HTTP 迁移：移除 SSE 长连接，改用 `POST /mcp` 单端点。

### Added
- **Streamable HTTP transport**（`lib/streamable-http/transport.js`）：MCP Streamable HTTP 2026-07-28 完整实现。
  - `POST /mcp`（及 `POST /`）单端点接收 JSON-RPC
  - 双模式响应：默认 JSON 直返，`Accept: text/event-stream` 时走 SSE 流
  - 4 协议版本协商支持：`2024-11-05` / `2025-03-26` / `2025-11-25` / `2026-07-28`
  - Header/Body 版本一致性检查 + `MCP-Method` 一致性检查
- **Debug capture 模式**（`AILYCODE_DEBUG=true`）：启动独立 `capture.py` 进程记录所有 MCP 请求/响应的完整内容
- **compatibility 配置节**（`lib/config.js`）：新增 `compatibility.errorMode` 配置，控制错误信息如何返回给 agent。
  - `result`（默认）— 按 MCP 规范以 `isError: true` 返回，平台可能丢弃详情
  - `throw` — 走 JSON-RPC `error` 字段，平台透传 `error.message`
  - `message` — 包装为正常成功结果，错误原因直接以纯文本 `错误: xxx` 返回，不含 `isError`
  - 支持环境变量 `AILYCODE_ERROR_MODE`

### Changed
- **路由重构**：`GET /sse` + `POST /message?sessionId=` → `POST /mcp`（及 `POST /`）；`GET /mcp` → 405；删除 SSE 服务端 session 模型，身份改为每次请求实时提取
- **协议版本协商**：`initialize` 返回客户端请求的版本（支持则回，否则 fallback `2024-11-05`），不再硬编码
- **CORS 补全**：OPTIONS + transport 双端补充 `MCP-Protocol-Version`、`MCP-Method`、`MCP-Name`、`Mcp-Session-Id` 头声明；`Allow-Methods` 补 `DELETE`
- **tools/call 错误处理**：工具报错从 `throw e`（HTTP 500 裸抛）改为结构化 `isError: true` 响应

### Removed
- **`lib/sse/transport.js`**（252 行）— 旧 SSE 长连接、session 管理、心跳保活全部删除
- **`lib/sse/` 目录**
- **`sseKeepAliveMs` 配置项** — 从 DEFAULTS、校验规则、环境变量、示例配置中全面移除

### Fixed
- **origin 检查拦截外域客户端**：`checkOrigin()` 白名单逻辑导致 `Origin: https://aily.app` 等合法来源被 403 拒绝，客户端报 Connection failed。删除了整个检查函数，`Access-Control-Allow-Origin: *` 已覆盖 CORS 需求

### Docs
- README 全面同步：标题、端点、协议版本、身份绑定、文件结构全部更新为 Streamable HTTP

### 文件结构变化
```
lib/
├── sse/                          ← 已删除
│   └── transport.js
├── streamable-http/              ← 新增
│   └── transport.js
├── util/
│   ├── identity.js               ← 从 sse/transport.js 提取
│   └── read-body.js              ← 从 sse/transport.js 提取
└── capture.py                    ← 新增 debug 捕获
```

## [2.5.0] - 2026-07-26

对齐 OpenCode 提供给 agent 的工具能力。工具数 10 → 15。

### Added — 新增 5 个工具

- **`local_glob`** — 按 glob 模式查找文件，按修改时间倒序返回。
  只看路径不读内容，找文件时比 `local_search_files` 快一个量级。
  新增 `lib/util/glob.js` 作为共享匹配引擎，支持 `**` 跨目录、`{a,b}` 多选、
  `[abc]` / `[!abc]` 字符类、`?` 单字符。默认跳过 node_modules 等目录，
  但模式里显式写了该目录名时不跳过（用户明确要找那里的东西）。
- **`local_webfetch`** — 从服务端机器发起 HTTP(S) 抓取，支持 text / markdown / html 三种输出。
  价值在于「从本机发起」：能访问 localhost 开发服务、内网文档站、只对办公网开放的接口。
  新增 `lib/util/html.js` 做零依赖的 HTML → 文本/Markdown 转换（保留标题、列表、链接、代码块）。
- **`local_todo_write` / `local_todo_read`** — 会话级任务清单，按调用方身份隔离。
  agent 的上下文会被压缩，早期计划容易丢失；清单存服务端，读回来永远完整。
- **`local_ask_user`** — 向服务端终端前的操作者提问并等待回答，支持候选项编号快选。
  无 TTY / 超时 / 操作者不作答时返回 `answered:false` 而非报错——
  抛错会让 agent 误判为工具故障，返回结构化结果才能引导它退回到在对话里问用户。

### Added — 引导 agent 主动提问

- MCP `initialize` 响应新增 `instructions` 字段，在连接建立时把工作约定注入 agent 的系统上下文：
  路径用相对写法、拿不准先问、找文件用 glob 找内容用 search、多步任务先列清单、
  多文件改动用结构化 patch。工具描述只在 agent 考虑某个具体工具时才起作用，
  而这里的内容始终在场，是把这些变成默认习惯最有效的位置。
- `local_file_write` / `local_bash` 的描述补上「破坏性操作不确定时先问」的指引。

### Changed

- **`local_apply_patch` 支持多文件结构化格式**（与 OpenCode / OpenAI apply_patch 互通），
  按内容自动识别，传统 unified diff 保持兼容：
  ```
  *** Begin Patch
  *** Add File: src/new.ts
  +内容
  *** Update File: src/old.ts
  *** Move to: src/renamed.ts
  @@ 定位上下文
  -旧行
  +新行
  *** Delete File: src/gone.ts
  *** End Patch
  ```
  - 一次调用可新增 / 修改 / 删除 / 重命名多个文件
  - **两阶段提交**：先在内存中算完并校验全部操作，都通过才落盘。
    中途失败会留下改了一半的工作区，比完全不改更糟
  - `@@` 行只给定位上下文而无行号，因此按内容搜索定位；同一段内容多处匹配时
    报错要求补充上下文，而不是赌第一处
  - 解析器抽到 `lib/tools/patch-format.js`，与 guard 共用
- **patch 内嵌的目标路径同样纳入边界审查**。路径写在参数里的工具好审，
  但多文件 patch 的目标藏在正文里——不抽出来审，一份 patch 就能绕过整套审查去改 `.env`。
  guard 新增 `DERIVED_PATHS` 机制处理这类「路径来自内容」的工具。
- `local_search_files` 的 `include` 改用共享 glob 引擎，从「只能匹配文件名」
  升级为支持 `**` 与路径匹配（模式含 `/` 时按相对路径匹配，否则按文件名，与 ripgrep 一致）
- 终端 I/O 与串行队列抽到 `lib/terminal.js`。确认提示与 agent 提问共用同一个物理终端，
  必须共用同一条队列——各自持有 readline 会导致提示互相穿插，
  操作者既看不清在问什么，也可能把答案回给错误的提问。
- `registry` 新增 `UNGATED` 工具集：`local_ask_user` / `local_todo_*` 不占用并发槽位。
  提问可能等待数分钟却不消耗机器资源，让它抢槽位的话几个待答提问就能占满并发额度。
- 工具函数签名统一为 `fn(args, context)`，`context.userId` 用于确认提示与 todo 隔离

### Fixed

- **敏感文件模式漏掉 `prod.env` / `config.env` 这类命名**。原模式 `(^|\/)\.env(\..*)?$`
  只认以 `.env` 开头的文件，而「前缀 + .env」同样是常见约定。改为 `(^|\.)env(\..*)?$`，
  「env 位于开头或紧跟一个点」的限定可避免误伤 `environment.js` / `prevent.ts`
  （已补 15 个正反例的回归）
- **`local_webfetch` 同源重定向被重复要求确认**。本意是「跨 origin 才重新确认」，
  实现却是每一跳都问，同站内一次 30x 就会多打扰操作者一次

### 未实现的 OpenCode 能力及原因

| 能力 | 原因 |
|------|------|
| `task` | 委派子 agent 需要 LLM 运行时，本服务只是本机工具桥接，agent 运行时在 aily 侧 |
| `websearch` | 依赖 Exa API key；且云端 agent 自身即可联网，本机代劳无增益 |
| `lsp` | 需额外安装并配置语言服务器，收益取决于部署环境，本轮按需求方决定跳过 |
| `doom_loop` | 是循环保护开关而非工具 |
| `skill` | OpenCode 特有的 SKILL.md 约定，对 aily 场景无对应物 |
| `external_directory` | 已由 PWD 边界 + 终端确认等价覆盖 |

---

## [2.4.0] - 2026-07-26

### Added — 执行边界审查与终端确认
- **新增 `lib/security/consent.js`：终端确认闸门**。远端 AI 发起的高风险调用会挂起，
  由坐在服务端终端前的操作者当面决策。载体固定为终端——提示写 stderr，决策读 stdin
  ```
  ════════════════════════════════════════════════════════════════
    ⚠️  需要确认  ·  绝对路径访问 + 敏感文件访问
  ────────────────────────────────────────────────────────────────
    工具:   local_file_read
    调用方: ou_7f3a91c2
    参数:   path = D:\proj\.env.production
    命中:   dotenv
    说明:   调用方传入了绝对路径。工作目录内的操作应使用相对路径，绝对路径需人工过目。
    说明:   目标文件命中敏感模式，内容可能包含密钥、凭据或私钥。
    超时:   60s 后自动拒绝
  ────────────────────────────────────────────────────────────────
    [y] 本次允许    [n] 拒绝（默认，直接回车）
    [a] 始终允许此路径    [d] 始终拒绝此路径
  ════════════════════════════════════════════════════════════════
  ```
  - **串行**：多个并发调用同时要确认时排队逐个询问，否则终端输出互相穿插无法辨认
  - **有超时**：`security.confirmTimeoutMs`（默认 60s）内无人应答按拒绝处理，
    远端调用不会被无人值守的终端无限挂起
  - **有兜底**：无 TTY（systemd / nohup / pm2 / Docker 无 `-it`）时无法交互，
    按 `security.nonInteractive` 处置，默认 `deny`
  - **可记忆**：`a` / `d` 记住该路径的决策直到服务重启，避免同一路径反复打扰
- **新增 `lib/security/guard.js`：审查判定层**。以声明式的「工具 → 路径参数」表驱动，
  在工具执行前逐个检查路径参数：
  - **绝对路径** → 按 `security.absolutePath` 处置（`confirm` 默认 / `allow` / `deny`）。
    工作目录内的操作应使用相对路径，绝对路径视为需要人工过目的异常用法
  - **敏感文件** → 按 `security.sensitiveFile` 处置。作用于会读写文件内容的工具：
    `file_read` / `file_write` / `file_edit` / `diff` / `apply_patch`
  - 同一路径既是绝对路径又是敏感文件时，合并为一次询问，两条原因都列出
  - 审查发生在抢占并发槽位**之前**——等待人工决策的调用不会占着槽位把其他工具饿死
    （已用「确认挂起时并发 10 个正常调用，耗时 6ms」验证）
- `local_search_files` 默认跳过敏感文件（`security.searchSkipSensitive`）：搜索结果会带出
  命中行原文，逐个弹确认既不现实又会把审查变成噪音，改为直接排除并在结果中如实报告跳过数量
- 启动横幅与 `/health` 展示当前审查策略；无 TTY 时横幅明确警示
- 工具 schema 描述补上「应使用相对路径，绝对路径会触发服务端终端确认」，让调用方知晓规则

### Changed
- `registry.executeTool(name, args)` → `executeTool(name, args, context)`，
  `context.userId` 用于在确认提示中显示调用方身份
- PWD 边界仍是**硬墙**：越界一律直接拒绝，不询问、不可通过确认绕过。
  即便三项策略全设为 `allow` 也不例外（已覆盖测试）

### Fixed
- **确认超时与并发排队超时的定时器被 `unref()`**：这两个定时器守护的都是「有远端调用正在
  等结果」的在途请求，unref 意味着进程可能在请求得到结果前退出。生产环境因 HTTP server
  撑着事件循环而不显形，但语义是错的，已移除。
  （SSE 心跳定时器仍保留 unref——它是纯后台保活，不应阻止进程退出）
- 确认提示的队列计数把当前请求自己算了进去，只有一个请求时显示「还有 1 个请求在等待」

### Security note
本审查作用于**文件类工具的路径参数**。`local_bash` 执行的是任意 shell 命令，
其命令内容不在审查范围内——把 shell 交给 agent 本身即意味着信任。
若需要更强的隔离，应在容器或受限账户下运行本服务。

### Migration
默认策略是 `absolutePath: confirm` + `sensitiveFile: confirm` + `nonInteractive: deny`。
这意味着**无 TTY 部署下，绝对路径与敏感文件访问将被拒绝**（调用方会收到明确的、
指引改用相对路径的错误信息）。要恢复 v2.3.0 行为，在配置文件中设：
```json
{ "security": { "absolutePath": "allow", "sensitiveFile": "allow" } }
```

---

## [2.3.0] - 2026-07-26

### Added — 配置文件与可插拔鉴权
- **配置文件支持**：`ailycode.config.json`（支持 `//` 与 `/* */` 注释）或 `ailycode.config.js`，
  也可用 `AILYCODE_CONFIG` 指定路径。三层合并：内置默认值 < 配置文件 < 环境变量
  - `AILYCODE_CONFIG` 指向的文件不存在时直接报错，不静默回落到默认值
  - 未知配置键在启动时告警并列出键名；非法值拒绝启动并指名具体项与期望格式
  - `DEFAULTS` 同时充当 schema，新增配置项只需改一处
- **鉴权字段可自定义**：`auth.userHeader` 决定承载用户标识的请求头，不再硬编码 `x-aily-user`；
  无法自定义请求头的平台可用 `auth.userQueryParam` 改走 query 参数（`/sse?user=alice`）
- **鉴权模式三选一**（`auth.mode`）：
  - `pin` — 默认，行为同 v2.2.0
  - `header` — 信任上游身份，携带非空身份字段即放行，无需 PIN
  - `none` — 完全关闭鉴权（旧变量 `AILYCODE_DISABLE_AUTH=true` 等价于此，仍兼容）
- **多用户并发在线**：`auth.multiUser=true` 时允许最多 `maxUsers` 个用户同时认证，
  超出按最久未活跃淘汰；默认 `false` 保持 v2.x 的单用户顶替行为
- 新增 `ailycode.config.example.json`，逐项带注释说明

### Added — 日志
- 新增 `lib/logger.js`：5 级别（error/warn/info/debug/trace）、两种格式（pretty / json）、
  可选文件输出、子 logger（`child()`）
- 日志改为「稳定事件名 + 结构化字段」，便于按 `event` 聚合；每个 JSON-RPC 请求带
  `reqId` + `sessionId`，可串起一次调用的全部日志
- 敏感字段自动脱敏：字段名匹配 `pin|password|secret|token|authorization|cookie` 一律输出 `***`；
  `Error` 值自动拆成 message，stack 仅在 debug 及以上输出
- 文件输出永不含 ANSI 颜色码；PIN 只出现在给人看的启动横幅，不进入任何日志行
- `level=debug` 输出每个工具的 `tool_detail`（解析后的绝对路径、命中数、耗时等）
- `transport.js` 中直接 `process.stderr.write` 的日志全部并入 logger

### Added — 并发
- 新增 `lib/util/concurrency.js`：`Semaphore`（槽位交接语义，避免 release 与 acquire 之间被插队）、
  `mapLimit`、`yieldToEventLoop`
- `registry.executeTool` 增加两道并发闸门：全局工具数（`maxConcurrentTools`）与
  bash 子进程数（`maxConcurrentBash`）。获取顺序固定为 bash → 全局——反过来的话排队中的
  bash 会占着全局槽位干等，把其他工具饿死
- 排队超过 `queueTimeoutMs` 返回明确的「服务繁忙」错误，而不是让调用方无限挂起
- `/health` 暴露两个闸门的 `active` / `queued` 实时水位与进程内存占用

### Changed — 全面异步化（本次性能改造的核心）
- `local_search_files` / `local_list_dir` / `local_file_*` / `local_diff` / `local_apply_patch`
  的全部 `fs` 同步调用改为 `fs/promises`
  - 此前一次大目录搜索会独占事件循环数百毫秒到数秒，期间 SSE 服务无法响应任何请求
  - 搜索改为：异步遍历 + 按 `searchConcurrency` 并发读取 + 每批让出事件循环 +
    `searchTimeoutMs` 时间预算（超时返回已有结果并标记 `timedOut`）
  - 实测（4008 文件 × 300 行 ≈ 120 万行全量搜索，同时探测 `/health`）：
    | | 搜索耗时 | /health p95 | /health 最大延迟 |
    |---|---|---|---|
    | v2.2.0 同步 | 538ms | 525ms | 525ms |
    | v2.3.0 异步 | 320ms | 5ms | 14ms |
- `local_list_dir` 新增 `listMaxEntries` 上限（默认 20000）：此前对 node_modules 之类目录
  递归会长时间卡死并撑爆内存，现在到达上限即截断并返回 `truncated: true`
- 新增 `lib/util/proc.js` 统一子进程执行；`local_bash` 与 git 工具共用，git 补上 30s 超时保护
- SSE 连接新增心跳注释帧（`server.sseKeepAliveMs`，默认 25s）+ `X-Accel-Buffering: no`，
  避免被 nginx / 云网关按空闲超时掐断

### Fixed
- **Windows 盘符大小写导致合法路径被误判越界**：以小写盘符（`d:\proj`）为工作目录启动时，
  `realpath` 返回磁盘上真实大小写（`D:\proj`），边界检查用大小写敏感的 `startsWith` 比较，
  使项目内的正常文件全部被拒。现在启动时用 `realpathSync.native` 规范化 PWD，
  且 Windows 上的边界比较改为大小写不敏感
- **bash 超时只杀 shell、不杀子孙进程**：原注释声称「SIGKILL 杀全组」但实现并未如此，
  超时后子进程会变成孤儿继续占用资源。现在 POSIX 下建独立进程组并 `kill(-pid)`，
  Windows 下用 `taskkill /T /F`
- **bash 输出截断标记被二次切掉**：先拼接 `[... 输出已截断 ...]` 再 `slice(0, MAX)`，
  标记必然被切掉，导致截断静默发生。同时累积逻辑会超出上限一个 chunk
- **notification 回推 `data: null`**：无 `id` 的 JSON-RPC 通知按协议不应有响应，
  此前仍会向 SSE 推一条 `data: null`
- **POST body 无大小上限**：新增 `server.maxBodyBytes`（默认 16MB），超限返回 413 而非撑爆内存
- PIN 比较改用 `crypto.timingSafeEqual`，避免计时侧信道逐字符试探
- 身份不再经由请求体的 `_meta` 传递：`extractUserInfo` 原先会回落到客户端可控的
  `params._meta`。虽然当前调用路径下该回落不可达，但属于易在后续改动中被激活的伪造面，
  现改为身份只从 SSE session 取，并作为显式参数传入 `handleMcpMethod`

### Removed
- `lib/audit.js`：v2.0.0 起就是三个空函数的空壳，却被 7 个工具文件调用，
  制造「有审计」的错觉。审计信息改由 logger 的 `tool_detail` 事件承载
- `lib/security/pwd.js` 的 `*Soft` 系列：其返回的 `outsidePwd` / `whitelisted` /
  `confirmRequired` 三个标志自 v2.0.0 起恒为 `false`，调用方对应的分支永远不会命中
- `resolveDirInPwd` 与 `resolveInPwd` 实现完全相同，前者保留为语义别名

### Migration
默认配置下行为与 v2.2.0 完全一致，无需改动即可升级。要用上新能力，把
`ailycode.config.example.json` 复制为 `ailycode.config.json` 后按需修改。

---

## [2.2.0] - 2026-07-26

### Removed
- **MCP stdio 传输模式移除**：只保留 HTTP（MCP SSE）单模
  - 原因：认证依赖 aily 平台注入的 `x-aily-user`，标准本地 MCP 客户端（Claude Desktop / Cursor）不注入该字段，开启鉴权时 stdio 必然认证失败，属不可用路径
  - `server.js`：删除 `readline` 依赖、`startMcpServer()` stdio 主循环、`mcp_stdio_*` 日志
  - `server.js`：`extractUserId()` 合并进 `extractUserInfo()`（stdio 专用的 `_meta` 提取路径不再需要单独函数）
  - `server.js`：`handleMcpMethod(method, params, id, request, sessionId)` → `handleMcpMethod(method, params, request)`，去掉两个未被使用的参数
  - `/health` 与 `/` 响应中的 `transports.stdio` 字段移除
- **`lib/http/` 目录删除**：v2.1.0 CHANGELOG 已声明移除但文件残留在仓库中（`routes.js` / `request.js` / `response.js`，共 330 行）。其中 `routes.js` 引用的 `auth.attemptLogin` 和 `config.SESSION_TTL_MS` 在 v2.1.0 就已不存在，一旦被 require 即崩溃。无任何模块引用，属死代码

### Fixed
- **工具 schema 与实现的参数名对齐（5 处）**：`server.js` 中 `MCP_TOOLS` 声明的参数名与 `lib/tools/` 实际读取的字段名不一致，AI 按 schema 传参会失效
  | 工具 | schema 声明 | 原实现读取 | 修复前后果 |
  |------|------|------|------|
  | `local_apply_patch` | `patch` | `args.patch_content` | 硬失败，必抛「需要 patch_content 参数」 |
  | `local_search_files` | `path` | `args.dir` | 静默忽略，永远搜 PWD 根目录 |
  | `local_git_status` | `path` | `args.workdir` | 静默忽略 |
  | `local_git_diff` | `path` | `args.workdir` | 静默忽略 |
  | `local_file_read` | `offset` / `limit` | `args.maxLines` | 静默忽略，无法分页读取 |
  统一以 schema 声明为准修改实现层
- `local_file_read` 实现 `offset` / `limit` 语义：`offset` 为 0-indexed 起始行（默认 0），`limit` 为最大行数（默认 1000，`-1` 读全部）；返回值新增 `offset` / `linesReturned` / `truncated` 三个字段，替代原先把「已截断」提示文本拼进 `content` 的做法
- **版本号硬编码漂移**：`serverInfo.version` 与启动横幅写 `2.1.0`，而 package.json / `/health` / `/` 写 `2.1.1`。新增 `config.VERSION`（从 `package.json` 读取）作为唯一来源，四处引用全部改为 `config.VERSION`

### Added
- schema 补全代码已支持但未声明的参数：`local_bash.timeout`、`local_list_dir.recursive` / `maxDepth`、`local_search_files.maxResults`、`local_git_diff.file`

---

## [2.1.1] - 2026-07-26

### Fixed
- **认证标识从 session_id 改为 user_id**：aily 平台每次调用分配不同 session_id，无法作为稳定认证标识
- 改用 `x-aily-user`（飞书 user_id）作为认证标识，同一用户多轮调用中该值稳定不变
- PIN 认证机制不变，仅改变认证绑定对象

### Changed
- `lib/auth.js`：`activeSession` → `activeUser`，`attemptAuth(pin, userId)` 替代 `(pin, sessionId)`
- `lib/auth.js`：`isAuthenticated(userId)` 替代 `isAuthenticated(sessionId)`，`getActiveSession()` → `getActiveUser()`
- `server.js`：`extractSessionId()` 删除，改为 `extractUserId()`（从 `_meta.x_aily_user` 提取）
- `server.js`：`handleMcpMethod` 参数 `sessionIdOverride` 改名 `sessionId`（仅用于 SSE 传输层路由，不再参与认证）
- `server.js`：auth 工具改用 `auth.attemptAuth(pin, userId)`，响应中 `session_id` → `user_id`
- `server.js`：所有日志 `session=` → `user_id=`
- `server.js`：`/health` 中 `activeSession` → `activeUser`
- `lib/sse/transport.js`：无需改动（SSE 的 sessionId 仍用于路由，与认证层 user_id 互不冲突）

---

## [2.1.0] - 2026-07-25

### Changed
- **HTTP REST 模式移除**：v2.0.2 的 `/api/auth/login`、`/api/tools/call` 等 REST 端点全部删除
- **新增 MCP SSE transport**：`/sse` + `/message` 端点，支持 aily 平台「连接服务」UI 接入
- 鉴权模块简化：移除 HTTP token 管理（`attemptLogin` / `httpTokens` / `cleanupExpiredTokens`）
- 错误分类移除 HTTP 相关（INVALID_REQUEST / UNAUTHORIZED 的 HTTP 版）

### Added
- `lib/sse/transport.js`：MCP SSE transport 完整实现
  - `handleSseConnect`：处理 GET /sse，建立长连接，发送 endpoint 事件
  - `handleSseMessage`：处理 POST /message，接收 JSON-RPC，通过 SSE 推送响应
  - 多会话支持：每个 SSE 连接独立 session ID
  - 自动从请求头提取 `x-aily-user` / `x-aily-email`
- `/health` 端点增强：返回 `transports.sse.sessions` 活跃连接数
- `/` 端点更新：modes 字段改为 `transports: { stdio, sse }`

### Removed
- `lib/http/` 目录全部：routes.js、request.js、response.js
- `auth.attemptLogin()` / `httpTokens` / `cleanupExpiredTokens()` 
- `config.SESSION_TTL_MS`（HTTP token 1h 过期已不需要）
- HTTP 端点：`POST /api/auth/login` / `POST /api/tools/call` / `GET /` / `GET /health` 旧版

### aily 平台接入方式
在 aily 对话框「连接服务」中添加 `http://<host>:9527/sse` 即可

---

## [2.0.2] - 2026-07-25

### Added
- 双模架构：MCP stdio + HTTP REST 共存
- `lib/auth.js` 扩展为双模鉴权（MCP session_id + HTTP token）
- `lib/http/` 三个文件：复用 v1.4.0 的 REST API 设计
- CORS 开放 `*`

### Fixed
- 所有 banner/日志改到 stderr（避免污染 MCP 的 stdout JSON-RPC 流）
- MCP readline close 事件不再 exit（让 HTTP 服务继续存活）

---

## [2.0.0] - 2026-07-24

### Changed
- 重构为纯 MCP stdio 模式（移除 HTTP 服务器）
- 新增 Session PIN 鉴权流程
- 10 工具 + 1 auth 工具

---

## [1.4.0] - 2026-07-23

### Added
- 三个工具原生化：`local_search_files` / `local_diff` / `local_apply_patch`
- PWD 软确认改造（三层信任模型）
- 新增 `local_confirm_external` 工具
- skill.json 重写（usage_policy + security_model）
- 测试 95+

---

## [1.2.0] - 2026-07-22

### Added
- 模块化重构：1409 行拆成 27 个文件，单文件 ≤150 行

---

## [1.0.0] - 2026-07-20

### Added
- 初版：本地桥接服务（10 工具 + 同步 POST）