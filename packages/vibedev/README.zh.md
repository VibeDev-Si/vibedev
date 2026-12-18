---
description: "叠加在 DeepSeek Harness SDK 之上的 VibeDev 产品包：共享默认配置、浏览器品牌以及 Web／Desktop 组合。"
kind: "package-group"
---

# packages/vibedev

[English](README.md) | 中文

## 概述

VibeDev 自有包在不改变上游身份的前提下组合产品能力。它们以私有 `@vibedev/dsh-*` 包系列随 VibeDev 应用打包；Fork 维护其源码，并在 [FORK-DELTA.md](../../FORK-DELTA.md) 中记录改动。

## 目录

- [包](#packages)
- [相关文档](#related-documentation)
- [开发备注](#dev-note)

-----

<a id="packages"></a>
## 包

| 包 | 职责 | ctx key |
|---|---|---|
| [`client-brand`](client-brand/README.zh.md) | VibeDev 浏览器侧边栏与对话视图品牌 | — |
| [`defaults`](defaults/README.zh.md) | 出厂 profile 共享的 VibeDev 产品组合 | — |
| [`web-defaults`](web-defaults/README.zh.md) | Web 与 Desktop 的 VibeDev 产品组合 | — |

<a id="related-documentation"></a>
## 相关文档

- [FORK-DELTA](../../FORK-DELTA.md) — VibeDev 相对上游保留的改动，包括这些包。
- [应用启动](../../docs/subsystems/boot.zh.md) — profile 如何加载提供 VibeDev 默认配置的 bundle。
- [包总览](../README.zh.md) — 所有包分组。

<a id="dev-note"></a>
## 开发备注

这些包沿用 dsh 发布系列版本，且不发布到 npm。
