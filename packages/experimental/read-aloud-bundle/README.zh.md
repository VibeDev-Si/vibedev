---
description: "启用实验性的助手回复朗读，使用 VibeDev 云端语音合成。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-read-aloud-bundle

[English](README.md) | 中文

## 概述

这个可选 Bundle 在助手回复下方添加朗读按钮。它组合了[合成注册表](../text-to-speech/README.zh.md)、[DeepSeek 云端合成](../text-to-speech-deepseek/README.zh.md)、[朗读 Remote](../read-aloud/README.zh.md) 和[浏览器按钮](../client-ui-read-aloud/README.zh.md)。在 VibeDev 中，朗读使用 VibeDev 账号插件注册的 VibeDev 云端合成，按提交的字符向 VibeDev 账号计费；DeepSeek 云端合成仍会挂载，但不被选用。

## 目录

- [使用此包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用此包

在 **插件** 中开启这个 Bundle。登录 VibeDev 后，每条已完成的助手回复下方会出现喇叭按钮；未登录时，Bundle 详情会说明需要登录 VibeDev，并提供“登录 VibeDev”。账号插件没有注册 `vibedev-tts`（0.12.0 之前的版本）时朗读不可用：不出现按钮，详情会说明这一点。详情以一张功能预览图开头：一条回复、高亮了朗读按钮的操作栏，以及它变成的语音。

回复随播放进度逐段提交合成，所以提前停止的朗读只为已经请求的段计费。`read-aloud` 行设置段长（`segmentSeconds`，30）和请求下一段的时机（`dispatchBelowSeconds`，15）；音色在 Bundle 详情里从所配置合成服务的音色中选择，保存在 `text-to-speech` 行（`voice`）。如需改用 DeepSeek 的合成服务（需要登录 DeepSeek 账号或配置 API Key），在 profile patch 中给该行设置 `defaultProvider: deepseek-tts`；它的音色是 `stella` 和 `tide`。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>维护者细节 — 点击展开</summary>

`cordis.patch.yml` 插入四行：带 `defaultProvider: vibedev-tts`（上游为 `deepseek-tts`）的 `text-to-speech`、`text-to-speech-deepseek`、`read-aloud` 和 `ui-read-aloud`。`vibedev-tts` 来自 VibeDev 账号插件（`@vibedev-si/dsh-vibedev` 0.12.0 及以上）。包入口在运行时不导出任何内容。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

[朗读子系统](../../../docs/subsystems/read-aloud.zh.md) · [分段控速决策](../../../.agents/notes/implemented/feature/2026-11-23-read-aloud-segment-pacing.zh.md)

-----

<a id="model-experience"></a>
## 模型体验

无，因为被组合的插件读取已存储的回复，播放的临时音频不进入模型请求。

#### KV 缓存影响

没有影响；模型请求、消息和 Session 事件都不变。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- 朗读只使用一个云端合成服务，默认是 VibeDev 的，所以需要该账号登录和网络连接；没有本地合成服务。代码块、表格和公式不会朗读，插件页没有说明这一点。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者细节 — 点击展开</summary>

`apps/web/tests/read-aloud.e2e.ts` 在实际交付的 Web 组合上启用这个 Bundle，因脚手架不加载 VibeDev 账号插件而在其夹具中选用 `deepseek-tts`，并以回环合成替身朗读一条预置的回复。

</details>
