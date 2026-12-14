---
description: "更改 Session 的本地工作目录，或恢复到原始项目。自动恢复时保留所选执行主机。"
kind: "package-reference"
---

# @deepseek-ai/dsh-working-directory

[English](README.md) | 中文

## 概述

更改一个 Session 的本地工作目录，已有进程保留各自的目录。回放可以恢复目录和执行主机。若本地目录消失，只要原始项目仍可用，就会自动恢复到该项目，并保留所选主机。

## 目录

- [使用此包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用此包

与 `fs` 和 `sessionProjections` 一起挂载。`defaultDirectory` 为没有原始目录的 Session 指定绝对回退目录；省略时使用启动目录。参见[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-working-directory)。在它旁边挂载 [`dsh-working-directory-context`](../../context/working-directory-context/README.zh.md)，即可在模型请求中给出工作目录或提示远程路由不可用。

```yaml
- name: '@deepseek-ai/dsh-working-directory'
```

-----

读取 `workingDirectory` 与 `workingDirectoryHost` 投影的 Client 程序从 `@deepseek-ai/dsh-working-directory/types` 导入它们的类型声明，该入口不加载运行时代码。`workingDirectoryHost` 是最后一次 `workspace-root/change` 选定的执行主机，形式为 `{ id, cwd }`；工具调用在本地主机上运行时为 null。打开的 Session 的客户端视图携带它，Session 列表摘要不携带。

`get(session)` 读取记录的目录；`host(session)` 读取最后一次 `workspace-root/change` 选定的执行主机，调用在本地主机上运行时为 undefined。需要与 Agent 的工具调用读取同一批文件的消费方（例如项目指令与 skill 发现）由 `host` 决定其检出目录。

目录验证与发布通过 `working-directory/access` 委派，使正在删除某目录的所有者可以阻塞进入该目录的 `ensure` 与 `set`，直到其操作结束。监听器只为请求路径或当前路径上的操作等待，等待时遵守请求的 `signal`，其余情况立即调用 `next()`；拒绝会使本次访问失败并保持记录的目录不变，不做回退。已有子进程保留各自的目录。

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节 — 点击展开</summary>

Session 的 header 标识原始项目。两个投影读取最近一次 `workspace-root/change`：`workingDirectory` 读取本地 `cwd`，`workingDirectoryHost` 读取可选的 `host`。通过 Session 观测即可读取两者，无需激活 Agent。两个投影都忽略早期版本的 `working-directory/change` 事件，因此模型曾选择的目录不会成为工作区。

`set` 切换到不同目录时，记录的事件不带 `host`，因而选择本机。`ensure` 恢复丢失的本地目录时，会在提交时保留当时所选的主机及其远程目录。因此，文件系统检查期间选定的主机在恢复后依然有效。两种操作都不会改变已有进程或沙箱授权。

同一 Session 的变更串行执行，提交前会验证文件系统中的目录并检查取消状态与 Agent 生命周期。若提交后通知入队失败，服务会记录警告并返回已提交的目录。[服务实现](src/index.ts) 定义 API。失败均为 `WorkingDirectoryError`：路径为空或格式错误时为 `WORKING_DIRECTORY_INVALID`，请求切换到不存在的目录时为 `WORKING_DIRECTORY_NOT_FOUND`，当前目录与原始项目都不存在或服务已释放时为 `WORKING_DIRECTORY_UNAVAILABLE`。

不发布 `./invariant` 伴生模块，因为服务从 Session 投影读取唯一的目录状态，并在使用时检查文件系统有效性。

</details>

-----

<a id="further-exploration"></a>
## 进一步阅读

- [工作目录](../../../docs/subsystems/working-directory.zh.md) — 共享运行时行为。
- [Session 包组](../README.zh.md) — 持久化 Session 服务。
- [测试](../../../docs/testing.zh.md) — 组合与回放验证。

-----

<a id="model-experience"></a>
## 模型体验

### 目录变更通知

#### 模型可见内容

显式切换目录时，Agent 收件箱会收到 `The working directory changed from <previous> to <directory>.`。选用本机时，自动恢复会排入 `The working directory <previous> is unavailable. The working directory is now <directory>.`。路径均使用 JSON 引号。选用远程主机时，自动恢复只改变本地目录，不排入通知。取消或销毁可能丢弃尚未进入请求的通知，但不会回滚目录。[`dsh-working-directory-context`](../../context/working-directory-context/README.zh.md#model-experience) 在运行时上下文中报告当前选择。

#### Token 影响

每条进入请求的通知会增加一条短消息。目录未变化或选用远程主机时恢复本地目录，都不添加消息。

#### KV Cache 影响

仅追加：通知位于保留的历史之后，稳定的系统提示词前缀保持不变。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- **已存储的目录变更** — 早期版本存储的 Session 在原始项目中恢复，即使它进入过工作树或模型切换过目录。`enter_worktree` 或其他 Host 移动可以让它回到工作树。
- **原始项目缺失** — 当前目录与原始项目均不可用时，`ensure` 会拒绝。服务不会另选或重建仓库。请先恢复原始目录，或通过 SDK 的 `setWorkingDirectory`（Python 中为 `set_working_directory`）或 `ctx.workingDirectory.set` 选择现有的绝对目录，再重试。已有 shell 保留各自进程的目录。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护工作上下文 — 点击展开</summary>

无。

</details>
