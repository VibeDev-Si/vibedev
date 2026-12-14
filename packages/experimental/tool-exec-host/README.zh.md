---
description: "让模型在已注册的执行主机之间切换其工具调用所在的主机。"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-exec-host

[English](README.md) | 中文

## 概述

在[执行主机注册表](../exec-host/README.zh.md)中的另一台机器上运行受支持的工具，例如 `read`、`write`、`edit` 和一次性 `bash`。在默认的 `switch` 风格下，Host 插件为会话选择主机和目录。恢复或 fork 后保留该选择。启用 `allowHostSwitch` 后，模型可以列出并切换主机。也可选择 `parameter` 风格添加主机参数，或用 `prefix` 风格创建 `build_read` 等按主机区分的工具。该实验包需要显式组合。

## 目录

- [使用本包](#use-this-package)
- [了解实现](#understand-the-implementation)
- [深入阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

插入执行主机注册表、至少一个执行主机提供方和本插件。[执行主机组合包](../client-ui-exec-host/README.zh.md)包含这三者，支持已保存的主机和具体的 SSH `Host` 别名，并提供新会话主机选择器，默认关闭 `allowHostSwitch`。插件通过 `ctx.tools.setHosts()` 为本作用域或下级预设所选根注册表中的受支持工具路由。根注册表可以稍后加载或独立重新加载；不可用时，调用以 `TOOL_REGISTRY_UNAVAILABLE` 失败。下面的 overlay 通过 `--patch` 传入，为基础组合包添加一台 SSH 主机：

```yaml
- insert:
    - id: exec-host
      name: '@deepseek-ai/dsh-exec-host'
    - id: exec-host-ssh
      name: '@deepseek-ai/dsh-exec-host-ssh'
      config:
        handle: build
        displayName: Build machine
        host: build-box
    - id: tool-exec-host
      name: '@deepseek-ai/dsh-tool-exec-host'
```

使用 PTC 根注册表时，程序调用的受支持工具会继承其 `run_code` 调用的主机和目录。启用 `allowHostSwitch` 时，程序可以调用 `list_host` 和 `change_host`。选择从下一次 `run_code` 调用起生效。`prefix` 风格搭配 PTC 根会在加载时失败，因为带前缀的 `run_code` 会失去程序入口的作用。

在 `switch` 风格下，会话一旦选中远程主机，就会隐藏本机 shell，即使该主机不可达也一样。只有符合条件的目标才会提供[一次性 Bash](../../shell/tool-bash/README.zh.md#running-on-a-remote-execution-host)。切回本机后，预设的本机工具重新可用。桌面端的文件树和终端始终留在本机。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `style` | `switch` | 模型选择主机的方式：`switch`（`change_host`）、`parameter`（支持执行主机的工具上的可选参数）或 `prefix`（支持执行主机的工具的带前缀副本） |
| `parameter` | `host` | `parameter` 风格的参数名 |
| `separator` | `_` | `prefix` 风格中主机与工具名之间的分隔符 |
| `localAlias` | `local` | dsh 所在机器的主机名 |
| `allowHostSwitch` | `false` | 在 `switch` 风格下向模型提供 `list_host` 和 `change_host`，并标明指令路径和 skill（技能）路径所在的主机 |

其他插件从 `ctx.toolExecHosts` 读取 `allowHostSwitch` 和本地主机别名。未启用 `allowHostSwitch` 时，Host 插件选中的主机就是模型唯一的机器：模型上下文中的工作目录行和 `workspace-write` 根目录给出该主机上的目录；工作区指令保留本机的用户全局指令，并在该主机 checkout 的指令之前加入该主机的 `~/.dsh/AGENTS.md` 和 `~/.agents/AGENTS.md`，二者以绝对路径标明；skill 目录包含该主机的项目 skill 和家目录 skill，以及资源位于 URL 或没有资源基底的其他 skill，不包含安装在本机上的 skill；连接器的 CLI（命令行界面）路径以及本机的 DeepSeek Harness checkout 和 Web GUI URL 都被略去。启用 `allowHostSwitch` 时，选中其他主机期间，本机的用户全局指令和 skill 仍然可用，指令路径和 skill 路径会标明其所在的主机。

如果你限制模型可以调用的工具，请包含 `list_host`，以便模型在切换前查找主机名。

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-tool-exec-host)是完整的字段参考。`list_host` 列出本地主机别名和已注册的主机名，不连接或切换主机。仅在启用 `allowHostSwitch` 时提供的 `change_host` 接受已注册的执行主机标识或 `localAlias`。可选的 `cwd` 选择该主机上解析相对路径的目录；相对的 `cwd` 基于该主机上次的目录解析。省略 `cwd` 时，重新选择本 Session 在该主机上次使用的目录，否则使用守护进程的工作目录。每次调用都针对一台主机和一个目录：`switch` 风格下是所选的主机和目录；`parameter` 和 `prefix` 风格下是指定的主机及其上次选中的目录，否则是该主机的默认目录。本地主机始终使用 Session 的工作目录。执行主机标识与 `localAlias` 相同时，每次 `change_host` 调用都以 `EXEC_HOST_ALIAS_CONFLICT` 失败；`list_host` 和 `prefix` 风格都不包含该主机。一旦 Session 的日志记录了 worktree 插件创建或进入 checkout，每次 `change_host` 调用都会在联系任何主机或更改选择之前以 `HOST_SWITCH_AFTER_WORKTREE` 失败，Session 离开该 checkout 或恢复之后、以及从 `run_code` 程序中调用时同样如此；仅安装 worktree 插件不会阻止切换。

-----

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>实现细节——点击展开</summary>

`ExecHostToolRegistry` 是执行主机注册表：它本身没有工具，`ctx.tools` 在其中包含每个查看作用域所选根的视图，并在每次查询时解析。它按 `ExecHostStyle` 的改写结果提供该视图。`SwitchStyle` 复制每个既未声明 `host: 'explicit'` 也未声明 `'independent'` 的条目，保留其原型和属性描述符，并添加 `resolveHost`，返回调用方 Agent 的 Session 所选的目标：主机及其目录。每个副本在 `origin` 中指明来源，PTC 根的提示 section 沿该链查找。风格为每个根定义只保留一份副本，因为模型步骤只接受它声明过的条目对象。工具管线在准备根调用时调用一次 `resolveHost`，在策略之前拒绝不支持的组合，并让程序调用使用其 `run_code` 调用的目标。

`ctx.toolExecHosts` 是 Host 插件使用的 Host 服务：`hosts()` 列出可选主机，`selectionOf(session)` 读取选择，`set(session, { host, cwd } | undefined)` 在校验目录（一次远程函数运行）后记录选择。`allowHostSwitch` 和 `localAlias` 报告决定模型上下文如何描述主机的配置。两条路径都追加 `workspace-root/change` `{ cwd, host: { id, cwd } }`，其中 `cwd` 是 Session 当前的本地目录，`host` 给出执行主机及其目录；选择本地主机时只追加 `{ cwd }`。工作目录服务没有记录该事件的操作，因此插件直接追加，并在同一个同步步骤中读取本地目录。目录读取方只读取 `cwd`，因此不会把其他主机上的路径当作本地目录。仅宿主可见的 `toolExecHost` projection 把这些事件折叠为每个执行主机上次的目录以及 Session 是否使用过 worktree 插件。

`set` 还接受可选的第三个参数，包含 `signal` 和可选的同步 `beforeCommit` 检查。等待目录时已取消或被后续选择取代的请求不能覆盖新选择。守护进程按目标平台的路径语法检查绝对路径。

在 `switch` 风格下，循环为模型步骤捕获工具前，`agent/prepare-tools` 会检查所选主机。它优先复用有效连接的握手信息；若没有且主机仍已注册，则尝试连接。检查不会发起信任确认、自动授予信任或运行 Bash 命令。恢复空闲会话、查看工具目录、重试已准备好的请求都不会触发检查。一般连接故障不改变主机选择，连接状态显示为未验证；取消则中止准备。

支持执行主机的工具从 `exec.host` 读取目标，并自行通过执行主机注册表运行。

| 文件 | 作用 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口、配置、提示上下文和风格设置 |
| [`src/style.ts`](src/style.ts) | `ExecHostToolRegistry`、`ExecHostStyle`、共享的风格基类和定义复制 |
| [`src/switch-style.ts`](src/switch-style.ts) | switch 风格 |
| [`src/target-context.ts`](src/target-context.ts) | `switch` 风格下的连接检查与远程环境上下文 |
| [`src/parameter-style.ts`](src/parameter-style.ts)、[`src/prefix-style.ts`](src/prefix-style.ts) | parameter 和 prefix 风格 |
| [`src/aliases.ts`](src/aliases.ts) | 本地主机和已注册执行主机的主机名 |
| [`src/selection.ts`](src/selection.ts) | 基于 `workspace-root/change` 的选择 projection |
| [`src/list-host.ts`](src/list-host.ts)、[`src/change-host.ts`](src/change-host.ts) | 主机发现、选择和远程目录校验 |
| [`src/service.ts`](src/service.ts) | `ctx.toolExecHosts`：主机、选择、记录选择，以及模型能否切换主机 |

</details>

-----

<a id="further-exploration"></a>
## 深入阅读

- [执行主机注册表](../exec-host/README.zh.md)——执行主机标识、远程函数和连接生命周期。
- [执行主机子系统](../../../docs/subsystems/exec-host.zh.md)——公开服务参考。
- [文件工具](../../fs/tool-fs/README.zh.md)——在其他主机上运行的 `read`、`write` 和 `edit`。

-----

<a id="model-experience"></a>
## 模型体验

### 主机发现和选择的工具 schema

#### 模型可见内容

在启用 `allowHostSwitch` 的 switch 风格下，插件注册 [`list_host` 和 `change_host` 的工具 schema](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-exec-host)。`list_host` 不接收参数，返回主机名和显示名称，本地主机排在首位。`change_host` 接收 `host` 和可选的 `cwd`，并报告选中的主机和目录。未启用该配置时，插件不注册这两个工具。

##### `change_host` 描述的原文

```markdown
Select the host that your following tool calls run on. After switching, use the tools offered for the new target. Tools that do not support the selected host fail; select the local host to use them again. Called from a run_code program, the selection applies from the next run_code call, and the program keeps running on its current host.
```

#### Token 影响

两个 schema 的 token 开销固定。只有模型调用 `list_host` 时，主机列表才会占用工具结果的 token。

#### KV Cache 影响

注册或移除主机不会改变这两个工具的 schema。所选目标可能改变向模型声明的 shell 工具。`list_host` 的结果和其他工具结果一样加入对话。

### 选中主机的上下文

#### 模型可见内容

在 `switch` 风格下，选中远程主机会增加 `Remote execution` 条目，根据已认证的连接报告目标操作系统、Bash、命令沙箱和 ripgrep 的情况。没有有效的握手信息时，条目提示 `No verified connection. Do not assume the remote system or command availability. Ask the user to test the connection.` 条目不包含传输错误，并提醒模型不要改用本机命令或本机 agent（智能体）。默认情况下，该条目给出远程主机句柄，工作目录行显示远程目录。启用 `allowHostSwitch` 时，工作目录仍显示本机目录，紧随其后的独立一行标明所选主机（如下所示），[工作区指令](../../context/agent-instructions/README.zh.md#model-experience)路径和[已加载 skill 的基础目录](../../skill/tool-skill/README.zh.md#model-experience)以 `on host "<host>"` 结尾。

##### 选中本地主机时的原文

```markdown
Tool calls run on the local machine, host "<local alias>".
```

##### 选中其他主机时的原文

```markdown
Tool calls run on host "<host>" (<display name>) in directory "<cwd>"; relative paths resolve against that directory. The working directory applies to host "<local alias>". Tools that do not support this host fail.
```

#### Token 影响

只有选中远程主机时才增加环境条目，长度随报告的能力而变。启用 `allowHostSwitch` 时，单独的主机行在本机约增加 12 个 token，在远端约增加 60 个 token。每个标明其所在主机的指令路径或 skill 路径增加约 5 个 token。切换主机会发送文件在所选 checkout 中有差异的工作区指令；只有工作目录在其项目根目录下的深度不同时，才会发送完整的指令链。

#### KV Cache 影响

主机、目录或报告的能力发生变化时，运行时上下文可能随之改变。若 shell 的 schema 也发生变化，缓存复用可能从首个变化的工具定义起失效。

### `parameter` 风格的主机参数

#### 模型可见内容

支持执行主机的工具获得一个由 `parameter` 命名的可选字符串参数，描述为 `Host to run this call on. Omit it, or pass "<local alias>", to run on the local machine.`。其他工具的 schema 不变；该风格不注册这两个主机工具，也不提供选中主机的上下文。

#### Token 影响

每个请求中，每个支持执行主机的工具 schema 约增加 25 个 token。

#### KV Cache 影响

前缀稳定；参数文本不随注册变化。

### `prefix` 风格的带前缀工具

#### 模型可见内容

对每个已注册执行主机，每个支持执行主机的工具以 `<host><separator><tool>` 再出现一次，其中主机标识只保留 `[a-zA-Z0-9_-]` 字符，描述以 `Runs on host "<handle>". ` 开头。不带前缀的工具在本地运行；该风格不注册这两个主机工具，也不提供选中主机的上下文。

#### Token 影响

每个请求中，每个已注册执行主机增加一份所有支持执行主机的工具 schema。

#### KV Cache 影响

只要已注册执行主机的集合不变即保持前缀稳定；注册或移除执行主机会改变工具 schema，从其起使缓存复用失效。

### 其他主机上的工具调用

#### 模型可见内容

选中远程主机后，本机 shell 不再出现在工具列表中。若工具调用被发往它不支持的主机，则以 `HOST_UNSUPPORTED` 失败。

#### Token 影响

普通工具结果的 token；插件不增加固定文本。

#### KV Cache 影响

只追加：结果像其他工具结果一样加入对话记录。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- **只有 `bound` 工具在所选主机上运行**——`independent` 和 `explicit` 工具不继承主机选择。其他仅限本机的工具可能会隐藏；发往不受支持目标的调用以 `HOST_UNSUPPORTED` 失败。
- **只有部署允许时模型才切换主机**——没有 profile 或 bundle 设置 `allowHostSwitch`；执行主机 bundle 的新建会话选项通过 `ctx.toolExecHosts.set()` 选择主机，需要由模型切换的组合自行设置该标志。
- **使用过 worktree 插件的 Session 停留在本机**——checkout 记录描述的是本地目录，因此在这样的 Session 中 `change_host` 拒绝切换主机；要使用其他主机，请开启新的 Session。`parameter` 和 `prefix` 风格不做此检查，因为它们的调用不记录选择。
- **显式更改本地目录会选中本机**——本地目录缺失时，自动恢复目录会保留远程选择。
- **卸载路由插件不会清除主机选择**——若会话仍选中远程主机，[工作目录守卫](../../context/working-directory-context/README.zh.md#understand-the-implementation)会以 `HOST_UNAVAILABLE` 阻止工具回退到本机，恢复会话时也一样。请恢复路由服务或新建本机会话。
- **子 Agent 从本机开始**——subagent 和 workflow 的子级拥有各自的 Session，其选择从本地主机开始。
- **选择主机会通知目录观察方**——`workspace-root/change` 的读取方（例如变更请求面板）会把每次选择当作 `cwd` 不变的事件接收，并可能重新检查本地 checkout。
- **结果路径不标明主机**——结果中的 `path` 值是所选主机上的路径，没有标明是哪台主机。
- **能访问文件不代表能运行命令**——守护进程单独约束文件写入。在 `read-only` 或 `workspace-write` 模式下，所选主机没有可用的命令沙箱时，会话不提供 shell。随附的守护进程支持 Linux 上的 `bwrap`，不带 macOS 沙箱运行器。本机的可写根目录不会传到远端。
- **选择主机不会授予额外权限**——每个工具仍执行自己的策略和必要的审批。遇到 SSH 信任或沙箱问题时，请[测试连接](../client-ui-exec-host/README.zh.md#use-this-package)并按诊断结果处理。
- **skill 菜单列出本机的 skill**——Web UI 的 `/` 菜单读取 Session 在本机上的本地目录，因此选中其他主机期间，它可能提供 agent 的 skill 目录中没有的 skill，选择这样的 skill 会把其名称作为纯文本发送。
- **Windows 目标不提供远程 shell**——Windows 客户端仍可在符合条件的 POSIX 目标上使用 Bash。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

所选主机行和远程环境条目排在工作目录之后，顺序值分别加一和加二。

</details>
