---
description: "VibeDev product composition for Web and Desktop."
kind: "package-bundle"
---

# @vibedev/dsh-web-defaults

English | [中文](README.zh.md)

## Summary

This bundle follows `dsh-web-app`: it disables DeepSeek product analytics, branding and account notices, loads the VibeDev browser brand, turns on Discover with VibeDev's plugin index, places the DeepSeek account in the secondary sidebar entry and configures the Web server.

## Table of Contents

- [Configuration and ownership](#configuration-and-ownership)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="configuration-and-ownership"></a>
## Configuration and ownership

[cordis.patch.yml](cordis.patch.yml) owns the complete patched rows, including the Web persona and current-profile plugin installation guidance.

This bundle inserts no row for the VibeDev Ecosystem (`@vibedev-si/dsh-ecosystem`), which VibeDev no longer ships; plugins are found and installed through Discover. A profile that installed the ecosystem itself and runs it keeps it as an ordinary plugin with its own row and sidebar entry, and can uninstall it on the Plugins page. A copy a profile holds but does not run, as an update of the built-in ecosystem left it, is cleaned up once: it is uninstalled the first time the desktop app starts in a release without the ecosystem. A copy installed and switched off after that stays. The Desktop Host declares one plugin application-owned, the account plugin from `@vibedev/dsh-defaults`: it cannot be switched off or uninstalled, but a newer compatible profile copy can update it, and removing that copy restores the shipped version after a restart. Only one copy of it runs.

The package module itself is the row `vibedev-web-runtime`: dsh-v0.2.1-alpha.2 replaced the `webRuntime` service with `webStartup`, and plugins written for earlier releases (the media viewer, Better Sidebar) inject `webRuntime`. The row provides it as alpha.1 did, from the bind host and the `--trusted-host` values.

Discover, the Plugins page tab that lists the plugins of plugin market indexes, is on by default. The bundle inserts the two rows upstream's optional custom plugin markets bundle inserts: `plugin-market` ([`@deepseek-ai/dsh-plugin-market`](../../boot/plugin-market/README.md), disabled without a profile as upstream's row is) with `config.indexes` set to VibeDev's reviewed index `https://download.vibedev.studio/plugin-index/index.json`, and `ui-plugin-market` ([`@deepseek-ai/dsh-client-ui-plugin-market`](../../client/ui-plugin-market/README.md)). Sources saved in Discover replace that list in the profile patch. A profile that also selects the custom plugin markets bundle still composes each row once: [app-boot](../../boot/app-boot/README.md#profiles) skips a bundle that only inserts rows adding nothing to the rows before them, and each field that bundle sets on the two rows has the same value here. Desktop removes an empty source list that an earlier release saved, which would otherwise replace the VibeDev index ([Desktop](../../../apps/desktop/README.md)).

The Creator preset row `preset-cordis` is restated with its `tool-plugin-market` row switched off, because the mounted `pluginMarket` service would otherwise give Creator sessions the `plugin_market` tool. `tests/patch.spec.ts` keeps the restatement equal to `dsh-web-app`'s in every other field.

The account UI row `ui-settings-account` makes the DeepSeek account the second account: `secondary: true` moves its entry into the sidebar foot and leaves Settings, feedback and API Key out of its menu, and `onboarding: false` keeps the product onboarding that follows a DeepSeek sign-in off. `contactFormUrl` is `https://vibedev.studio/` in place of the plugin's default, DeepSeek's Feishu questionnaire, which would receive the DeepSeek UID, the version and device details. The second account's menu shows no feedback entry, VibeDev's feedback lives in the VibeDev account menu, and VibeDev's site has no feedback page, so the address only keeps DeepSeek's form out of VibeDev. A patch replaces the row's whole config, so the three keys are stated together.

<a id="model-experience"></a>
## Model Experience

### Web persona and plugin guidance

#### What the model sees

The system-prompt consumer renders `personaPrefix` with the selected model; `personaSuffix` is the package-owned plugin guidance. Since `dsh-v0.2.1-alpha.2` the working directory is no longer a prompt variable: the `working_directory` tool reports it.

##### Package-owned prompt text

```markdown
You are a coding agent running in VibeDev, powered by the {{model}} model.

Plugins in VibeDev are installed, enabled, and removed on the Plugins page (Plugins → Add plugin), which installs into the profile this app runs. When the user asks to install a plugin, send them there with the package name. The command-line equivalent, when `vibedev-app` is on PATH, is `vibedev-app plugin --profile desktop add <package>` for the desktop app, which must be fully quit first. Plugin READMEs written for DeepSeek Harness say `dsh plugin --profile web add <package>`: never run that for VibeDev. A `dsh` command on PATH belongs to the separate DeepSeek Harness app, and a `web` profile is not the one the VibeDev desktop app loads.
```

#### Token effect

The persona and installation guidance add fixed text; the rendered model name determines the remaining input tokens.

#### KV Cache effect

Changes to the persona, model or directory can invalidate request-prefix reuse; browser branding and account-menu geometry do not enter model input.

### Creator tools

#### What the model sees

Creator sessions have the tools of `dsh-web-app`'s Creator preset: the `plugin_market` tool stays off although Discover mounts the `pluginMarket` service it reads.

#### Token effect

None: no tool schema is added or removed.

#### KV Cache effect

None: the Creator tool set does not change.

## Known Limitations and Deferred Work
<a id="known-limitations-and-deferred-work"></a>

- This layer requires the Web composition. It does not configure headless profiles or native desktop installer branding.
- The restated Creator preset does not follow `dsh-web-app` changes by itself: `tests/patch.spec.ts` fails until an upstream merge brings the restatement along.
- Creator sessions do not offer `plugin_market`, also in profiles that switched on the custom plugin markets bundle, where earlier releases offered it.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers</summary>

None.

</details>
