---
description: "面向模型的 bash 工具，供选择、配置或排查一次性命令执行、后台任务与沙箱升权的使用者与维护者阅读。"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-bash

[English](README.md) | 中文

## 概述

在本机或选中的 POSIX 主机上，每条命令都在新的 Bash 进程中运行。agent（智能体）收到 stdout、stderr 和退出标记，shell 状态不跨调用保留。Windows 客户端不必在本机安装 Bash 就能使用远程 Bash。只有本机命令才会收到受管的 `DSH_*` 环境变量，或在超时后转入后台。启用后台任务时，长时间运行的远程命令需显式指定 `run_in_background` 才会在后台运行。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

相对 `workdir` 以会话在目标机器上的工作目录为基准解析。单次调用的覆盖值与后台任务不会改变该目录。

使用 `pwsh` 执行器时，本插件只为[选中的远程主机](#running-on-a-remote-execution-host)提供 `bash`，不在本机执行 Bash。Web、VibeDev 和 `sdk-preset` 中的 Standard、PTC 和 Cordis 预设使用一次性 shell。Minimal 在本机保留持久 shell，远端仅提供前台运行的一次性 Bash。选择主机不会为 Chat 增加 shell。

### 最小配置

常用路径是执行器提供方、环境注册表与本工具；当 agent 需要后台运行命令时，再添加任务运行时。

```yaml
- name: '@deepseek-ai/dsh-bash-local'
- name: '@deepseek-ai/dsh-shell-env'
- name: '@deepseek-ai/dsh-tool-bash'

# Optional: background jobs
- name: '@deepseek-ai/dsh-jobs-local'
- name: '@deepseek-ai/dsh-tool-jobs'
```

即使只在远端使用，本插件也需要 `tools`、`shell`、`systemPrompt`、`shellEnv` 和 `workingDirectory`。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `remoteOnly` | `false` | 仅为选中的远程主机提供一次性 Bash，将本机的工具名留给持久 shell |
| `enableRunInBackground` | `true` | 组合中有 job 注册表时暴露 `run_in_background`；为 `false` 时拒绝强制后台调用 |
| `promoteOnTimeout` | `true` | 已登记为任务的本机前台命令超时后继续运行；不适用于远程命令 |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-tool-bash)是每个受支持字段及其 JSDoc 的穷尽式真源；生成的[工具目录](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-bash)携带完整参数 schema。

### 运行命令

