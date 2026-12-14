---
description: "Let the model switch the host that its tool calls run on among registered execution hosts."
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-exec-host

English | [中文](README.zh.md)

## Summary

Run supported tools such as `read`, `write`, `edit` and one-shot `bash` on another machine in the [execution-host registry](../exec-host/README.md). In the default `switch` style, a Host plugin selects a host and directory for the Session. That choice survives resume and fork. Enabling `allowHostSwitch` lets the model list and switch hosts. Alternatively, `parameter` adds a host argument and `prefix` creates per-host tools such as `build_read`. This experimental package requires explicit composition.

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

Insert the execution-host registry, at least one execution-host provider, and this plugin. The [Execution Host bundle](../client-ui-exec-host/README.md) includes all three, supports saved hosts and concrete SSH `Host` aliases, and offers a New Session picker with `allowHostSwitch` off. The plugin uses `ctx.tools.setHosts()` to route supported tools from the root selected by its scope or a descendant preset. The root can load later or reload independently; while it is unavailable, calls fail with `TOOL_REGISTRY_UNAVAILABLE`. This overlay, passed with `--patch`, adds an SSH host to the base bundle:

```yaml
- insert:
    - id: exec-host
      name: '@deepseek-ai/dsh-exec-host'
    - id: exec-host-ssh
      name: '@deepseek-ai/dsh-exec-host-ssh'
      config:
        handle: build
        displayName: Build machine
        host: build-box
    - id: tool-exec-host
      name: '@deepseek-ai/dsh-tool-exec-host'
```

With a PTC root, supported tools called by a program inherit the host and directory of its `run_code` call. With `allowHostSwitch`, a program can call `list_host` and `change_host`. A selection applies from the next `run_code` call. The `prefix` style over a PTC root fails at load, since a prefixed `run_code` would lose its program-entry role.

In `switch` style, the Session's remote selection hides local shells even if the host is unreachable. Only an eligible target can offer [one-shot Bash](../../shell/tool-bash/README.md#running-on-a-remote-execution-host). Selecting the local machine restores the preset's local tools. The desktop file tree and terminals stay local throughout.

| Field | Default | Meaning |
|---|---|---|
| `style` | `switch` | How the model chooses a host: `switch` (`change_host`), `parameter` (an optional parameter on supported tools), or `prefix` (prefixed copies of supported tools) |
| `parameter` | `host` | Parameter name of the `parameter` style |
| `separator` | `_` | Separator between host and tool name in the `prefix` style |
| `localAlias` | `local` | Host name of the machine dsh runs on |
| `allowHostSwitch` | `false` | In `switch` style, offer `list_host` and `change_host` and label instruction and skill paths with their host |

Other plugins read `allowHostSwitch` and the local alias from `ctx.toolExecHosts`. Without `allowHostSwitch`, a host that a Host plugin selects is the model's only machine: the working-directory line and the `workspace-write` root in the model's context give that host's directory; workspace instructions keep this machine's user-global instructions and add the host's `~/.dsh/AGENTS.md` and `~/.agents/AGENTS.md`, named by absolute path, before that host's checkout; the skill catalog holds the host's project and home skills, and other skills whose resources are at a URL or that have no resource base, and none installed on this machine; connector CLI paths and the DeepSeek Harness checkout and Web GUI URL of this machine are left out. With `allowHostSwitch`, this machine's user-global instructions and skills stay available while another host is selected, and instruction and skill paths name their host.

If you restrict which tools the model can call, include `list_host` so it can discover host names before it switches.

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-tool-exec-host) is the exhaustive field reference. `list_host` lists the local alias and registered host names without connecting to them or switching hosts. `change_host`, offered only with `allowHostSwitch`, accepts a registered execution host handle or `localAlias`. Its optional `cwd` selects the host's directory for relative paths; a relative `cwd` resolves against the host's last directory. Without `cwd`, the host's last directory in this Session is selected again, else the daemon's working directory. Each call targets a host and a directory: in the `switch` style, the selected ones; in the `parameter` and `prefix` styles, the named host and the directory last selected there, else the host's default directory. The local host always uses the Session's working directory. An execution host handle equal to `localAlias` fails every `change_host` call with `EXEC_HOST_ALIAS_CONFLICT`; `list_host` and the `prefix` style leave that host out. Once the Session's log records the worktree plugin creating or entering a checkout, every `change_host` call fails with `HOST_SWITCH_AFTER_WORKTREE` before it contacts a host or changes the selection, also after the Session leaves the checkout or resumes, and from a `run_code` program; installing the worktree plugin alone does not block switching.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

