---
description: "Web 和 Desktop 的 VibeDev 产品组合。"
kind: "package-bundle"
---

# @vibedev/dsh-web-defaults

[English](README.md) | 中文

## 概述

本 bundle 在 `dsh-web-app` 之后加载，停用 DeepSeek 产品分析、品牌和账号通知，加载 VibeDev 浏览器品牌，用 VibeDev 插件索引开启「发现」，把 DeepSeek 账号放在侧边栏副账号入口，并配置 Web 服务。

## 目录

- [配置与职责](#configuration-and-ownership)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="configuration-and-ownership"></a>
## 配置与职责

完整行配置以 [cordis.patch.yml](cordis.patch.yml) 为准，其中包含 Web 身份与当前 profile 的插件安装指引。

本 bundle 不为 VibeDev 生态（`@vibedev-si/dsh-ecosystem`）插入任何行，VibeDev 不再随附它；插件通过「发现」查找和安装。自己安装并在运行生态的 profile 把它作为普通插件保留，带它自己的行和侧栏入口，可以在「插件」页卸载。profile 里装着但没有运行的副本（内置生态更新后留下的那份）只清理一次：在不再随附生态的版本第一次启动桌面应用时卸载；之后自己安装再关掉的副本会保留。Desktop Host 只把一个插件声明为应用内置，即 `@vibedev/dsh-defaults` 带来的账号插件：不能关闭或卸载，但兼容的较新 profile 副本可以更新它，移除副本后重启即可恢复应用附带的版本。它只运行一份副本。

本包模块本身就是 `vibedev-web-runtime` 行：dsh-v0.2.1-alpha.2 用 `webStartup` 取代了 `webRuntime` 服务，而为早期版本编写的插件（媒体预览、Better Sidebar）依赖 `webRuntime`。该行按 alpha.1 的方式提供它，取值来自监听地址与 `--trusted-host`。

「发现」是插件页中列出插件市场索引所含插件的标签页，默认开启。本 bundle 插入上游可选的「自定义插件市场」bundle 所插入的两行：`plugin-market`（[`@deepseek-ai/dsh-plugin-market`](../../boot/plugin-market/README.zh.md)，与上游的行一样在没有 profile 时停用），其 `config.indexes` 设为 VibeDev 审核过的索引 `https://download.vibedev.studio/plugin-index/index.json`；以及 `ui-plugin-market`（[`@deepseek-ai/dsh-client-ui-plugin-market`](../../client/ui-plugin-market/README.zh.md)）。在「发现」里保存的索引源会在 profile patch 中替换这个列表。同时选用了「自定义插件市场」bundle 的 profile 仍只组合出每行一次：[app-boot](../../boot/app-boot/README.zh.md#profiles) 会跳过只插入对之前各行没有任何增补之行的 bundle，而该 bundle 在这两行上设置的每个字段在这里都取相同的值。早期版本保存的空索引源列表会替换 VibeDev 索引，Desktop 会将其删除（[Desktop](../../../apps/desktop/README.zh.md)）。

Creator 预设行 `preset-cordis` 被完整重述，只把其中的 `tool-plugin-market` 行关闭，否则挂载的 `pluginMarket` 服务会让 Creator 会话获得 `plugin_market` 工具。`tests/patch.spec.ts` 保证重述的其余字段都与 `dsh-web-app` 一致。

账号界面行 `ui-settings-account` 让 DeepSeek 账号成为第二个账号：`secondary: true` 把它的入口移到侧边栏底部，其菜单不含设置、意见反馈和 API Key；`onboarding: false` 关闭 DeepSeek 登录后的产品引导。`contactFormUrl` 设为 `https://vibedev.studio/`，取代该插件的默认值——DeepSeek 的飞书问卷，它会收到 DeepSeek UID、版本和设备信息。第二个账号的菜单不显示意见反馈入口，VibeDev 的反馈在 VibeDev 账号菜单中，VibeDev 网站也没有反馈页面，因此这个地址只是让 DeepSeek 的问卷不出现在 VibeDev 中。补丁会替换该行的全部配置，所以这三个键写在一起。

<a id="model-experience"></a>
## 模型体验

### Web 身份与插件指引

#### 模型看到什么

系统提示词消费者把选定模型渲染到 `personaPrefix`；`personaSuffix` 是本包拥有的插件指引。自 `dsh-v0.2.1-alpha.2` 起工作目录不再是提示词变量，由 `working_directory` 工具告知。

##### 所属提示词文字

```markdown
You are a coding agent running in VibeDev, powered by the {{model}} model.

Plugins in VibeDev are installed, enabled, and removed on the Plugins page (Plugins → Add plugin), which installs into the profile this app runs. When the user asks to install a plugin, send them there with the package name. The command-line equivalent, when `vibedev-app` is on PATH, is `vibedev-app plugin --profile desktop add <package>` for the desktop app, which must be fully quit first. Plugin READMEs written for DeepSeek Harness say `dsh plugin --profile web add <package>`: never run that for VibeDev. A `dsh` command on PATH belongs to the separate DeepSeek Harness app, and a `web` profile is not the one the VibeDev desktop app loads.
```

#### Token 影响

身份与安装指引增加固定文本；模型名的渲染值决定其余输入 token。

#### KV Cache 影响

身份、模型或目录变化可能使请求前缀无法复用；浏览器品牌和账号菜单布局不进入模型输入。

### Creator 工具

#### 模型看到什么

Creator 会话的工具与 `dsh-web-app` 的 Creator 预设相同：虽然「发现」挂载了 `plugin_market` 工具所读取的 `pluginMarket` 服务，该工具仍然关闭。

#### Token 影响

无：没有增加或移除工具 schema。

#### KV Cache 影响

无：Creator 工具集不变。

## 已知限制与后续工作
<a id="known-limitations-and-deferred-work"></a>

- 此层依赖 Web 组合，不配置无界面 profile 或原生桌面安装器品牌。
- 重述的 Creator 预设不会自动跟随 `dsh-web-app` 的变化：在上游合并把重述一并更新之前，`tests/patch.spec.ts` 会失败。
- Creator 会话不提供 `plugin_market`，在开启过「自定义插件市场」bundle 的 profile 中也是如此，而早期版本在这些 profile 中提供它。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作备注</summary>

暂无。

</details>
