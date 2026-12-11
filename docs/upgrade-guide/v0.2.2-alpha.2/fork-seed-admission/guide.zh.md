---
kind: upgrade-guide
description: "fork 初始内容现在会在创建子 agent 之前拒绝超大的已完成轮次前缀；三项限制属于部署配置，调用方必须处理 FORK_CONTEXT_TOO_LARGE。"
---

# 在复制之前限制 fork 初始内容

[English](guide.md) | 中文

## 变更

`fork` 后端现在会在裁剪或复制初始内容之前，对父级的已完成轮次前缀执行准入检查。`@deepseek-ai/dsh-subagent-fork-in-process` 新增三个部署字段：`maxSeedEvents`（默认 10,000）、`maxSeedTextBytes`（默认 16 MiB 的 UTF-8 字符串与键文本）和 `maxSeedNodes`（默认 200,000 个 JSON 值）。前缀超出任一限制时，准入检查会抛出带有 `FORK_CONTEXT_TOO_LARGE` 代码的 `SubagentError`（dsh 0.3.0-alpha.1 之前由提供方的 `prepareContinuable` 执行；之后由提供方的 `admitSeed` 执行，subagent 管理器在复制前缀之前调用它）；错误消息要求调用方改用自包含任务启动一个全新 subagent。拒绝发生在子会话、目录条目、持久化记录或模型请求存在之前。不会截断内容，不会启动替代子 agent，也不会重写已有会话或已存储的子 agent。

这些限制是保守的准入代理，而不是精确的内存测量：检查统计父级快照中的事件数、字符串与键文本字节数，以及 JSON 值数量。它不衡量 JSON 结构字符、转义、复制的对象图、JSONL 帧、压缩缓冲或进程 RSS。

## 迁移

1. 不需要删除任何数据。仅配置 `providerName` 的现有配置会沿用文档中的限制。若部署需要不同的上限，请为 `maxSeedEvents`、`maxSeedTextBytes` 和 `maxSeedNodes` 设置正整数；只有在测得内存余量后才应提高上限，因为默认值的目的就是避免单次 fork 耗尽 Host。
2. 把 `FORK_CONTEXT_TOO_LARGE` 视为本次 fork 尝试的终态拒绝：子 agent 不存在，重试相同前缀也不会成功。请改用自包含任务启动一个全新 subagent。
3. 验证小型 fork 仍继承所有已完成轮次，而超出任一限制的父级会在子会话、目录事件、持久化子 agent 或子级模型请求之前失败。
