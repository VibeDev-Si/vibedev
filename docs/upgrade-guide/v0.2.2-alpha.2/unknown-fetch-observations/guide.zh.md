---
kind: upgrade-guide
description: "Fetch消费方必须处理未观测的最终URL和目标状态，不再假设它们始终是字符串和数字。"
---

# 处理未知的Fetch观测

[English](guide.md) | 中文

## 变更

`WebFetchResult.url`和`statusCode`及对应的`WebFetchResultView`字段允许null，表示提供方未观测目标最终地址或HTTP状态。提取提供方独立保留请求URL，返回标题与Markdown，不编造HTTP200。现有HTTP提供方继续返回观测到的最终URL与目标状态。既有存储结果仍可读取，不改写，也不追溯认证其事实。

`WebFetchBody`保留html/text类型，text可携带`format: 'markdown'`。`truncated`表示明确省略，可选的`sourceCompleteness`表示源响应证据。缺失或unknown不意味着正文完整。`WebBlockLabels`新增请求地址、最终地址未知、目标状态未知、提取内容及来源正文完整性未知的必填本地化标签。

## 迁移

1. 消费`@deepseek-ai/dsh-web`或`@deepseek-ai/dsh-tools`结果时，先判断最终URL或目标状态是否为null。单独保留`requestedUrl`；旧结果缺失时保留原请求参数。不得用请求URL填充未知最终地址，也不得用供应商API状态填充未知目标状态。
2. Markdown文本直接通过，不做HTML转换。提取提供方没有证据时标记来源完整性未知，未截断不是证据。参见[Web结果参考](../../../subsystems/web.zh.md)。
3. 补齐`WebBlockLabels`新增的五个属性：`requestedUrl`、`finalUrlUnknown`、`targetStatusUnknown`、`extractedContent`与`sourceCompletenessUnknown`。文案仍由调用方locale字典拥有。
4. 同时验证旧HTTP结果与最终URL/状态为null的提取结果：前者保留真实HTTP事实，后者显示未知并独立显示截断。无需改写Session数据或改变提供方选择。
