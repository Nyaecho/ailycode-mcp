# ailyCode MCP v2.5.0 — MCP Streamable HTTP

本地 MCP（Model Context Protocol）服务，提供 15 个本地开发工具 + 1 个认证工具，通过 aily 平台或任意支持 MCP Streamable HTTP 的客户端远程连接。工具能力对齐 [OpenCode](https://opencode.ai/docs/tools/)。

## 核心变更（v2.4.0 → v2.5.0）

| 变化 | 内容 |
|------|------|
| ✨ 新增 | `local_glob` 按模式找文件、`local_webfetch` 从本机抓取网页 |
| ✨ 新增 | `local_todo_write` / `local_todo_read` 会话级任务清单 |
| ✨ 新增 | `local_ask_user` — agent 拿不准时在**终端**向操作者提问 |
| ✨ 新增 | MCP `instructions` 全局引导：把「用相对路径」「拿不准就问」变成 agent 默认习惯 |
| ⬆️ 升级 | `local_apply_patch` 支持多文件结构化格式（增删改移，两阶段提交） |
| ⬆️ 升级 | glob 引擎支持 `**` / `{a,b}` / `[abc]`，`local_search_files` 的 include 一并受益 |
| 🐛 修复 | 敏感文件模式漏掉 `prod.env` 这类命名；webfetch 同源重定向重复确认 |

历史版本：v2.4.0 执行边界审查与终端确认 · v2.3.0 配置文件、可插拔鉴权、结构化日志、全面异步化。详见 [CHANGELOG.md](CHANGELOG.md)。

## 快速开始

```bash
npm install
node server.js          # 控制台输出 PIN 与工具列表
```

在 aily 对话框「连接服务」中添加 `http://<host>:9527/mcp`，然后在对话中调用 `auth` 工具传入 PIN。

## 配置

三层合并，优先级由低到高：**内置默认值 < 配置文件 < 环境变量**。

配置文件查找顺序：
1. `$AILYCODE_CONFIG` 指定的路径（指定了却不存在 → 直接报错，不静默回落）
2. `./ailycode.config.json`（支持 `//` 与 `/* */` 注释）
3. `./ailycode.config.js`（导出对象，或返回对象的函数）

完整示例见 [ailycode.config.example.json](ailycode.config.example.json)。未知配置键会在启动时告警，非法值直接拒绝启动并指名具体哪一项。

### 鉴权

`auth.mode` 三选一：

| 模式 | 行为 | 适用场景 |
|------|------|----------|
| `pin`（默认） | 客户端调 `auth` 工具验证 PIN，通过后其身份被登记 | aily 平台标准接入 |
| `header` | 只要请求携带非空身份字段即放行，不需要 PIN | 网关 / 平台已完成鉴权，本服务只做透传 |
| `none` | 完全关闭鉴权 | 仅限本机开发 |

身份字段名由 `auth.userHeader` 决定（默认 `x-aily-user`），可改成任意请求头：

```jsonc
{
  "auth": {
    "mode": "pin",
    "userHeader": "x-forwarded-user",   // 换成自己网关注入的头
    "userQueryParam": "user"            // 无法设请求头时改用 /mcp?user=alice
  }
}
```

身份每次从当前请求的请求头中实时提取——**POST body 里的任何身份字段都不被采信**，无法伪造。Streamable HTTP 无服务端 session，每次请求独立读取身份。

`auth.multiUser=true` 时允许最多 `maxUsers` 个用户同时在线，超出按最久未活跃淘汰；默认 `false` 保持单用户（新认证顶替旧用户）。

### 日志

```jsonc
{
  "log": {
    "level": "info",      // error | warn | info | debug | trace
    "format": "json",     // pretty（人读）| json（供 Loki / ELK 采集）
    "file": "logs/ailycode.log",
    "color": true
  }
}
```

- 每条日志是「稳定事件名 + 结构化字段」，便于按 `event` 聚合检索
- 每个 JSON-RPC 请求带 `reqId` + `sessionId`，可串起一次调用的全部日志
- `pin` / `token` / `password` / `authorization` 等字段名自动脱敏为 `***`
- 文件输出永不带颜色码；PIN 只出现在给人看的启动横幅，不进入任何日志行
- `level=debug` 会额外输出每个工具的 `tool_detail`（解析后的绝对路径、命中数、耗时等）

### 执行边界审查

工作目录内的操作**应使用相对路径**。传绝对路径、或访问敏感文件时，服务端终端会弹出确认，
远端调用挂起等待操作者决策：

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
> 
```

| 配置项 | 取值 | 说明 |
|---|---|---|
| `security.absolutePath` | `confirm`（默认）/ `allow` / `deny` | 调用方传绝对路径时的处置 |
| `security.sensitiveFile` | `confirm`（默认）/ `allow` / `deny` | 命中敏感模式时的处置 |
| `security.webfetch` | `confirm`（默认）/ `allow` / `deny` | `local_webfetch` 访问网络时的处置 |
| `security.nonInteractive` | `deny`（默认）/ `allow` | 无 TTY 时的兜底 |
| `security.confirmTimeoutMs` | 默认 60000 | 无人应答按拒绝处理 |
| `security.questionTimeoutMs` | 默认 120000 | `local_ask_user` 等待作答时长 |
| `security.searchSkipSensitive` | 默认 `true` | 搜索跳过敏感文件 |

网络访问按 **origin**（协议+主机+端口）确认与记忆：同站换路径不重复打扰，
但重定向跳到新 origin 会再确认一次——否则一次批准会被跳转带去内网的其他目标。

行为要点：

- **串行**：多个并发调用同时要确认时排队逐个询问，终端输出不会互相穿插
- **不占槽位**：审查发生在并发闸门之前，等待确认的调用不会拖住其他工具
- **可记忆**：`a` / `d` 记住该路径的决策直到服务重启
- **有兜底**：无 TTY（systemd / nohup / pm2 / Docker 无 `-it`）时按 `nonInteractive` 处置，
  默认拒绝，调用方收到指引改用相对路径的明确错误
- **PWD 边界是硬墙**：越界一律直接拒绝，不询问、不可通过确认绕过，即便三项策略全设为 `allow`
- 敏感文件审查作用于会读写文件内容的工具：`file_read` / `file_write` / `file_edit` / `diff` / `apply_patch`

> **覆盖范围**：本审查作用于文件类工具的路径参数。`local_bash` 执行的是任意 shell 命令，
> 其命令内容不在审查范围内——把 shell 交给 agent 本身即意味着信任。需要更强隔离的话，
> 应在容器或受限账户下运行本服务。

要恢复 v2.3.0 的无审查行为：`{"security": {"absolutePath": "allow", "sensitiveFile": "allow"}}`。

### 并发

```jsonc
{
  "concurrency": {
    "maxConcurrentTools": 8,   // 同时执行的工具数上限
    "maxConcurrentBash": 4,    // bash 子进程数上限（是上一项的子集）
    "queueTimeoutMs": 30000    // 排队超时后返回「服务繁忙」，而非无限挂起
  }
}
```

闸门获取顺序固定为 bash → 全局，避免排队中的 bash 占着全局槽位把其他工具饿死。`/health` 实时暴露两个闸门的 `active` / `queued` 水位。

### 环境变量

| 变量 | 对应配置 |
|------|----------|
| `AILYCODE_CONFIG` | 配置文件路径 |
| `AILYCODE_HOST` / `AILYCODE_PORT` | `server.host` / `server.port` |
| `AILYCODE_AUTH_MODE` | `auth.mode` |
| `AILYCODE_PIN` | `auth.pin` |
| `AILYCODE_USER_HEADER` / `AILYCODE_EMAIL_HEADER` | `auth.userHeader` / `auth.emailHeader` |
| `AILYCODE_USER_QUERY_PARAM` | `auth.userQueryParam` |
| `AILYCODE_MULTI_USER` / `AILYCODE_MAX_USERS` | `auth.multiUser` / `auth.maxUsers` |
| `AILYCODE_LOG_LEVEL` / `AILYCODE_LOG_FORMAT` / `AILYCODE_LOG_FILE` / `AILYCODE_LOG_COLOR` | `log.*` |
| `AILYCODE_MAX_CONCURRENT_TOOLS` / `AILYCODE_MAX_CONCURRENT_BASH` / `AILYCODE_QUEUE_TIMEOUT_MS` | `concurrency.*` |
| `AILYCODE_ABSOLUTE_PATH` / `AILYCODE_SENSITIVE_FILE` / `AILYCODE_WEBFETCH` | `security.absolutePath` / `sensitiveFile` / `webfetch` |
| `AILYCODE_NON_INTERACTIVE` / `AILYCODE_CONFIRM_TIMEOUT_MS` / `AILYCODE_QUESTION_TIMEOUT_MS` | `security.*` 对应项 |
| `AILYCODE_SEARCH_SKIP_SENSITIVE` | `security.searchSkipSensitive` |
| `AILYCODE_PWD` | `tools.pwd`（安全边界目录） |
| `AILYCODE_BASH_TIMEOUT_MS` / `AILYCODE_SEARCH_TIMEOUT_MS` | `tools.*` |
| `AILYCODE_DISABLE_AUTH=true` | 等价于 `auth.mode=none`（v2.x 遗留变量，仍兼容） |
| `NO_COLOR` | 关闭日志颜色 |

## 工具列表（16 个）

| 工具 | 参数 | 说明 |
|------|------|------|
| `auth` | `pin` | 认证工具（`mode=pin` 时使用） |
| `local_bash` | `command`, `workdir?`, `timeout?` | 执行 shell 命令；超时杀整棵进程树 |
| `local_file_read` | `path`, `offset?`, `limit?` | 读取文件（`limit=-1` 读全部） |
| `local_file_write` | `path`, `content` | 写入文件 |
| `local_file_edit` | `path`, `old_string`, `new_string`, `replace_all?` | 字符串替换编辑 |
| `local_list_dir` | `path?`, `recursive?`, `maxDepth?` | 列出目录；超出条目上限标记 `truncated` |
| `local_glob` | `pattern`, `path?`, `limit?` | 按 glob 找文件，按修改时间倒序 |
| `local_search_files` | `pattern`, `path?`, `include?`, `maxResults?` | 内容搜索；有时间预算，超时标记 `timedOut` |
| `local_git_status` | `path?` | git 状态 |
| `local_git_diff` | `path?`, `staged?`, `file?` | git diff |
| `local_diff` | `path_a`, `path_b` | 文件 diff |
| `local_apply_patch` | `patch`, `path?` | 应用 patch；支持多文件结构化格式与 unified diff |
| `local_webfetch` | `url`, `format?`, `timeout?` | 从本机抓取网页/接口，可转 text / markdown |
| `local_todo_write` | `todos` | 写入会话任务清单 |
| `local_todo_read` | — | 读回会话任务清单 |
| `local_ask_user` | `question`, `options?`, `context?`, `timeout?` | 在终端向操作者提问 |

所有路径参数均受 `tools.pwd` 边界约束，越界直接报错；`realpath` 二次校验防 symlink 逃逸。
路径应使用相对写法，绝对路径与敏感文件会触发[终端确认](#执行边界审查)。

### 找文件 vs 搜内容

`local_glob` 只看路径不读内容，`local_search_files` 读内容做正则匹配。
「有哪些 `.ts` 文件」用前者，快一个量级；「哪些文件里写了 `useEffect`」才用后者。

```jsonc
{ "pattern": "src/**/*.{ts,tsx}" }          // glob：支持 ** 跨目录、{a,b} 多选、[abc] 字符类
{ "pattern": "useEffect", "include": "*.tsx" }  // search：include 现在也支持 ** 与路径匹配
```

### 多文件 patch

`local_apply_patch` 按内容自动识别格式。要改多个文件时用结构化格式：

```
*** Begin Patch
*** Add File: src/new.ts
+新文件的内容
*** Update File: src/old.ts
*** Move to: src/renamed.ts
@@ 用于定位的上下文串
 保留行
-删除行
+新增行
*** Delete File: src/gone.ts
*** End Patch
```

- 一次调用可新增 / 修改 / 删除 / 重命名多个文件，与 OpenCode、OpenAI 的 apply_patch 互通
- **两阶段提交**：所有操作先在内存中算完并校验，全部通过才落盘。任一步失败则整体不改动，
  不会留下改了一半的工作区
- `@@` 只给定位上下文、不带行号。若同一段内容在文件中出现多次，需补充上下文行使其唯一，
  否则报错而不是赌第一处
- patch 正文里的目标路径同样受边界审查与敏感文件确认约束

### agent 主动提问

`local_ask_user` 让 agent 在拿不准时向终端前的操作者发问，而不是猜：

```
════════════════════════════════════════════════════════════════
  ❓ Agent 提问
────────────────────────────────────────────────────────────────
  调用方: ou_7f3a91c2
  问题:   要把配置写到 config.json 还是 config.local.json？
  背景:   两个文件都存在，且内容不同
  超时:   120s 后按未作答返回
────────────────────────────────────────────────────────────────
  [1] config.json
  [2] config.local.json
  输入编号选择，或直接输入自由文本作答
════════════════════════════════════════════════════════════════
> 
```

无 TTY、超时或操作者不作答时返回 `answered:false` 并附上后续建议，而不是抛错——
抛错会让 agent 误判为工具故障，返回结构化结果才能引导它退回到在对话里问用户。

提问与[边界确认](#执行边界审查)共用同一条终端队列，两者不会互相穿插。
提问不占用并发槽位：它可能等待数分钟却不消耗机器资源。

服务在 MCP `initialize` 响应里通过 `instructions` 字段注入工作约定（用相对路径、
拿不准先问、找文件用 glob、多步任务先列清单），让这些成为 agent 的默认习惯而非事后纠正。

## HTTP 端点

| 端点 | 说明 |
|------|------|
| `POST /mcp` （或 `POST /`） | 接收 JSON-RPC 请求，返回 JSON 或 SSE 流。流式响应（`Accept: text/event-stream`）启用 Server-Sent Events |
| `OPTIONS /` | CORS 预检 |
| `GET /health` | 健康检查：认证摘要、并发水位、内存占用 |
| `GET /` | 服务信息 |

## MCP 协议

- 协议版本：`2026-07-28`（向下兼容 `2024-11-05` / `2025-03-26` / `2025-11-25`）
- 传输：Streamable HTTP（`POST /mcp` 单端点）
- 协议会话无状态，每次请求携带 `MCP-Protocol-Version` 头声明版本

## 文件结构

```
ailycode-mcp/
├── server.js                     ← Streamable HTTP 入口 + MCP 工具 schema + JSON-RPC 路由
├── ailycode.config.example.json  ← 配置示例（复制为 ailycode.config.json 使用）
└── lib/
    ├── config.js         ← 三层配置合并 + 校验
    ├── logger.js         ← 结构化分级日志
    ├── auth.js           ← 三模式鉴权 + 多用户
    ├── terminal.js       ← 终端交互代理（单 readline / 单串行队列）
    ├── streamable-http/transport.js  ← MCP Streamable HTTP transport
    ├── security/
    │   ├── pwd.js        ← PWD 边界（硬墙，跨平台大小写安全）
    │   ├── sensitive.js  ← 敏感文件模式匹配
    │   ├── guard.js      ← 执行边界审查判定（含 patch 内嵌路径）
    │   └── consent.js    ← 边界确认闸门（超时 / 按 subject 记忆）
    ├── util/
    │   ├── concurrency.js ← 信号量 / mapLimit / 事件循环让出
    │   ├── glob.js        ← glob 匹配引擎（** / {a,b} / [abc]）
    │   ├── html.js        ← HTML → 文本 / Markdown
    │   └── proc.js        ← 子进程执行 + 超时杀进程树
    └── tools/
        ├── registry.js     ← 15 工具注册 + 并发闸门
        ├── patch-format.js ← 两种 patch 格式的解析与应用
        ├── bash.js / file.js / list-dir.js / glob.js
        ├── search.js / git.js / diff.js / apply-patch.js
        └── webfetch.js / todo.js / question.js
```

## 测试

**221/221 全过**（96 项集成 + 44 项终端确认 + 81 项新增工具）。

集成覆盖：PIN/header/none 三种鉴权模式、自定义身份字段、query 参数身份、多用户并发与淘汰、配置校验与未知键告警、日志级别/JSON 格式/文件输出/脱敏、并发闸门与排队超时、事件循环非阻塞（与同步实现 A/B 对照）、超时杀进程树、请求体上限、无 TTY 下的边界审查。

终端确认覆盖：y/n/a/d 四种应答、直接回车默认拒绝、决策记忆与按路径隔离、超时拒绝、并发确认串行化、敏感文件读写确认、绝对路径与敏感文件合并询问、搜索跳过敏感文件、正常相对路径零打扰、PWD 边界不可绕过、确认不占用并发槽位。

新增工具覆盖：19 个 glob 模式的匹配语义、glob 排序/限流/跳目录规则、todo 增删读与按用户隔离、ask_user 的自由文本/编号选择/空答/超时/无 TTY 五种路径、提问与确认共用队列不穿插、多文件 patch 的增删改移、两阶段提交在失败时不留残迹、`@@` 锚点消歧、patch 内嵌路径的越界与敏感拦截、HTML 转换、webfetch 的 origin 确认与记忆、同源跳转不重问、跨 origin 跳转重新确认、超大响应截断、非 http 协议拒绝。

并行改造效果（4008 文件 × 300 行 ≈ 120 万行全量搜索，同时探测 `/health`）：

| | 搜索耗时 | `/health` p95 | `/health` 最大延迟 |
|---|---|---|---|
| v2.2.0 同步实现 | 538ms | 525ms | 525ms |
| v2.3.0 异步实现 | **320ms** | **5ms** | **14ms** |
