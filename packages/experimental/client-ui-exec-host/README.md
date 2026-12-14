---
description: "Manage and test SSH hosts in VibeDev and choose a remote working directory for a session’s tools."
kind: "package-bundle"
---

# @deepseek-ai/dsh-client-ui-exec-host

English | [中文](README.zh.md)

## Summary

Enable **Plugins → More → SSH execution host** in VibeDev to run supported tools on a remote machine. In the local desktop app, save and test SSH connections or use existing OpenSSH aliases. Choose a host and directory for a new session without moving the local project, file tree, terminals or diffs. This experimental plugin is off by default.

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

After enabling the plugin, open **Settings → SSH hosts** on the local desktop. You can also open **New Session → Local machine** and choose **Add SSH host** or **Manage SSH hosts**, even before you have any hosts. You need `ssh` and `ssh-keygen` locally, an SSH server and a [supported login shell](../exec-host-ssh/README.md#node-runtime) on the destination.

### Add and test a host

- **Saved hosts**: enter a display name, host name or IP address, port (default `22`) and user. Use a key loaded in the local **SSH agent**, or browse to a **Private key** file. Enter only its local path (absolute or starting with `~/`), never key contents or a password. For a passphrase-protected key, unlock it in the agent first and choose **SSH agent**. Set the default working directory to an absolute remote path, or leave it blank for the remote home directory.
- **Local OpenSSH**: concrete aliases such as `Host dev` from `~/.ssh/config` are read-only here. You can test and use them directly. Change or remove them in the original configuration, then refresh the list. Use an alias if you need OpenSSH settings such as a jump host.

**Save** stores a connection locally without contacting the host. **Test connection** also works on an unsaved draft. Testing, browsing directories or using a host can automatically install Node.js, the execution service and, where supported, ripgrep in the remote user’s cache. The remote user needs write access to that cache.

For an unknown host key, use **Test connection** in the desktop app. Check the host, port, key type and single SHA256 fingerprint with the administrator over a separate trusted channel. If they match, check **I’ve verified that the fingerprint matches** and choose **Trust and continue**. Otherwise cancel. A changed or revoked key blocks the connection. Have the administrator verify the change and review the relevant trust record; the dialog cannot replace a key.

**Connected** means the remote service could list and access the resolved directory. The report shows the remote system, directory and write permission check. It does not create a test file. File search reports whether the service found an executable copy of ripgrep, not the result of a search.

The Bash check runs a fixed no-op with startup files disabled only when the Linux host reports executable Bash and a working read-only sandbox. A pass confirms only this command. If the sandbox is unavailable, ask the administrator to check that bubblewrap (`bwrap`) is installed and allowed for the SSH user. The macOS service has no command sandbox. The test never retries with broader permissions. Older services may not report Bash or search capabilities; the result then says **Not verified**.

### Choose where tools run

Choose **Save and use** in the editor or **Use in new session** on a listed host. Both check the connection before opening a new session in the verified directory. Neither changes your current conversation. **Save and use** saves first, so you can edit the entry even if the check fails. If you have no local workspace, VibeDev asks you to choose one for the file tree, terminals and diffs.

If Bash is restricted, unavailable or not verified, review the result and choose **Start session anyway** to use remote file tools. VibeDev rechecks the host before starting. **Test again** alone does not start a session.

To pick another directory, choose a host under **New Session → Local machine**. The directory picker starts at the saved default or the remote home directory. Browse or type an existing path. **Open** records the displayed directory; **Cancel** keeps the previous selection. The picker cannot approve an unknown key. Test the host in Settings first if the key is not yet trusted.

The session panel’s **Environment** section shows the host and directory. Supported file operations, searches and Bash commands run there under the remote user’s permissions and the tool policy. Tools that require a machine but don’t support remote execution fail instead of running locally. The local Host still handles the session log and model requests. To switch back, choose **Local machine** in the same menu. If the menu is no longer available, start a new local session.

### Edit or remove a saved host

Switch affected sessions back to **Local machine** before renaming a host, changing its connection settings or deleting it. The manager refuses changes that would disconnect a host selected by an open session. Changing only the default directory does not move an existing session. A change of address, port, user, authentication method or key path gives the host a new handle, so an old session cannot silently follow the new connection. Refresh the list if another edit has changed the entry.

VibeDev stores connection settings, including the private key path but not key contents, in `$DSH_HOME/state/ssh-profiles/hosts.json` on the desktop. It records approved public host keys in the adjacent `known_hosts`, even for a draft you never save. For OpenSSH aliases, the [SSH provider](../exec-host-ssh/README.md#use-this-package) defaults to `$DSH_HOME/state/exec-host-ssh/known_hosts`. Existing user and system trust records are checked, not edited.

**Delete** removes only the saved connection. It keeps your private key, trust records, session history and remote files. To revoke access, ask the server administrator to remove the relevant authorization.

### Configure the bundle

For a custom [profile](../../boot/app-boot/README.md#profiles), include `@deepseek-ai/dsh-client-ui-exec-host` in `dsh.profile.bundles`. Turning the bundle off in **Plugins** does not clear a session’s remote selection. The [working-directory guard](../../context/working-directory-context/README.md#use-this-package) blocks local fallback. Re-enable the bundle to use the selected host or start a new local session.

The bundle inserts four plugin rows, each without configuration:

| Row id | Package | Role |
|---|---|---|
| `exec-host` | [`@deepseek-ai/dsh-exec-host`](../exec-host/README.md) | Execution-host registry and remote execution |
| `exec-host-ssh-config` | [`@deepseek-ai/dsh-exec-host-ssh-config`](../exec-host-ssh-config/README.md) | One execution host for each concrete `Host` alias in `~/.ssh/config`, named after the alias |
| `tool-exec-host` | [`@deepseek-ai/dsh-tool-exec-host`](../tool-exec-host/README.md) | The Session's recorded selection, and routing of the tool calls that support execution hosts, in the default switch style |
| `client-ui-exec-host` | This package | Local desktop SSH settings, the New Session option and the session panel row |

A profile patch on `exec-host-ssh-config` can restrict [alias discovery](../exec-host-ssh-config/README.md#use-this-package) and specify a remote Node executable. These settings do not apply to desktop-managed hosts.

```yaml
- id: exec-host-ssh-config
  config:
    hosts: [dev]
    ssh:
      node: /opt/node/bin/node
```

By default, `tool-exec-host` uses `allowHostSwitch: false`: only a person chooses the execution host. Setting `allowHostSwitch: true` on that row also gives the model `list_host` and `change_host`.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The Host exposes two Typert Remote services. [`sshManager`](src/ssh-manager.ts) accepts only the authenticated local desktop peer, not other callers with an owner role. Its [types](src/types.ts) distinguish a connection draft from a registered host and a check result.

| Method | Behavior |
|---|---|
| `sshManager.list(signal)` | Returns `SshHostRow` entries with a handle, display name, source and revision. A `managed` row includes its `SshHostDraft`; an `openssh` row has a null draft and an empty revision. |
| `sshManager.save(draft, handle, revision, signal)` | Creates a profile with `null` and `''` as the handle and revision, or replaces the displayed revision of a managed profile. Returns the committed row. |
| `sshManager.removeHost(handle, revision, signal)` | Removes only the matching managed revision and releases its registration. |
| `sshManager.test(target, fingerprint, signal)` | Checks a `SshHostCheckTarget`: a `saved` handle, including an alias, or a `draft` in an isolated registry. Pass `null` first. After `trust`, retry once for the same target with the exact fingerprint the user verified, before the prompt expires. |

`SshHostDraft` carries `name`, `hostname`, `port`, `user`, `auth` (`agent` or `key`), `identityFile` (empty for `agent`) and `directory`. `SshHostCheck` is `verified` with `directory`, `platform`, `writable`, `sandbox`, `search` (null if unreported) and `bash` (`verified`, `restricted`, `unavailable` or `unknown`), `trust` with `hostname`, `port` and one entry in `keys` (`type` and `fingerprint`), or `failed` with an `issue` of type `SshHostIssue`. The [read-only probe](src/check-host.ts) gives Bash five seconds, returns no process output and waits for cancellation to settle. Rejected management requests use `sshManager/failed` with an issue, not raw SSH diagnostics.

[`execHostOption`](src/index.ts) owns the picker and session selection:

| Method | Behavior |
|---|---|
| `state(session, signal)` | Lists available hosts and the current selection. Only the local desktop receives managed hosts and their default directories. For other callers, `restricted: true` and `selection: null` indicate a remote target they cannot change, not local execution. |
| `listDirectories(handle, path, signal)` | Lists `path` or the remote home directory through `ExecHostFiles`. Returns the canonical path, home, breadcrumbs and direct subdirectories in name order. |
| `setSelection(session, handle, cwd, signal)` | Validates the host and canonical directory through `ctx.toolExecHosts.set()`. A cancelled, superseded or redirected selection is not recorded. |
| `clearSelection(session, signal)` | Returns tools to the local machine. If already local, records nothing. |

`tool-exec-host` records both picker and `change_host` selections as `workspace-root/change` with the unchanged local `cwd`. Returning to local omits `host`. The picker and panel show a read-only remote indicator for a restricted selection. This display rule does not change access to session history. For saved checks the client supplies the row's `revision` to reject an intervening edit.

`execHostOption/unknown-host` covers missing or inaccessible hosts. `execHostOption/not-a-directory` reports the requested path and its parent for missing or non-directory paths. `execHostOption/unavailable` identifies host or service failures and includes a reason when recognized. `execHostOption/refused` reports why the selection was denied. The picker displays localized guidance instead of raw diagnostics.

The client registers `remote-exec-host` in `conversation.hero.options` and `exec-host.execution` in `conversation.session.panel.environment.row`. They share a controller per session. The option supplies remote directory listings to the [`directory.browser.dialog` factory](../../client/ui-directory-picker-browse/README.md). The local desktop also registers `ssh-hosts` in `settings.section` and refreshes the picker after a save or deletion.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Tool execution hosts](../tool-exec-host/README.md) own the recorded selection, the `change_host` tool, and the execution-host registry the tools run on.
- [SSH configuration discovery](../exec-host-ssh-config/README.md) decides which aliases become execution hosts and how they connect.
- [Execution hosts](../exec-host/README.md) provide the daemons behind the execution hosts they register, and their providers decide which machines are registered.
- [Conversation slots](../../client/ui-conversation/README.md) declare the New Session row this option joins.

<a id="model-experience"></a>
## Model Experience

Indirectly, through the [`tool-exec-host` plugin](../tool-exec-host/README.md#model-experience), which routes supported tool calls to the selected host. By default the selected directory becomes the model’s working directory, and skills with local resources give way to the remote host’s skills. The model receives capability information from the execution connection, not the SSH settings report.

#### KV Cache effect

The option itself sends no model request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **One execution host per Session** — a Session runs on one execution host at a time. Selecting another host, or the local machine, replaces the recorded selection; running each tool call on its own host is the `parameter` style of the tool-exec-host plugin, which this option does not present.
- **No selection after a worktree** — the tool-exec-host service refuses a host change for a Session that has used the worktree plugin. The option keeps that reason pinned under the rows, and starting a new Session is the way to choose an execution host.
- **Existing directories only** — the remote picker has no **New folder** action.
- **Initial load** — the option stays hidden if the initial session state cannot be read. A failed refresh keeps the previous list.
- **Desktop-only management** — browsers and remote views cannot manage, browse, select or switch away from desktop-saved hosts. The picker can still list other registered hosts, including OpenSSH aliases. Connecting to an alias requires a trusted key or a verified `ssh.hostKeys` pin. With no visible hosts or selection, the browser hides the option.
- **Unavailable keys** — a missing or linked private key leaves the saved entry editable but unavailable for selection. Choose a regular local key file or use the SSH agent.
- **Command sandbox** — under **Workspace Write** or **Read Only**, the session offers no shell unless the remote service reports both Bash and a usable sandbox runner (`bwrap` on Linux). File tools use the execution host’s own file guard. See [tool-exec-host limitations](../tool-exec-host/README.md#known-limitations-and-deferred-work).
- **Platform limits** — `glob` and `grep` need remote ripgrep. Native Windows destinations do not support remote Bash, ripgrep or confined commands. A listed alias is not evidence that the remote service can start.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