`ExecHostToolRegistry` is the execution-host registry: it has no tools of its own, and `ctx.tools` includes in it a view of the root each viewing scope selects, resolved at every query. It offers that view as an `ExecHostStyle` rewrites it. `SwitchStyle` copies each entry that declares neither `host: 'explicit'` nor `'independent'`, preserving its prototype and property descriptors, and adds `resolveHost`, which returns the target the calling Agent's Session selected: the host and its directory. Each copy names its source in `origin`, which the PTC root's prompt sections follow. A style keeps one copy per root definition, because a model step admits only the entry objects it declared. The tools pipeline calls `resolveHost` once while preparing a root call, refuses unsupported combinations before policy, and gives program calls the target of their `run_code` call.

`ctx.toolExecHosts` is the Host service a Host plugin uses instead: `hosts()` lists the selectable hosts, `selectionOf(session)` reads the selection, and `set(session, { host, cwd } | undefined)` records one after checking the directory with one remote function run. `allowHostSwitch` and `localAlias` report the configuration that decides how model context describes hosts. Both paths append `workspace-root/change` `{ cwd, host: { id, cwd } }`, whose `cwd` is the Session's current local directory and whose `host` names the execution host and its directory; selecting the local host appends `{ cwd }` alone. The working-directory service has no operation for this event, so the plugin appends it directly, reading the local directory in the same synchronous step. Directory readers read only `cwd`, so they never treat a path on another host as a local directory. The host-only `toolExecHost` projection folds these events into the last directory of each execution host and whether the Session used the worktree plugin.

`set` also accepts an optional third argument with `signal` and an optional synchronous `beforeCommit` check. A cancelled or superseded request cannot overwrite a later selection while waiting for a directory. The daemon checks absolute paths in its own platform syntax.

In `switch` style, `agent/prepare-tools` checks the selected host before the loop captures the tools for a model step. It reuses a live handshake or tries to connect if the host is still registered. This check neither prompts for nor grants trust, and it runs no Bash command. Restoring an idle Session, inspecting the tool catalog, and retrying a prepared request do not trigger the check. An ordinary connection failure leaves the selection intact and the connection unverified; cancellation stops preparation.

Tools that support execution hosts read the target from `exec.host` and run through the execution-host registry themselves.

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry, configuration, prompt context, and style selection |
| [`src/style.ts`](src/style.ts) | `ExecHostToolRegistry`, `ExecHostStyle`, the shared style base, and definition copying |
| [`src/switch-style.ts`](src/switch-style.ts) | Switch style |
| [`src/target-context.ts`](src/target-context.ts) | Connection checks and remote environment context for `switch` |
| [`src/parameter-style.ts`](src/parameter-style.ts), [`src/prefix-style.ts`](src/prefix-style.ts) | Parameter and prefix styles |
| [`src/aliases.ts`](src/aliases.ts) | Host names of the local and registered execution hosts |
| [`src/selection.ts`](src/selection.ts) | Selection projection over `workspace-root/change` |
| [`src/list-host.ts`](src/list-host.ts), [`src/change-host.ts`](src/change-host.ts) | Host discovery, selection, and the remote directory check |
| [`src/service.ts`](src/service.ts) | `ctx.toolExecHosts`: hosts, selection, recording one, and whether the model can switch hosts |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Execution-host registry](../exec-host/README.md) — handles, remote functions, and connection lifecycle.
- [Execution-host subsystem](../../../docs/subsystems/exec-host.md) — public service reference.
- [File tools](../../fs/tool-fs/README.md) — `read`, `write`, and `edit` on another host.

-----

<a id="model-experience"></a>
## Model Experience

### Host discovery and selection schemas

#### What the model sees

