---
kind: upgrade-guide
description: "Fork seeding now rejects an oversized completed-turn prefix before creating a child; the three limits are deployment configuration and callers must handle FORK_CONTEXT_TOO_LARGE."
---

# Bound the fork seed before it is copied

English | [中文](guide.zh.md)

## Change

The `fork` backend now admits the parent's completed-turn prefix before it cuts or copies the seed. `@deepseek-ai/dsh-subagent-fork-in-process` adds three deployment fields: `maxSeedEvents` (default 10,000), `maxSeedTextBytes` (default 16 MiB of UTF-8 string and key text), and `maxSeedNodes` (default 200,000 JSON values). A prefix over any limit makes the admission throw `SubagentError` with code `FORK_CONTEXT_TOO_LARGE` (the provider's `prepareContinuable` until dsh 0.3.0-alpha.1; since then its `admitSeed`, which the subagent manager calls before it copies the prefix); the message tells the caller to start a fresh subagent with a self-contained task. The rejection happens before a child session, catalog entry, persisted record, or model request exists. Nothing is truncated, no substitute child starts, and existing sessions and stored children are not rewritten.

The limits are conservative admission proxies, not exact memory measurements: the check counts events, string and key text bytes, and JSON values in the parent snapshot. It does not measure structural JSON, escaping, the copied object graph, the JSONL frame, compression buffers, or process RSS.

## Migration

1. Delete nothing. Existing `providerName`-only configuration keeps the documented limits. If a deployment needs a different ceiling, set positive integers for `maxSeedEvents`, `maxSeedTextBytes`, and `maxSeedNodes`; raise them only with measured memory headroom, because the defaults exist to keep one fork from exhausting the Host.
2. Treat `FORK_CONTEXT_TOO_LARGE` as a terminal refusal of this fork attempt: no child exists and retrying the same prefix cannot succeed. Start a fresh subagent with a self-contained task instead.
3. Verify a small fork still inherits every completed turn, while a parent above any limit fails before a child session, catalog event, persisted child, or child model request.
