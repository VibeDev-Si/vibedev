---
kind: upgrade-guide
description: "Fetch consumers must handle unobserved final URLs and target statuses instead of assuming strings and numbers."
---

# Handle unknown Fetch observations

English | [中文](guide.zh.md)

## Change

`WebFetchResult.url` and `statusCode`, and the corresponding `WebFetchResultView` fields, now allow null when a provider cannot observe the target's final address or HTTP status. Extraction providers retain the requested URL separately and return title/Markdown without inventing HTTP 200. Existing HTTP providers still return observed final URLs and target statuses. Existing stored results remain readable; they are not rewritten or retrospectively authenticated.

`WebFetchBody` keeps its html/text kinds; text can carry `format: 'markdown'`. `truncated` indicates explicit omission, while optional `sourceCompleteness` represents source-response evidence. Missing or unknown evidence does not imply complete content. `WebBlockLabels` adds required localized labels for requested URLs, unknown final URLs, unknown target statuses, extracted content and unknown source completeness.

## Migration

1. In consumers of `@deepseek-ai/dsh-web` and `@deepseek-ai/dsh-tools`, branch on null before using a final URL or target status. Keep `requestedUrl` separate; for an older result that omits it, retain the original request argument. Never fill a missing final URL with the request URL or a missing target status with the supplier API's status.
2. Pass text Markdown through without HTML conversion. Extraction providers set unknown source completeness unless they have evidence; a false truncation flag alone is not evidence. See the [web result reference](../../../subsystems/web.md).
3. Supply the five added `WebBlockLabels` properties: `requestedUrl`, `finalUrlUnknown`, `targetStatusUnknown`, `extractedContent` and `sourceCompletenessUnknown`. Keep their strings in the caller's locale dictionary.
4. Verify both an old HTTP result and an extraction result with null final URL/status. The former must retain its actual HTTP facts, while the latter must show unknown facts and separate truncation. No Session-data rewrite or provider-selection change is required.