In the switch style with `allowHostSwitch`, the plugin registers the [`list_host` and `change_host` tool schemas](../../../docs/tool-catalog.md#deepseek-aidsh-tool-exec-host). `list_host` takes no arguments and returns the host names and their display names, local first. `change_host` takes a `host` and an optional `cwd`, then reports the selected host and directory. Without the setting, the plugin registers neither tool.

##### Verbatim text for the `change_host` description

```markdown
Select the host that your following tool calls run on. After switching, use the tools offered for the new target. Tools that do not support the selected host fail; select the local host to use them again. Called from a run_code program, the selection applies from the next run_code call, and the program keeps running on its current host.
```

#### Token effect

The two schemas have a fixed token cost. The host list adds result tokens only when the model calls `list_host`.

#### KV Cache effect

Host registration changes do not change these two schemas. The selected target can change which shell tools are declared. `list_host` adds its result to the conversation like any tool result.

### Selected host context

#### What the model sees

In `switch` style, a remote selection adds a `Remote execution` entry with the target OS, Bash, command sandbox and ripgrep status from the authenticated connection. Without a live handshake it says `No verified connection. Do not assume the remote system or command availability. Ask the user to test the connection.` It omits transport errors and warns against substituting local commands or agents. By default it names the remote handle and the working-directory line shows the remote directory. With `allowHostSwitch`, the working directory stays local, a separate line below it identifies the selected host as shown below, and [workspace instruction](../../context/agent-instructions/README.md#model-experience) paths and the [base directory of a loaded skill](../../skill/tool-skill/README.md#model-experience) end with `on host "<host>"`.

##### Verbatim text while the local host is selected

```markdown
Tool calls run on the local machine, host "<local alias>".
```

##### Verbatim text while another host is selected

```markdown
Tool calls run on host "<host>" (<display name>) in directory "<cwd>"; relative paths resolve against that directory. The working directory applies to host "<local alias>". Tools that do not support this host fail.
```

#### Token effect

Only a remote selection adds the environment entry; its length varies with the reported capabilities. With `allowHostSwitch`, the separate host line adds about 12 tokens locally or 60 remotely. Each labeled instruction or skill path adds about 5 tokens. A host switch sends the workspace instructions whose files differ in the selected checkout, and the complete chain only when the working directory lies at another depth under its project root.

#### KV Cache effect

Changes to the host, directory or reported capabilities can change the runtime context. If the shell schema changes too, reuse can end at the first changed tool definition.

### Host parameter in the `parameter` style

#### What the model sees

Tools that support execution hosts receive an optional string parameter named by `parameter`, described as `Host to run this call on. Omit it, or pass "<local alias>", to run on the local machine.` Other tool schemas are unchanged; this style registers neither host tool nor selected-host context.

#### Token effect

About 25 tokens per supporting tool schema, in every request.

#### KV Cache effect

Prefix-stable; the parameter text does not change with registrations.

### Prefixed tools in the `prefix` style

#### What the model sees

For each registered execution host, each supporting tool appears again as `<host><separator><tool>`, with its handle reduced to `[a-zA-Z0-9_-]`, and its description starts with `Runs on host "<handle>". `. Unprefixed tools run locally; this style registers neither host tool nor selected-host context.

#### Token effect

One full copy of each supporting tool schema per registered execution host, in every request.

#### KV Cache effect

Prefix-stable while the set of registered execution hosts stays the same; registering or removing an execution host changes the tool schemas and invalidates reuse from them onward.

### Tool calls on another host

#### What the model sees

Local shells disappear from the tool list for a remote selection. A call routed to a host its tool does not support fails with `HOST_UNSUPPORTED`.

#### Token effect

Ordinary tool-result tokens; the plugin adds no fixed text.

#### KV Cache effect

Append-only: results join the transcript like any tool result.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Only `bound` tools run on the selected host** — `independent` and `explicit` tools do not inherit the selection. Other local-only tools may be hidden; calls routed to an unsupported target fail with `HOST_UNSUPPORTED`.
- **The model switches hosts only where a deployment allows it** — no profile or bundle sets `allowHostSwitch`; the Execution Host bundle's New Session option selects the host through `ctx.toolExecHosts.set()`, and a composition that wants model-driven switching sets the flag.
- **A Session that used the worktree plugin stays on this machine** — checkout records describe local directories, so `change_host` refuses to switch hosts in such a Session; start a new Session to use another host. The `parameter` and `prefix` styles do not check this, since their calls record no selection.
- **An explicit local directory change selects this machine** — automatic recovery of a missing local directory preserves the remote selection.
- **Removing the routing plugin does not clear the selection** — if the Session still names a remote host, the [working-directory guard](../../context/working-directory-context/README.md#understand-the-implementation) blocks local fallback with `HOST_UNAVAILABLE`, including on resume. Restore routing or start a new local Session.
- **Child Agents start on this machine** — subagent and workflow children have Sessions of their own, whose selection starts at the local host.
- **Selecting a host notifies directory observers** — readers of `workspace-root/change`, such as the change-request panel, receive each selection as an event with an unchanged `cwd` and may re-inspect the local checkout.
- **Result paths carry no host** — `path` values in results are paths on the selected host, with no marker naming it.
- **File access does not imply command access** — the daemon guards writes separately. In `read-only` or `workspace-write`, a selected host without a working command sandbox offers no shell. The shipped daemon supports `bwrap` on Linux, not a macOS runner. Local writable roots do not transfer.
- **Selecting a host grants no additional permissions** — each tool enforces its policy and any required approvals. For SSH trust or sandbox issues, [test the connection](../client-ui-exec-host/README.md#use-this-package) and follow the diagnosis.
- **The skill menu lists this machine's skills** — the Web UI's `/` menu reads the Session's local directory on this machine, so while another host is selected it can offer a skill that the agent's catalog lacks, and choosing one sends its name as plain text.
- **Windows targets have no remote shell** — a Windows client can still use Bash on an eligible POSIX target.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The selected-host line and remote environment entry follow the working directory at offsets one and two, respectively.

</details>
