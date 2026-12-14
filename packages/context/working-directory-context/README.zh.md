---
description: "告知模型当前工作目录，并在所选远程主机的路由服务缺失时防止工具回退到本机执行。"
kind: "package-reference"
---

# @deepseek-ai/dsh-working-directory-context

[English](README.md) | 中文

## 概述

`dsh-working-directory-context` 告诉模型它在哪个目录中工作。若 Session 已选择远程主机，但缺少路由服务，模型会收到恢复指引而不是本地路径。插件会拦截原本会静默回退到本机执行的工具调用。`dsh-base` 与 `dsh-sdk-minimal` 两个组合包将它与 [`dsh-working-directory`](../../session/working-directory/README.zh.md) 一同挂载。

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

在包含 `@deepseek-ai/dsh-working-directory` 与 `@deepseek-ai/dsh-system-prompt` 的组合中挂载此插件；它注入的正是这两个服务。它不接受任何配置。

```yaml
- name: '@deepseek-ai/dsh-working-directory-context'
```

未选择远程主机时，该行给出 Session 经验证的本地目录。使用实验性的 [`dsh-tool-exec-host`](../../experimental/tool-exec-host/README.zh.md) 插件且 `allowHostSwitch: false` 时，选定的执行主机就是 Agent（智能体）唯一的机器，该行改为给出该主机上的远程目录。`allowHostSwitch: true` 时，该行给出本地目录，路由插件另行说明所选主机。恢复本地目录不会切换主机。

若移除路由服务后仍保留远程主机选择，请恢复远程执行扩展或新建本地 Session。原有选择会保留在日志中。恢复服务或显式切回本机后，下次组装时警告就会消失。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节解释插件的设计；可观察行为见[使用本包](#use-this-package)。

### 设计理念

外层 `system-prompt/assemble` 监听器在内层变换后恢复必需的 `working-directory:current` 条目。不带 Agent 的组装不含该条目。监听器通过 `ctx.workingDirectory.ensure` 验证本地目录，唯一的例外是 Session 已选择远程主机但 `ctx.get('toolExecHosts')` 返回空值。此时，即使原始项目已从本机消失，也不会盖过路由警告。

`tools` 可用时，工具调用守卫在执行时检查同一条件。它会以 `HOST_UNAVAILABLE` 拒绝仅限本机的调用和未绑定目标的 `bound` 调用。`independent`、`explicit` 工具，已绑定远程主机的调用（包括程序内调用及通过 `prefix` 或 `parameter` 显式指定目标的调用），以及不带 Agent 的调用都不受影响。

对插件执行 dispose（资源释放）会移除该条目、监听器与守卫。插件 dispose 时仍在进行的组装会以 `WorkingDirectoryError` `WORKING_DIRECTORY_UNAVAILABLE` 拒绝。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 目录上下文、组装监听器与工具调用守卫 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

包级约定不够用时阅读以下页面。

- [工作目录](../../../docs/subsystems/working-directory.zh.md)——目录选择、恢复与模型上下文。
- [`dsh-working-directory`](../../session/working-directory/README.zh.md)——本插件借以验证并读取目录的目录服务。
- [`dsh-tool-exec-host`](../../experimental/tool-exec-host/README.zh.md)——执行主机选择与 `allowHostSwitch`。
- [context 组地图](../README.zh.md)——相邻的请求上下文包。

-----

<a id="model-experience"></a>
## 模型体验

### 工作目录上下文

#### 模型看到的内容

Agent 的每次请求都有一行必需的运行时上下文，关闭可选运行时上下文时也不例外。路径使用 JSON 引号且从不插值，因此 `{{name}}` 保持字面值。提示词组装中的变换无法删除或替换这一行。

##### 运行时上下文行

```markdown
Current working directory: "<path>".
```

##### 所选执行主机的路由不可用

```markdown
Routing to the selected remote host is unavailable. Do not run tools locally. Ask the user to restore the remote execution extension or start a new local session.
```

#### Token 影响

显示的目录变化、出现警告或解除警告时，会追加一份运行时上下文快照。该行不变时不添加任何内容。每次拒绝工具调用都会增加一条错误结果。

#### KV Cache 影响

该行不进入系统提示词，因此缓存的前缀在任何目录下都相同；值变化时会在保留的历史之后追加一份运行时上下文快照。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **原始项目缺失**：除报告路由缺失外，即使给出的是远程目录，插件也会验证本地目录。若本地目录与原始项目均不可用，`ensure` 会拒绝，在[恢复或选定](../../session/working-directory/README.zh.md#known-limitations-and-deferred-work)某个目录之前，模型轮次都会失败。
- **主机目录不会重新验证**：该行按选择记录给出执行主机上的目录；请求之前不会检查该目录是否仍存在于该主机上。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
