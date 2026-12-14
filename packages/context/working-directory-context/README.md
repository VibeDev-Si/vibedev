---
description: "Tell the model which directory it works in and prevent local fallback when a selected remote host loses its routing service."
kind: "package-reference"
---

# @deepseek-ai/dsh-working-directory-context

English | [中文](README.zh.md)

## Summary

`dsh-working-directory-context` tells the model which directory it works in. If the Session selected a remote host but its routing service is missing, the model receives recovery instructions instead of a local path. The plugin blocks tool calls that would silently run locally. The `dsh-base` and `dsh-sdk-minimal` bundles mount it beside [`dsh-working-directory`](../../session/working-directory/README.md).

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount this plugin in a composition with `@deepseek-ai/dsh-working-directory` and `@deepseek-ai/dsh-system-prompt`, the two services it injects. It takes no configuration.

```yaml
- name: '@deepseek-ai/dsh-working-directory-context'
```

Without a remote selection, the line names the Session's validated local directory. With the experimental [`dsh-tool-exec-host`](../../experimental/tool-exec-host/README.md) plugin and `allowHostSwitch: false`, the selected execution host is the Agent's only machine, so the line names its remote directory instead. With `allowHostSwitch: true`, the line names the local directory and the routing plugin describes the selected host separately. Recovering a local directory does not switch hosts.

If a remote selection survives removal of the routing service, restore the remote execution extension or start a new local Session. The selection stays recorded. Restoring the service or explicitly returning to the local machine clears the warning on the next assembly.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the design of the plugin; the observable behavior is covered in [Use this package](#use-this-package).

### Design concept

The outer `system-prompt/assemble` listener restores the required `working-directory:current` entry after inner transforms. Assemblies without an Agent carry no entry. The listener validates the local directory through `ctx.workingDirectory.ensure` unless the Session has a remote selection but `ctx.get('toolExecHosts')` is absent. In that case, even a missing local project cannot hide the routing warning.

While `tools` is available, a guard checks the same condition at execution time. It denies local-only and `bound` calls without a resolved target as `HOST_UNAVAILABLE`. It leaves `independent` and `explicit` tools, calls already bound to a remote host (including program calls and explicit `prefix` or `parameter` targets), and calls without an Agent unchanged.

Disposing the plugin removes the entry, listener and guard. An assembly that is in progress when the plugin is disposed rejects with `WorkingDirectoryError` `WORKING_DIRECTORY_UNAVAILABLE`.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Directory context, assembly listener and tool guard |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the package-level contract is not enough.

- [Working directories](../../../docs/subsystems/working-directory.md) — directory selection, recovery, and model context.
- [`dsh-working-directory`](../../session/working-directory/README.md) — the directory service this plugin validates through and reads.
- [`dsh-tool-exec-host`](../../experimental/tool-exec-host/README.md) — execution-host selection and `allowHostSwitch`.
- [Context group map](../README.md) — sibling request-context packages.

-----

<a id="model-experience"></a>
## Model Experience

### Working directory context

#### What the model sees

Every Agent request carries one required runtime-context line, even when optional runtime context is off. The path is JSON-quoted and never interpolated, so `{{name}}` stays literal. A prompt-assembly transform cannot remove or replace the line.

##### Runtime-context line

```markdown
Current working directory: "<path>".
```

##### Missing route for the selected execution host

```markdown
Routing to the selected remote host is unavailable. Do not run tools locally. Ask the user to restore the remote execution extension or start a new local session.
```

#### Token effect

Changing the displayed directory or entering or leaving the warning state appends one runtime-context snapshot. An unchanged line adds nothing. A denied tool call adds an error result.

#### KV Cache effect

The line stays out of the system prompt, so the cached prefix is the same in every directory; a changed value appends one runtime-context snapshot after retained history.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Missing original project** — except while reporting a missing route, the plugin validates the local directory even when it names a remote directory. If both the local directory and original project are unavailable, `ensure` rejects and model turns fail until a directory is [restored or selected](../../session/working-directory/README.md#known-limitations-and-deferred-work).
- **Host directory not revalidated** — the line names the execution host's directory as the selection recorded it; nothing checks before a request that the directory still exists on that host.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
