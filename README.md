# ailyCode MCP v2.4.0 — MCP SSE（HTTP）

本地 MCP（Model Context Protocol）服务，提供 10 个本地开发工具 + 1 个认证工具，通过 aily 平台或任意支持 MCP SSE 的客户端远程连接。

## 核心变更（v2.3.0 → v2.4.0）

| 变化 | 内容 |
|------|------|
| 🛡 新增 | 执行边界审查：绝对路径与敏感文件访问需服务端操作者在**终端**确认 |
| 🛡 新增 | 确认串行排队、超时自动拒绝、无 TTY 兜底、按路径记忆决策 |
| 🛡 新增 | `local_search_files` 默认跳过敏感文件，不再可能带出 `.env` 内容 |

上一版（v2.2.0 → v2.3.0）：配置文件、可插拔鉴权、结构化日志、全面异步化。详见 [CHANGELOG.md](CHANGELOG.md)。

## 快速开始

```bash
npm install
node server.js          # 控制台输出 PIN 与工具列表
```

在 aily 对话框「连接服务」中添加 `http://<host>:9527/sse`，然后在对话中调用 `auth` 工具传入 PIN。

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
    "userQueryParam": "user"            // 无法设请求头时改用 /sse?user=alice
  }
}
```

身份在建立 SSE 连接（`GET /sse`）时从请求头读取并绑定到 session，之后每次调用都从 session 取——**POST body 里的任何身份字段都不被采信**，无法伪造。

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
| `security.nonInteractive` | `deny`（默认）/ `allow` | 无 TTY 时的兜底 |
| `security.confirmTimeoutMs` | 默认 60000 | 无人应答按拒绝处理 |
| `security.searchSkipSensitive` | 默认 `true` | 搜索跳过敏感文件 |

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
| `AILYCODE_ABSOLUTE_PATH` / `AILYCODE_SENSITIVE_FILE` | `security.absolutePath` / `security.sensitiveFile` |
| `AILYCODE_NON_INTERACTIVE` / `AILYCODE_CONFIRM_TIMEOUT_MS` | `security.nonInteractive` / `security.confirmTimeoutMs` |
| `AILYCODE_SEARCH_SKIP_SENSITIVE` | `security.searchSkipSensitive` |
| `AILYCODE_PWD` | `tools.pwd`（安全边界目录） |
| `AILYCODE_BASH_TIMEOUT_MS` / `AILYCODE_SEARCH_TIMEOUT_MS` | `tools.*` |
| `AILYCODE_DISABLE_AUTH=true` | 等价于 `auth.mode=none`（v2.x 遗留变量，仍兼容） |
| `NO_COLOR` | 关闭日志颜色 |

## 工具列表（11 个）

| 工具 | 参数 | 说明 |
|------|------|------|
| `auth` | `pin` | 认证工具（`mode=pin` 时使用） |
| `local_bash` | `command`, `workdir?`, `timeout?` | 执行 shell 命令；超时杀整棵进程树 |
| `local_file_read` | `path`, `offset?`, `limit?` | 读取文件（`limit=-1` 读全部） |
| `local_file_write` | `path`, `content` | 写入文件 |
| `local_file_edit` | `path`, `old_string`, `new_string`, `replace_all?` | 字符串替换编辑 |
| `local_list_dir` | `path?`, `recursive?`, `maxDepth?` | 列出目录；超出条目上限标记 `truncated` |
| `local_search_files` | `pattern`, `path?`, `include?`, `maxResults?` | 内容搜索；有时间预算，超时标记 `timedOut` |
| `local_git_status` | `path?` | git 状态 |
| `local_git_diff` | `path?`, `staged?`, `file?` | git diff |
| `local_diff` | `path_a`, `path_b` | 文件 diff |
| `local_apply_patch` | `path`, `patch` | 应用 unified diff patch |

所有路径参数均受 `tools.pwd` 边界约束，越界直接报错；`realpath` 二次校验防 symlink 逃逸。
路径应使用相对写法，绝对路径与敏感文件会触发[终端确认](#执行边界审查)。

## HTTP 端点

| 端点 | 说明 |
|------|------|
| `GET /sse` | 建立 SSE 长连接（此时读取身份字段），带心跳保活 |
| `POST /message?sessionId=xxx` | 提交 JSON-RPC 请求，同一 session 上的多个请求可并发 |
| `GET /health` | 健康检查：认证摘要、会话数、并发水位、内存占用 |
| `GET /` | 服务信息 |

## MCP 协议

- 协议版本：`2024-11-05`
- 传输：SSE（`GET /sse` 长连接 + `POST /message` 提交）

## 文件结构

```
ailycode-mcp/
├── server.js                     ← SSE 入口 + MCP 工具 schema + JSON-RPC 路由
├── ailycode.config.example.json  ← 配置示例（复制为 ailycode.config.json 使用）
└── lib/
    ├── config.js         ← 三层配置合并 + 校验
    ├── logger.js         ← 结构化分级日志
    ├── auth.js           ← 三模式鉴权 + 多用户
    ├── sse/transport.js  ← MCP SSE transport
    ├── security/
    │   ├── pwd.js        ← PWD 边界（硬墙，跨平台大小写安全）
    │   ├── sensitive.js  ← 敏感文件模式匹配
    │   ├── guard.js      ← 执行边界审查判定
    │   └── consent.js    ← 终端确认闸门（串行 / 超时 / 记忆）
    ├── util/
    │   ├── concurrency.js ← 信号量 / mapLimit / 事件循环让出
    │   └── proc.js        ← 子进程执行 + 超时杀进程树
    └── tools/
        ├── registry.js   ← 10 工具注册 + 并发闸门
        ├── bash.js / file.js / list-dir.js
        ├── search.js / git.js / diff.js / apply-patch.js
```

## 测试

**138/138 全过**（94 项集成 + 44 项终端确认交互）。

集成覆盖：PIN/header/none 三种鉴权模式、自定义身份字段、query 参数身份、多用户并发与淘汰、配置校验与未知键告警、日志级别/JSON 格式/文件输出/脱敏、并发闸门与排队超时、事件循环非阻塞（与同步实现 A/B 对照）、超时杀进程树、请求体上限、无 TTY 下的边界审查。

终端确认覆盖：y/n/a/d 四种应答、直接回车默认拒绝、决策记忆与按路径隔离、超时拒绝、并发确认串行化、敏感文件读写确认、绝对路径与敏感文件合并询问、搜索跳过敏感文件、正常相对路径零打扰、PWD 边界不可绕过、确认不占用并发槽位。

并行改造效果（4008 文件 × 300 行 ≈ 120 万行全量搜索，同时探测 `/health`）：

| | 搜索耗时 | `/health` p95 | `/health` 最大延迟 |
|---|---|---|---|
| v2.2.0 同步实现 | 538ms | 525ms | 525ms |
| v2.3.0 异步实现 | **320ms** | **5ms** | **14ms** |