以下命令和任务行为适用于本机。[远程调用](#running-on-a-remote-execution-host)的输出和超时规则不同。

工具执行 `bash -c <command>` 并返回合并后的输出。命令每次调用都运行在全新 shell 中，因此状态从不保留——请传 `workdir` 而不是 `cd`。非零退出以 `[exit code: N]` 报告给 agent 解读，而不是作为工具错误抛出。主动语态的 `description`（5–10 个词）在 UI 中标注该调用；schema 将它列在 `command` 前并要求模型先输出它，但不强制 JSON 成员顺序。`timeoutMs` 覆盖执行器的默认值与上限。超出执行器流上限的输出会被截断为尾部，完整输出保存到 spill 文件并报告其路径。工具描述要求 agent 在任何删除或移动前校验解析后的绝对目标路径，并用 `${VAR:?}` 保护此类路径中的变量。

<a id="running-long-commands-in-the-background"></a>
### 后台运行长时间命令

传入 `run_in_background: true` 会准入任务并立即返回 job id；限制准备可能仍在进行，且不设后台执行超时。进程可用前输出为空。任务取消会中止准备并停止随后返回的进程；启动失败使已准入任务以失败状态结算。agent 用 `job_output` 读取输出（除非 `wait: true`，否则非阻塞）、用 `job_list` 列出任务、用 `job_kill` 停止任务；完成的任务会在会话内通知拥有它的 agent。后台支持需要挂载通用任务运行时（`dsh-jobs-local`）及其控制工具（`dsh-tool-jobs`）。后台 job 把运行的非消费 `observed` 读取器交给 job 注册表作为拉式源；注册表按自己的节奏（`dsh-jobs-local` 的 `pumpPollMs`）把它们泵入 job 的输出环，Web 客户端由此流式看到实时输出，模型的 `job_output` 读取则经另一个游标消费同一份字节。读取器抛错只记录一次，该流就此停止，job 继续跑到自己的结算。输出环是尽力而为的实时预览：stdout 与 stderr 按轮询轮次复制，同一个轮询窗口内两条流的写入会先 stdout 后 stderr 出现，而不是按写入顺序。

### 前台命令即任务

组合中有 job 注册表时，前台命令一启动就登记到 `ctx.jobs`，调用等待该任务：命令在运行期间始终被列出、经 `job.list` 与 `job.follow` 流式观看，并可从 Web 任务列表停止。在超时内完成的命令返回普通前台结果，其任务记录随结果一起离开注册表，模型从不看到 id。超过超时仍在运行的命令继续作为它本来就是的那个任务运行，调用返回 `[still running after <timeoutMs>ms; moved to background job <id>]`，并以一次消费式读取带上目前为止的输出——`job_output` 恰好从此处接续。来自调用之外的杀停（人在界面上停止任务）会让前台结果在信号标记之前带上 `[stopped: <reason>]`，模型读到的是原因而不是命令失败；取消调用本身则杀掉任务。执行器在进程存在之前就失败时（例如沙箱无法隔离该命令），调用以该错误失败，`SANDBOX_UNAVAILABLE`、`SANDBOX_GRANT_DENIED` 这类结构化错误在工具结果中保留其错误码。登记是尽力而为的：`promoteOnTimeout: false`、缺少 job 注册表，或注册表在启动时拒绝该任务（持有者的任务上限、没有控制器）都会改为在执行器的 deadline 杀下运行命令，`timeoutMs` 参数描述也只在交接语义成立时才宣传它。

### 沙箱执行与升权

当已挂载的执行器约束命令（例如 `dsh-bash-sandbox`）时，被阻止的文件操作会报告为 `[sandbox: file access denied under <mode> mode]`——这是策略拒绝，不是命令失败。模型随后可以在同一轮次中用 `sandbox_permissions`（满足需要的最窄更宽模式）与一句 `justification` 重试完全相同的命令一次；该重试引发的审批提示就是用户同意的方式。只有发生真实拒绝后才请求更宽权限；被拒绝的升权对该命令即为最终结果。请求当前模式或更弱的模式是空操作：命令无需审批即以当前模式执行，因为沙箱永远不会收窄一次调用。未提供 `sandbox_permissions` 时，`justification` 可以省略、为空字符串或仅含空白；未指定模式却提供非空理由会被拒绝。重复当前生效模式时也可省略理由或提供空白理由。请求不同模式时必须提供非空理由；升权仍需审批。

<a id="running-on-a-remote-execution-host"></a>
### 在远程执行主机上运行

在 [switch 风格](../../experimental/tool-exec-host/README.zh.md#use-this-package)下，选中远程主机会隐藏所有本机 shell。只有所选 POSIX 主机的执行连接已通过认证、仍然有效且报告 `bash: true` 时，会话才会提供 `bash`。在 `read-only` 或 `workspace-write` 模式下，主机还须报告可完整约束命令且有可用的沙箱运行器。随附的守护进程在 Linux 上需要可用的 `bwrap`，不带 macOS 运行器。目标为 Windows、Bash 缺失或未报告、连接未验证时，会话都不提供 shell。受支持的文件工具另有检查。

工具随所选主机、目录、连接和会话沙箱模式而变。如果分发前其中任一项改变，旧调用即使已获批也会失败。切回本机后，预设的本机 shell 重新可用。切换目标不会迁移运行中的任务。

`bash` 声明 `host: 'bound'`。远程调用以空设备作为 stdin，使用守护进程的环境执行 `/usr/bin/env bash -c <command>`。工具不转发任何本机环境变量，包括 `DSH_*`。相对 `workdir` 以 `exec.host.cwd` 为基准解析；未指定时以守护进程的工作目录为准。目录不存在时以 `invalid arguments: workdir "<path>" is not a directory on host "<id>"` 失败。执行器的超时与各流字节上限仍然生效，输出还受主机的 `maxMessageBytes` 限制。目标提供沙箱信息时，前台结果会包含这些信息。远程调用有以下限制：

- **没有流式或部分输出。** 输出只在命令退出后到达。前台超时会请求取消，不等待远端确认停止。结果为 `[output truncated; full output: (unavailable)]`、`[timed out after <timeoutMs>ms]` 与 `[exit code: null]`；命令不会转为后台任务。
- **只返回输出的尾部。** 超出所保留尾部的输出会被丢弃，不会保存；需要完整输出时，请把输出重定向到文件并分段读取。
- **没有 PTY，仅支持 POSIX。** 命令在没有终端的情况下运行。显式发往 Windows 守护进程的调用以 `REMOTE_SHELL_UNSUPPORTED` 失败。

<a id="remote-background-commands"></a>
### 远程后台命令

启用 `enableRunInBackground` 并挂载任务注册表后，`run_in_background: true` 会登记远程任务并立即返回 `started background job <jobId>`。结果中的 `cwd` 是相对目标目录解析的 `workdir`。任务始终在原主机上运行，不设执行超时。Minimal 禁用此选项。

命令退出前任务没有输出：在此之前 `job_output` 报告 `[status: running]`，之后报告 stdout 与 stderr 的尾部以及 `exit code: <N>`；某条流超过 `maxOutputBytes` 或执行主机保留的尾部时还带有输出被丢弃的通知。命令在那边被信号结束时，任务以 `killed` 结束，详情为 `signal: <signal>`。前台调用会作为错误报告的失败——`workdir` 不存在、Windows 执行主机、执行主机不可达、目标无法约束该命令——会让任务以 `failed` 结束，消息相同。

`job_kill` 取消该执行主机上的这次运行。任务保持 `stopping`，直到执行主机确认命令启动的每个进程都已结束，然后以 `killed` 结束，详情为 `stopped on host "<id>"` 加上终止原因。若连接在确认之前断开，任务以 `failed` 结束，详情为 `the connection to host "<id>" ended before it confirmed that the command stopped, so whether the command still runs there is unknown: <reason>`。命令运行期间连接断开时，任务同样以 `failed` 结束，详情相同，只是改为说明连接 `ended before the command finished`。无法确认停止的执行主机 daemon 会在命令启动之前，以它的 `EXEC_HOST_PROTOCOL_UNSUPPORTED` 消息使任务失败。

<a id="remote-confinement"></a>
### 远程约束

`ctx.sandboxPolicy` 为这次调用解析出的沙箱策略随调用一起送到目标机器，作为该次运行的 `sandbox` 选项，因此目标机器执行的文件效果与本地同策略运行交给本机执行的一致——本版本在 Linux 上由 `bwrap` 施加。发送的只有模式与工作区根。根是调用在那台机器上的目录（`exec.host.cwd`，否则是执行主机的默认目录），绝不是本机 Session 目录，因为受限模式是拿根与施加约束那台机器上的路径比较的。显式的 `additionalWritableRoots` 不会发送：它们是本机授予的目录，另一台机器上的同名路径是另一个目录。`danger-full-access` 同样作为策略送到目标机器；没有挂载沙箱策略的组合则不发送任何策略，此时“没有策略”本来就等于 `danger-full-access` 所授予的访问。

若所选主机的沙箱运行器在握手后失效，`SANDBOX_UNAVAILABLE` 表示命令未启动。工具提示 `The remote command sandbox is unavailable. Ask the user to check the remote runner and test the connection again. Do not bypass confinement.` 请[测试 SSH 连接](../../experimental/client-ui-exec-host/README.zh.md#use-this-package)，并请管理员按诊断结果处理。工具绝不会自动取消约束后重试。若调用显式指定目标而不使用会话选择，启用升权的组合仍可能显示单次审批提示。

与此不同，`[sandbox: file access denied under <mode> mode]` 表示命令已运行，但目标拦截了文件操作。支持升权时，`sandbox_permissions` 和 `justification` 仅为本次调用在本机请求审批。审批提示指明目标和目录：`Allow this operation on <host> in <directory> with <mode> permissions: <justification>`。审批只改变本次调用的工具沙箱模式，不会改变 SSH 用户的操作系统权限。

PowerShell 和持久 shell 仅限本机。远程命令不会复用本机 shell 进程。

### 可能出什么问题

没有执行器提供方的组合永远不会激活该工具。没有任务运行时的后台调用会以 `background jobs unavailable: load @deepseek-ai/dsh-jobs and @deepseek-ai/dsh-tool-jobs` 失败；没有沙箱执行器时传入 `sandbox_permissions` 或 `justification` 会以 `invalid arguments: sandbox_permissions and justification are not available in this composition (no sandboxing executor to escalate)` 失败。`enableRunInBackground: false` 会移除该参数，并在执行时拒绝强制后台调用。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

前台与后台的结构化结果均包含 `cwd`，即执行器解析后的启动目录。持久化展示元数据携带同一值，使已结束的调用卡片保留该次调用使用的目录。命令内部的 `cd` 不会改变这个启动值；原生结果文本仍由 stdout、stderr 与状态标记组成。

本节解释工具背后的设计决策，并指出实现它们的代码位置；可观察行为已在[使用本包](#use-this-package)中完整说明。

### 设计理念

- **shell seam 的模型侧消费方。** 本工具是 bash 能力的消费方角色：它注册 `bash` schema、渲染结果并解析每次调用的策略，进程机制归执行器 seam 所有。
- **请求只来自命名参数。** 工具从不暴露 `stdin`、`env` 或 `stdoutMaxBytes`。仅本机请求包含注册表收集的 `dshEnv`，模型提供的键无法替换受管值。
- **非零退出只报告、不失败。** 只有基础设施故障（spawn 错误、中止）才会作为工具错误暴露；模型解读退出码与标记。
- **任务归属取决于执行目标。** `ctx.jobs` 管理显式请求的后台任务与已获准超时转后台的本机前台命令，负责 job id、完成通知与资源释放。远程前台命令从不登记为任务。没有注册表时，工具只能在前台运行。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口：工具注册、提示词区段、参数校验、升权、请求组装 |
| [`src/background.ts`](src/background.ts) | 管理异步 shell 准备、将进程结算映射为任务结果，并把输出环读取渲染为进程读取 |
| [`src/render.ts`](src/render.ts) | 模型侧结果文本：流、标记、截断通知 |
| [`src/exec-host.ts`](src/exec-host.ts) | 指向非本地执行主机的调用：运行携带的策略、远程函数、超时、结果映射与后台任务生产方 |

### 请求解析

工具在调用 `ctx.shell.resolve()` 前解析本机 `workdir`；远程路径由守护进程解析。工具从 `ctx.sandboxPolicy` 读取会话模式，并通过 `ctx.approval` 请求必要的审批。若执行器约束命令却未挂载策略服务，工具在加载时失败。选中远程主机时，`expectedCapabilities` 将本次运行限定在为工具提供能力信息的已认证连接上。

### 渲染故事

结果文本为 stdout，然后是带标记的 `[stderr]` 区段，再是条件标记：截断通知、沙箱拒绝（组合声明升权时附带同轮次升权提示）、超时、信号与退出码——每个占一行。退出标记同时充当 UI 卡片的退出状态 pill：`dsh-shell` 共享的 `parseExitStatus` 会从输出体中消费它，因此回放显示 pill 而不重复标记。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

当包级约定不够用时阅读以下页面。它们从 shell 家族逐步进入执行器 seam、任务运行时，以及行为背后的决策笔记。

- [shell 包映射](../README.zh.md)——bash 能力家族及其角色。
- [Bash 执行器子系统](../../../docs/subsystems/shell.zh.md)——请求／spec 词汇、结果与后台进程。
- [shell-env](../shell-env/README.zh.md)——本机调用使用的受管 `DSH_*` 环境。
- [tool-jobs](../../jobs/tool-jobs/README.zh.md)——后台运行的 `job_output`、`job_list` 与 `job_kill` 控制。
- [历史沙箱 Agent Note](../../../.agents/notes/archived/feature/2026-07-06-sandbox.md)——升权与模式切换的理由。
- [生成的工具目录](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-bash)——`bash` 参数 schema 的确切内容。
- [生成的配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-tool-bash)——每个受支持配置字段及其源声明。

-----

<a id="model-experience"></a>
## 模型体验

### 系统提示词

#### 模型看到什么

只有插件为当前目标提供本机或远程 shell 时，才会按第一方顺序值 1000 提供以下 Bash 指引。按作用域实施的工具限制可以隐藏 schema，却不会移除这个独立注册的区段。

##### Bash 指引

```markdown
Check the [exit code: N] marker on every bash result; investigate failures before moving on.
```

#### Token 影响

指引出现时会产生少量固定的输入 token 开销。

#### KV Cache 影响

指引不变时，前缀保持稳定。目标、连接或沙箱模式的变化可能使该区段出现或退役。

### 工具 schema

#### 模型看到什么

[工具目录](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-bash)描述本机 `bash`。选中远程主机时，工具描述会说明每次都使用新的 POSIX shell、不转发本机环境变量、只在退出后返回输出尾部。`timeoutMs` 不提示超时后转入后台。`run_in_background` 需要配置启用且有任务注册表；`sandbox_permissions` 和 `justification` 需要执行器声明支持沙箱。按 agent 作用域实施的限制可隐藏任一工具定义。

#### Token 影响

工具可见的每个请求都会产生固定 schema 开销；沙箱支持会增加升权字段及其条件说明段落。

#### KV Cache 影响

在本机与远程定义之间切换或工具可用性发生变化时，缓存复用可能从首个变化的工具定义起失效。

### 前台结果

#### 模型看到什么

renderer 输出依数据而定的 stdout 尾部，再输出可选的 `[stderr]` 和 stderr 尾部。没有输出时，它精确输出 `(no output)`。条件行精确为 `[output truncated; full output: <path-or-(unavailable)>]`、`[sandbox: file access denied under <mode> mode]`、`[timed out after <timeoutMs>ms]`、`[stopped: <reason>]`、`[killed by signal: <signal>]` 与 `[exit code: <exitCode>]`；沙箱升权与 runner 故障行原文列于 [`dsh-bash-sandbox`](../bash-sandbox/README.zh.md)。结构化的 `sandbox` 字段带有 `mode`、`denied`、`enforcement`、`runnerFailed`，以及在执行主机上运行的调用所带的 `remote: true`——它标记这些事实由目标机器报告。受限的远程调用渲染同样的拒绝标记与升权提示。

#### Token 影响

调用前的结果 token 为零。每条流的输出有界，每个已输出行则会保留在历史中，直至压缩（compaction）。

#### KV Cache 影响

仅追加；新可见内容位于可复用请求前缀之后，不会使现有 KV-cache 条目失效。

### 后台任务上下文与结果

#### 模型看到什么

启动会精确返回 `started background job <jobId>`。本生产方会向通用任务运行时提供增量进程输出、可选的 `[some output was dropped from memory; full output: <paths-or-(unavailable)>]`、沙箱事实，以及 `exit code: <exitCode>` 或 `signal: <signal>` 等终止详情。远程任务在命令退出后才提供输出，其停止与连接丢失的详情原文见“远程后台命令”一节。[`dsh-tool-jobs`](../../jobs/tool-jobs/README.zh.md) 负责模型可见的状态行、完成通知、列表和取消响应。

#### Token 影响

启动确认很短且会保留；收集到的输出依数据而定，并受执行器流缓冲区限制。消费式读取不会重复先前输出。

#### KV Cache 影响

仅追加；新可见内容位于可复用请求前缀之后，不会使现有 KV-cache 条目失效。

### 工具错误

#### 模型看到什么

验证与策略失败统一为 `Error: <message>`。本包的稳定消息包括 `invalid arguments: invalid command: expected a non-empty string`、`invalid arguments: invalid description: expected a non-empty string`、`invalid arguments: invalid timeoutMs: expected a positive number, got <value>`、升权配对失败、`invalid arguments: run_in_background is disabled for this deployment (enableRunInBackground: false)`、`background jobs unavailable: load @deepseek-ai/dsh-jobs and @deepseek-ai/dsh-tool-jobs`、`invalid arguments: sandbox_permissions and justification are not available in this composition (no sandboxing executor to escalate)`、审批不可用／拒绝／取消变体、“在远程执行主机上运行”一节列出的远程主机消息、`host "<id>" is unavailable: no execution host registry is loaded`，以及 `tool call aborted`。每个失败还会在 `tool/result` 上记录 `error.name` 与 `error.code`：参数违规（包括 schema 未公开时传入的 `sandbox_permissions`、`justification` 或 `run_in_background`）为 `ToolArgsError`（`INVALID_ARGS`，消息前缀为 `invalid arguments: `），升权失败为 `SandboxEscalationError`（`SANDBOX_ESCALATION_INVALID_ARGUMENT`、`_UNAVAILABLE`、`_REJECTED`、`_CANCELLED`），缺少任务运行时为 `ToolContextUnavailableError`（`TOOL_CONTEXT_UNAVAILABLE`），没有执行主机注册表的远程调用为 `HostUnavailableError` (`HOST_UNAVAILABLE`)，处于 Windows 执行主机的远程调用为 `HarnessError`（`REMOTE_SHELL_UNSUPPORTED`），无法施加已解析策略的执行主机则以它自己的 `SANDBOX_UNAVAILABLE` 使调用失败，`EXEC_HOST_UNREACHABLE` 或 `EXEC_HOST_OUTCOME_UNKNOWN` 等执行主机失败原样传递，取消为 `AbortError`（`ABORTED`）。启动或准备阶段的失败保留其抛出时的类与 code（例如 `SandboxUnavailableError` 或 `SandboxPreparationError`），无论调用是否在 job 上等待；按 errno `code` 识别的平台 spawn 错误转为 `SubprocessError`（`ENOENT` 为 `SUBPROCESS_SPAWN_NOT_FOUND`，其余为 `SUBPROCESS_SPAWN_FAILED`），在调用取消后才出现时也是如此。

#### Token 影响

只有失败调用会增加这些保留 token；升权被拒时命令不会运行，因此不会添加命令输出。

#### KV Cache 影响

仅追加；新可见内容位于可复用请求前缀之后，不会使现有 KV-cache 条目失效。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


这些限制说明工具何时不合适或需要特别小心。它们是当前包约束，不是任务积压。

- **回放的退出 pill 从结果文本解析**——输出最后一行恰好是 `[exit code: N]` / `[killed by signal: …]` 时，会话回放会显示错误的 pill 并从卡片正文丢失该行，因为解析把它当作要消费的标记；这是仅影响显示的已知残留。
- **`bash` 工具不参与 `timeout-policy` 预算**——它保留执行器自有的 `BASH_TIMEOUT` 路径，见[工具调用超时策略 Agent Note](../../../.agents/notes/implemented/architecture/2026-07-07-tool-call-timeout-policy.zh.md)。
- **后台进程没有执行器超时**——工作不再需要时，调用方必须使用 `job_kill`，或依赖持有者／服务的释放；登记为任务的前台命令同样没有，它的超时只限定等待时长。
- **远程约束由目标机器负责**——本工具只发送策略并报告目标机器观察到的事实；在那台机器上施加约束的机制属于执行主机 daemon（本版本在 Linux 上是 bubblewrap）。无法施加受限模式的目标机器以 `SANDBOX_UNAVAILABLE` 使调用失败，因此任何模式都不会以更弱的形态被执行。
- **远程约束只授予远程工作区**——远程调用不会携带显式的 `additionalWritableRoots`：它们是本机授予的目录，施加策略的那台机器没有对应目录。远程 `workspace-write` 调用只能写目标目录与目标机器自己的临时区域。
- **超时的远程调用不报告拒绝**——目标机器只在命令退出后返回输出，因此被杀掉的调用报告它发送的模式与 `denied: false`，而不报告命令可能尝试过的文件效果。
- **远程命令只在退出后返回输出**——执行主机的 `exec` 没有输出流，因此远程后台任务在命令退出前没有输出，远程前台调用也不报告超时命令的输出，且从不把它转为任务；见[在远程执行主机上运行](#running-on-a-remote-execution-host)。
- **远程任务的停止依赖它的连接**——只有执行主机确认命令的进程都已结束后才报告 `killed`；连接先断开时，任务以 `failed` 结束且其状态未知，本机不会重试停止，也不会再去检查那台主机。
- **前台命令只有在本机登记为任务后才会出现在任务列表中**——完成的命令随结果离开，但 Web 任务列表尚未标出哪些运行中的行仍有工具调用在等待。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
