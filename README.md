# ailyCode MCP v2.5.0 — MCP Streamable HTTP

本地 MCP（Model Context Protocol）服务，提供 15 个本地开发工具 + 1 个认证工具，通过 aily 平台或任意支持 MCP Streamable HTTP 的客户端远程连接。工具能力对齐 [OpenCode](https://opencode.ai/docs/tools/)。

## 快速开始
### 1、首先准备内网穿透或者反向代理工具

这是一个内网工具，要实现对外提供服务，则必须有一个外网端口，这是工具可用的前提。
### 2、安装依赖并启动服务

1、 在本地安装 Node.js 18+ 以及本项目源码，然后在项目根目录执行：

```bash
npm install
node server.js          # 控制台输出 PIN 与工具列表
```
2、 在外部服务中（以下以 aily 平台为例）添加MCP server

```
打开 [aily智能体列表](https://aily.feishu.cn/agents)，选择你需要添加工具的智能体，找到[技能] -> [工具] -> [右上角+号] -> [自定义工具]，填写以下内容：
```

> 名称：ailycode
> 描述：用于直接在用户的系统环境上进行coding编写和调试工作，打通沙箱限制。但是可能会因为调用频率问题被飞书阻挡报错，如果遇到报错请多次尝试
> 请求地址：自己的部署的外网地址，即 host:port/mcp
> 传输方式：HTTP Streaming


`如果服务启动成功，则可以正常保存，否则会报错。`

3、在对话中使用工具

需要在对话中明确让agent使用ailycode-mcp，经过验证，只需要在每个任务的提示词头部加入
> 通过ailycode-mcp来阅读项目文件，目前项目[写项目情况]，但是发现一个小错误，[写需要agent修复的内容或者执行的任务要求]，你需要根据ailycode-mcp查看部署在用户机器上的源码情况，[描述具体内容]。服务绝对是可用的，你不能够通过查看自己已有的文件去判断，必须通过工具拿到实时源码

![ailycode-mcp测试图片](.docs\ailycode-mcp测试图片.png)


## 全局安装
如果需要全局使用，或者使用任意位置的终端运行此mcp，可以在项目源码目录执行以下命令
```bash
npm install -g
```
然后可在任意位置以 ailycode 启动服务，项目目录继承终端目录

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
| `security.questionTimeoutMs` | 默认 120000 / `null` | `local_ask_user` 等待作答时长；`null`=无限等待，新提问到达会抢占 |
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

### 兼容性

控制错误信息如何返回给 agent。某些 MCP 平台会丢弃 `isError` 响应的详情，agent 只能看到"工具出错"而不知道原因。

```jsonc
{
  "compatibility": {
    "errorMode": "result"   // result | throw | message
  }
}
```

| 模式 | 行为 | agent 可见性 |
|------|------|:-:|
| `result`（默认） | 按 MCP 规范以 `isError: true` + JSON 内容返回。标准行为 | 取决于平台 |
| `throw` | 抛异常，走 JSON-RPC `error` 字段返回。平台透传 `error.message` | ✅ |
| `message` | 包装为成功的工具响应，错误原因直接写入文本内容，不含 `isError` 标记 | ✅ |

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
| `AILYCODE_ERROR_MODE` | `compatibility.errorMode` |
| `AILYCODE_ABSOLUTE_PATH` / `AILYCODE_SENSITIVE_FILE` / `AILYCODE_WEBFETCH` | `security.absolutePath` / `sensitiveFile` / `webfetch` |
| `AILYCODE_NON_INTERACTIVE` / `AILYCODE_CONFIRM_TIMEOUT_MS` / `AILYCODE_QUESTION_TIMEOUT_MS` | `security.*` 对应项；`AILYCODE_QUESTION_TIMEOUT_MS` 可设为 `null` 表示无限等待 |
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
| `local_ask_user` | `question`, `options?`, `context?` | 在终端向操作者提问 |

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

等待时长由服务端 `security.questionTimeoutMs` 决定（agent 传入的 `timeout` 不再生效）。
设为 `null` 时无限等待——此时若又有新的提问/确认到达，会**抢占**当前未作答的提问，
被抢占方返回 `{ answered:false, reason:'preempted' }`，可在稍后重新发起。
提问不占用并发槽位：它可能等待数分钟却不消耗机器资源。

服务在 MCP `initialize` 响应里通过 `instructions` 字段注入工作约定（用相对路径、
拿不准先问、找文件用 glob、多步任务先列清单），让这些成为 agent 的默认习惯而非事后纠正。

## 终端界面（TUI）

有 TTY 环境（前台运行）启动时自动进入双面板 TUI（[blessed](https://github.com/chjj/blessed) 现成组件实现，
无 TTY 的 systemd / pm2 / nohup 部署自动回落原有 readline 行为，零配置）：

```
╭── ailyCode MCP v2.5.0 ────────────────────────────────────────────╮
│ 端点 http://0.0.0.0:9527/mcp · 工作目录 … · 鉴权 pin · PIN …      │
├──────────── 左：交互 ───────────────┬──────── 右：活动日志 ────────┤
│ ⚠️ 需要确认 · 绝对路径访问           │ 14:32:05 客户端 ou_xxx 读取… │
│ 调用方: ou_7f3a91c2 · 14:32:05     │ 14:32:05 → 返回 1000 行      │
│ 工具: local_file_read               │ …                           │
│ 参数: path = .env.production       │ ← 自带滚动条 + 滚轮/PgUp/PgDn │
│ 命中: dotenv                       │                              │
├─────────────────────────────────────┴──────────────────────────────┤
│ 回答客户端提问（⚠️ 确认）                                          │
│ 输入编号选择或自由作答，Enter 提交                                 │
╰────────────────────────────────────────────────────────────────────╯
```

- **左面板**：`local_ask_user` 提问与[边界确认](#执行边界审查)共用，串行展示（仅第一个可见，其余排队）；
  空闲时显示 `user_say` 缓冲状态。确认类选项渲染为**可点击项**——鼠标点选即可
  `本次允许 / 拒绝 / 始终允许 / 始终拒绝`，无需再输入 y/n/a/d 符号（键盘输入编号仍可用）
- **右面板**：blessed `log` 组件，人话活动日志流（时间 + 调用方 + 动作 + 关键入参 + 结果），
  自带滚动条、鼠标滚轮与 PgUp/PgDn 滚动；TUI 激活时工程日志不再写 stderr（避免冲垮界面），仍按 `log.file` 落盘。
  **活动日志同步落盘**：右面板的每一条（`📥 暂存` / `📤 注入` / 工具调用 / 确认决策等）都会以 `tui_activity` 事件
  写入工程日志文件（`msg` 字段 + 可选结构化字段），事后可在 `logs/ailycode.log` 里 `grep tui_activity` 全量追溯
- **选中与复制**：为启用滚轮滚动，TUI 开启了终端鼠标追踪（SGR 模式）。此时**按住 Shift 拖拽**
  即为原生文本选中，**Ctrl+Shift+C**（Windows Terminal / VS Code）/ **Cmd+C**（macOS）复制；
  松开 Shift 后滚轮照常滚动。底部也常驻一行操作提示
- **底部输入框常驻**：
  - 有提问时 → 点击左面板选项，或输入编号/自由文本后回车作答
  - **`Tab` 切换输入框用途**：提问挂起时也能切到「提示词注入缓冲」，输入内容回车暂存 `user_say`，
    再按 `Tab` 切回作答（确认挂起期间写动态提示词由此实现）
  - 空闲时 → 输入内容回车进入 `user_say` 缓冲（`Esc` 清空），下一次 `tools/call` 时注入工具响应：
    ① 结果 JSON 新增 `user_say` 字段（结构化）；② 追加独立【操作者注入提示词】文本块（保证 agent 可见）。
    原子消费、一次性，缓冲为空则不插入；注入日志会写明完整内容。server 的 `initialize` 指令也已告知
    agent 优先遵从 `user_say`——可用于向 agent 动态注入提示词
  - `Ctrl+C` 走服务优雅关闭流程

> Windows 下建议在 Windows Terminal / VS Code 集成终端运行（旧版 cmd.exe 边框字形可能不全）。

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
    ├── terminal.js       ← 终端交互代理（单 readline / 单串行队列，非 TUI 兜底）
    ├── streamable-http/transport.js  ← MCP Streamable HTTP transport
    ├── tui/              ← 双面板 TUI（blessed）：左交互 / 右活动日志 / 常驻输入框 + user_say 缓冲
    │   ├── index.js      ← 入口：TTY 检测、blessed 布局、prompt/log/consumeUserSay 等接口
    │   └── logfmt.js     ← 工具调用 → 人话描述（纯函数）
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
