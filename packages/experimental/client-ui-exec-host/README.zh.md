---
description: "在 VibeDev 中管理和测试 SSH 主机，为会话工具选择远程工作目录。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-client-ui-exec-host

[English](README.md) | 中文

## 概述

在 VibeDev 的**插件 → 更多 → SSH 执行主机**中启用插件，即可在远程主机上运行支持的工具。可以在本机桌面端保存和测试 SSH 连接，也可以使用现有的 OpenSSH 别名。为新会话选择远程主机和目录后，项目仍在本机，文件树、终端和差异视图也仍显示本机内容。这个实验性插件默认关闭。

## 目录

- [使用本包](#use-this-package)
- [了解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

启用插件后，在本机桌面端打开**设置 → SSH 主机**。即使还没有主机，也可从**新会话 → 本机**选择**添加 SSH 主机**或**管理 SSH 主机**。本机需要 `ssh` 和 `ssh-keygen`，远程主机需要 SSH 服务端和[受支持的登录 shell](../exec-host-ssh/README.zh.md#node-runtime)。

### 添加和测试主机

- **已保存的主机**：填写显示名称、主机名或 IP 地址、端口（默认 `22`）和用户名。使用本机 **SSH agent** 中已加载的密钥，或浏览选择**私钥文件**。只填本机路径（绝对路径或以 `~/` 开头的路径），不要粘贴私钥内容或密码。如果私钥有口令，请先在本机 SSH agent 中解锁，再选择 **SSH agent**。默认工作目录填远程绝对路径，留空则使用远程用户的主目录。
- **本机 OpenSSH**：`~/.ssh/config` 中的 `Host dev` 等具体别名在这里是只读的，可以直接测试和使用。要修改或移除别名，请编辑原配置并刷新列表。需要跳板机等 OpenSSH 设置时，请使用别名。

**保存**只在本机保存连接配置，不会连接主机。草稿尚未保存时也可以**测试连接**。测试、浏览目录或使用主机时，VibeDev 可能会自动在远程用户缓存中安装 Node.js、执行服务和当前平台支持的 ripgrep。远程用户需要对该缓存有写权限。

遇到未知主机密钥时，请在桌面端选择**测试连接**。通过另一条可信渠道向管理员核对主机、端口、密钥类型和界面显示的唯一一条 SHA256 指纹。确认一致后，勾选**我已核对，指纹一致**，再点**信任并继续**。否则请取消。主机密钥变更或已撤销时会阻止连接。请联系管理员核实变更并检查对应的信任记录，确认窗口不能替换已有密钥。

**已连接**表示远程执行服务能列出并访问解析后的目录。报告会显示远程系统、目录和写权限检查结果，不会创建测试文件。文件搜索一项表示执行服务是否找到了可执行的 ripgrep，并非实际搜索结果。

仅当 Linux 主机报告 Bash 可执行且只读沙箱可用时，测试才会禁用启动脚本并运行一条固定的 Bash 空操作。通过只代表这条命令执行成功。沙箱不可用时，请让管理员确认已安装 bubblewrap（`bwrap`）并允许 SSH 用户使用。macOS 上的远程服务暂不支持命令沙箱。测试不会扩大权限重试。旧版执行服务可能不报告 Bash 或搜索能力，此时对应结果显示**未确认**。

### 选择工具运行位置

在编辑窗口中点**保存并使用**，或在主机列表中点**在新会话中使用**。这两种操作都会先检查连接，通过后才在已验证的目录中打开新会话，不改变当前对话的运行位置。**保存并使用**会先保存配置，即使检查失败也能继续编辑记录。如果还没有本地工作区，VibeDev 会请你选择一个本机目录供文件树、终端和差异视图使用。

如果 Bash 受限、不可用或未确认，可查看结果后选择**仍要新建会话**，继续使用远程文件工具。VibeDev 会在会话启动前重新检查主机。只点**重新测试**不会启动会话。

要另选目录，请从**新会话 → 本机**选择主机。目录选择器从已保存的默认目录或远程主目录开始。可以浏览或输入已有目录的路径。点**打开**会记录当前显示的目录，点**取消**则保留原来的选择。目录选择器不能确认未知密钥。密钥尚未受信任时，请先在设置中测试连接。

会话面板的**环境**分栏显示主机和目录。支持的文件操作、搜索和 Bash 命令在该目录中运行，受远程用户权限和工具策略约束。需要指定机器但不支持远程执行的工具会报错，不会自动改在本机运行。会话日志和模型请求仍由本机 Host 处理。要切回本机，请在同一菜单中选择**本机**。如果菜单已不可用，请新建本机会话。

### 编辑或删除已保存的主机

重命名主机、修改连接信息或删除主机前，请先将相关会话切回**本机**。如果变更会断开已打开会话选中的主机，管理器会拒绝变更。只改默认目录不会改变现有会话的工作目录。修改地址、端口、用户名、身份验证方式或私钥路径会产生新句柄，旧会话不会自动改用新连接。如果记录已被其他操作修改，请刷新列表。

VibeDev 在本机的 `$DSH_HOME/state/ssh-profiles/hosts.json` 中保存连接配置，包括私钥路径，不含私钥内容。确认信任的主机公钥保存在同目录的 `known_hosts` 中，即使测试后没有保存草稿，信任记录也会保留。对于 OpenSSH 别名，[SSH 提供方](../exec-host-ssh/README.zh.md#use-this-package)默认使用 `$DSH_HOME/state/exec-host-ssh/known_hosts`。已有的用户和系统信任记录只用于核验，不会被改写。

**删除**只移除已保存的连接，保留私钥、信任记录、会话历史和远程文件。要撤销访问权限，请联系服务器管理员移除相应授权。

### 配置组合包

自定义 [profile](../../boot/app-boot/README.zh.md#profiles) 时，可将 `@deepseek-ai/dsh-client-ui-exec-host` 加入 `dsh.profile.bundles`。在**插件**页关闭组合包不会清除会话已记录的远程选择。[工作目录守卫](../../context/working-directory-context/README.zh.md#use-this-package)会阻止工具自动回退到本机。请重新启用组合包以使用所选主机，或新建本机会话。

这个 bundle 插入四个插件行，每行都不带配置：

| 行 id | 包 | 作用 |
|---|---|---|
| `exec-host` | [`@deepseek-ai/dsh-exec-host`](../exec-host/README.zh.md) | 执行主机注册表与远程执行 |
| `exec-host-ssh-config` | [`@deepseek-ai/dsh-exec-host-ssh-config`](../exec-host-ssh-config/README.zh.md) | 为 `~/.ssh/config` 中每个具体 `Host` 别名提供一个以该别名命名的执行主机 |
| `tool-exec-host` | [`@deepseek-ai/dsh-tool-exec-host`](../tool-exec-host/README.zh.md) | 会话已记录的选择，以及在默认 switch 风格下为支持执行主机的工具调用选择运行位置 |
| `client-ui-exec-host` | 本包 | 本机桌面端的 SSH 主机设置、新会话选项和会话面板中的主机行 |

通过 profile patch 修改 `exec-host-ssh-config` 行，可以限制[别名发现范围](../exec-host-ssh-config/README.zh.md#use-this-package)并指定远程 Node 可执行文件。这些设置不适用于桌面端管理的主机。

```yaml
- id: exec-host-ssh-config
  config:
    hosts: [dev]
    ssh:
      node: /opt/node/bin/node
```

`tool-exec-host` 默认使用 `allowHostSwitch: false`，只有人能选择执行主机。将该行设为 `allowHostSwitch: true` 还会向模型提供 `list_host` 和 `change_host`。

-----

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>实现细节——点击展开</summary>

Host 侧提供两个 Typert Remote 服务。[`sshManager`](src/ssh-manager.ts) 只接受通过身份验证的本机桌面端连接，其他调用方即使拥有 owner 角色也不能访问。其[类型](src/types.ts)区分连接草稿、已注册主机和检查结果。

| 方法 | 行为 |
|---|---|
| `sshManager.list(signal)` | 返回 `SshHostRow` 列表，每行含句柄、显示名称、来源和修订号。`managed` 行包含 `SshHostDraft`；`openssh` 行的草稿为 `null`，修订号为空字符串。 |
| `sshManager.save(draft, handle, revision, signal)` | 新增连接时句柄和修订号分别传 `null` 和 `''`；编辑时仅替换指定修订号的受管连接。返回已保存的记录。 |
| `sshManager.removeHost(handle, revision, signal)` | 只删除修订号匹配的受管连接，并注销对应的主机。 |
| `sshManager.test(target, fingerprint, signal)` | 检查 `SshHostCheckTarget`：`saved` 指定已注册的句柄（包括别名），`draft` 在独立注册表中测试草稿。首次指纹传 `null`。收到 `trust` 后，须在确认请求过期前对同一目标传入用户核对过的原指纹，仅可继续一次。 |

`SshHostDraft` 包含 `name`、`hostname`、`port`、`user`、`auth`（`agent` 或 `key`）、`identityFile`（`agent` 模式下为空）和 `directory`。`SshHostCheck` 有三种结果：`verified` 返回 `directory`、`platform`、`writable`、`sandbox`、`search`（未报告时为 `null`）和 `bash`（`verified`、`restricted`、`unavailable` 或 `unknown`）；`trust` 返回 `hostname`、`port` 和仅含一项的 `keys`（`type` 和 `fingerprint`）；`failed` 返回类型为 `SshHostIssue` 的 `issue`。[只读探测](src/check-host.ts)为 Bash 设置五秒时限，不返回进程输出，取消时等待执行结束。管理请求被拒绝时，`sshManager/failed` 携带问题类别，不返回原始 SSH 诊断信息。

[`execHostOption`](src/index.ts) 负责目录选择器和会话的主机选择：

| 方法 | 行为 |
|---|---|
| `state(session, signal)` | 列出可用的主机和会话当前的选择。仅本机桌面端能收到受管主机及其默认目录。其他调用方收到 `restricted: true` 且 `selection: null` 时，表示会话使用不可更改的远程目标，并非在本机执行。 |
| `listDirectories(handle, path, signal)` | 通过 `ExecHostFiles` 列出 `path` 或远程主目录，返回规范路径、主目录、面包屑路径和按名称排序的直接子目录。 |
| `setSelection(session, handle, cwd, signal)` | 通过 `ctx.toolExecHosts.set()` 校验主机和规范目录。已取消、被新请求取代或指向其他真实目录的选择不写入会话。 |
| `clearSelection(session, signal)` | 让工具切回本机。如果已在本机，则不写入记录。 |

`tool-exec-host` 将选择器和 `change_host` 的选择都记录为 `workspace-root/change`，保留原有的本机 `cwd`。切回本机时省略 `host`。对于受限选择，选择器和会话面板都显示只读远程提示；这一显示规则不改变会话历史的访问权限。检测已保存的主机时，客户端提供该行的 `revision`，拒绝使用期间被修改过的配置。

`execHostOption/unknown-host` 表示主机不存在或无权访问。路径不存在或不是目录时，`execHostOption/not-a-directory` 返回请求路径及其上级目录。`execHostOption/unavailable` 表示主机或服务不可用，能识别原因时会一并报告。`execHostOption/refused` 说明选择被拒绝的原因。选择器显示本地化指引，不显示原始诊断信息。

客户端在 `conversation.hero.options` 中注册 `remote-exec-host`，在 `conversation.session.panel.environment.row` 中注册 `exec-host.execution`。两者在每个会话中共用一个控制器。主机选项向 [`directory.browser.dialog` 工厂](../../client/ui-directory-picker-browse/README.zh.md)提供远程目录列表。本机桌面端还会在 `settings.section` 中注册 `ssh-hosts`，并在保存或删除后刷新选择器。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [工具执行主机](../tool-exec-host/README.zh.md)持有已记录的选择、`change_host` 工具，以及工具运行所用的执行主机注册表。
- [SSH 配置发现](../exec-host-ssh-config/README.zh.md)决定哪些别名成为执行主机，以及它们如何连接。
- [执行主机](../exec-host/README.zh.md)提供它们所注册的执行主机背后的守护进程，其提供方决定哪些机器会被注册。
- [对话插槽](../../client/ui-conversation/README.zh.md)声明这个选项所加入的新建会话行。

<a id="model-experience"></a>
## 模型体验

间接通过 [`tool-exec-host` 插件](../tool-exec-host/README.zh.md#model-experience)影响模型。该插件将受支持的工具调用发往所选主机。默认情况下，模型的工作目录就是所选目录，资源位于本机的 skill（技能）由远程主机自己的 skill 取代。模型收到的是执行连接报告的能力信息，而非 SSH 设置中的检测报告。

#### KV Cache 影响

此选项自身不发起模型请求。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- **每个会话一台执行主机** —— 会话同时只在一台执行主机上运行。选择另一台主机或本机会替换已记录的选择；让每次工具调用各自选主机是 tool-exec-host 插件的 `parameter` 风格，本选项不提供这种风格。
- **用过 worktree 后无法再选** —— 对已用过 worktree 插件的会话，tool-exec-host 服务会拒绝切换执行主机。选项把这个原因固定在行下方；要选择执行主机，需要新建会话。
- **只能选择已有目录** —— 远程目录选择器没有**新建文件夹**操作。
- **首次加载** —— 首次读取会话状态失败时，主机选项保持隐藏。刷新失败时保留原有列表。
- **仅本机桌面端可管理** —— 浏览器和远程视图不能管理、浏览或选择桌面端保存的主机，也不能将已选中这类主机的会话切换到其他主机或本机。选择器仍可列出 OpenSSH 别名等其他已注册的主机。通过别名连接时，需要已受信任的密钥或 `ssh.hostKeys` 中已核实的指纹。既无可见主机也无已选主机时，浏览器会隐藏选项。
- **私钥不可用** —— 私钥文件缺失或是链接时，已保存的记录仍可编辑，但无法选用。请选择本机上的普通私钥文件或使用 SSH agent。
- **命令沙箱** —— 在**工作区内修改**或**仅可查看**模式下，仅当远程服务同时报告 Bash 和沙箱运行器（Linux 上的 `bwrap`）可用时，会话才会提供 shell。文件工具使用执行主机自身的文件防护。参见 [tool-exec-host 的限制](../tool-exec-host/README.zh.md#known-limitations-and-deferred-work)。
- **平台限制** —— `glob` 和 `grep` 需要远程 ripgrep。原生 Windows 目标不支持远程 Bash、ripgrep 或受沙箱约束的命令。别名出现在列表中不代表能启动远程执行服务。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

无。

</details>
