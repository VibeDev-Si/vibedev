---
description: "VibeDev product composition shared by the shipped profiles."
kind: "package-bundle"
---

# @vibedev/dsh-defaults

English | [中文](README.zh.md)

## Summary

This bundle applies the product layer over `dsh-base`: VibeDev identity, disabled DeepSeek telemetry, the VibeDev account plugin, VibeDev Messages, the VibeDev guide, VibeDev remote access and FK Claude in the Desktop profile, the translation service and gateway model/search defaults. Official DeepSeek account rows remain available as the second account.

## Table of Contents

- [Configuration and ownership](#configuration-and-ownership)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="configuration-and-ownership"></a>
## Configuration and ownership

[cordis.patch.yml](cordis.patch.yml) owns the row configuration. Profile and home patches can override it; the account plugin, VibeDev Messages, the VibeDev guide, VibeDev remote access and FK Claude are npm dependencies pinned to exact versions. In Web and Desktop, the account plugin's VibeDev entry shows the account pages. The application ships no VibeDev Ecosystem, so the entry has no Plugins section. The `vibedev-messages` row sets no config: Desktop hands the chat to the plugin through its bridge when the build names a Messages deployment, and every other composition uses the plugin's defaults, the production chat site. The dsh-vibedev-super row repeats the guide package's own row and keeps the id under which the guide saves its progress. The `vibedev-remote-access` row repeats the remote-access package's own row (tunnel mode, production endpoints), so a copy installed by hand adds no second row, and adds a `disabled` condition: the Desktop profile runs it, and another profile only when it selected the plugin's bundle itself (`startedBundles` of the profile context), as a copy installed by hand does, because the cloud's `web` profile runs the same package in login mode under its own row. The `dsh-cc` row (FK Claude) repeats its package's own row and carries the same condition, and it is also off in a profile that started with `dsh-oh-my-claude`, which registers the same provider `claude-code`: a second registration fails, so one of the two would fail at every start, and the plugin the person installed keeps the provider.

Production uses `https://api.vibedev.studio` and disables development-key fallback (`apiKeyEnv: ''`): users sign in, then select a model. Media URLs remain the complete server-returned signed URLs (expected storage host `https://media.vibedev.studio`). Every origin has separate credentials and media state; historical unmarked login and task records stay intact but are not restored, so upgrades require a new login. The candidate overlay is no longer shipped. Local verification does not remove the server's 503 gate or issue real model or paid media requests; see the [upgrade guide](../../../docs/upgrade-guide/v0.2.1-alpha.1/vibedev-gateway/guide.md).

<a id="model-experience"></a>
## Model Experience

### Product identity

#### What the model sees

The system-prompt consumer renders the configured `personaPrefix`; Web and Desktop replace it through the later web-defaults layer.

##### Package-owned prompt text

```markdown
You are an AI agent running in VibeDev.
```

#### Token effect

The identity prefix adds a fixed amount of input text; account and provider selection alone add no prompt tokens.

#### KV Cache effect

Changing the rendered persona or selected model can invalidate provider prefix reuse. Credential changes do not enter the prefix.

## Known Limitations and Deferred Work
<a id="known-limitations-and-deferred-work"></a>

- These defaults apply only to profiles that include the bundle. Telemetry-disabled defaults do not govern separately installed plugins or user overrides.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers</summary>

None.

</details>
