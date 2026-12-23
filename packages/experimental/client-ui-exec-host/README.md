---
description: "Manage and test SSH hosts in VibeDev, and add a folder on a host as a workspace whose Sessions run their tool calls there."
kind: "package-bundle"
---

# @deepseek-ai/dsh-client-ui-exec-host

English | [中文](README.zh.md)

## Summary

Enable **Plugins → More → SSH execution host** in VibeDev to work in folders on other machines. The desktop app saves and tests SSH hosts under **Settings → SSH hosts**; concrete `Host` aliases of the SSH configuration are available too. **Add a folder on another machine**, beside the unchanged **Add workspace** in the sidebar header, adds a host's folder as a workspace. Every Session of that workspace runs its tool calls there, and a new Session's workspace control names the host. The file tree, terminals, and diffs show an empty local folder. This experimental plugin is off by default.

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

Enable the plugin under **Plugins → More → SSH execution host**; **Plugins** turns it off again. This machine needs `ssh` and `ssh-keygen`, and each destination needs an SSH server and a login shell supported by the [SSH provider](../exec-host-ssh/README.md#node-runtime), which uses a compatible Node on the destination's `PATH` and installs Node for recognized targets otherwise. While the bundle is off, tools run on this machine, also in a Session that has a host.

### Add and test a host

Open **Settings → SSH hosts** in the desktop app on this machine, or press **Add a folder on another machine** in the sidebar header and choose **Add SSH host** or **Manage SSH hosts**, even before there is any host.

- **Saved hosts**: enter a display name, host name or IP address, port (default `22`) and user. Use a key loaded in the local **SSH agent**, or browse to a **Private key** file. Enter only its local path (absolute or starting with `~/`), never key contents or a password. For a passphrase-protected key, unlock it in the agent first and choose **SSH agent**. Set the default working directory to an absolute remote path, or leave it blank for the remote home directory.
- **Local OpenSSH**: concrete aliases such as `Host dev` from `~/.ssh/config` are read-only here. You can test and use them directly. Change or remove them in the original configuration, then refresh the list. Use an alias if you need OpenSSH settings such as a jump host.

**Save** stores a connection locally without contacting the host. **Test connection** also works on an unsaved draft. Testing, browsing directories or using a host can install Node.js, the execution service and, where supported, ripgrep in the remote user's cache, to which the remote user needs write access.

For an unknown host key, use **Test connection**. Check the host, port, key type and single SHA256 fingerprint with the administrator over a separate trusted channel. If they match, check **I’ve verified that the fingerprint matches** and choose **Trust and continue**. Otherwise cancel. A changed or revoked key blocks the connection. Have the administrator verify the change and review the relevant trust record; the dialog cannot replace a key.

A successful test reaches the execution service and lists the directory. It reports the remote platform, resolved directory, write permission, command sandbox and file search availability. The permission check is read-only: it does not create a test file in the working directory. A pass does not guarantee that writes, searches or commands will succeed.

**Use in new session** on a listed host, and **Save and use** in the editor, check the connection, add the verified directory as a workspace, or find the one added before, and open a new Session in it. **Save and use** saves first, so you can edit the entry even if the check fails.

### Edit or remove a saved host

The manager refuses to rename, reconnect or delete a host while a Session that may use it has a turn or a background job running. An idle Session keeps nothing open: the edit closes its connection, and its next tool call opens a new one. Changing only the default directory is always possible and moves no Session. Refresh the list if another edit has changed the entry.

A change of address, port, user, authentication method or key path gives the host a new handle, so no Session silently follows a new connection. Add the folders of the changed host again. The workspaces and Sessions of the earlier host stay, as they do after **Delete**, but their tool calls fail because that host is gone.

VibeDev stores connection settings, including the private key path but not key contents, in `$DSH_HOME/state/ssh-profiles/hosts.json` on the desktop. It records approved public host keys in the adjacent `known_hosts`, even for a draft you never save. For OpenSSH aliases, the [SSH provider](../exec-host-ssh/README.md#use-this-package) defaults to `$DSH_HOME/state/exec-host-ssh/known_hosts`. Existing user and system trust records are checked, not edited.

**Delete** removes only the saved connection. It keeps your private key, trust records, Session history and remote files. To revoke access, ask the server administrator to remove the relevant authorization.

### Add a folder on a host

**Add workspace** is unchanged by this bundle: with or without a registered execution host, it opens the folder picker of this machine, and that picker and the workspace menus are the ones they are without the bundle. While at least one execution host is listed, and always in the desktop app, the header of the sidebar's **Workspaces** section shows one more button immediately after **Add workspace**: **Add a folder on another machine**, which its tooltip and its accessible name say. The button does not depend on how this machine picks folders, so it is there with the operating system's chooser as well. It lists each execution host by its display name; hosts that share a display name also show their handles, in the list and in the title of their folder dialog. In the desktop app the list always shows, with **Add SSH host** and **Manage SSH hosts** below the hosts. Elsewhere a list of exactly one host is skipped. Choosing a host starts opening its connection. A connection that does not settle promptly shows a dialog with the current stage over a progress bar and the diagnostic log, which can be copied and scrolls with its newest line in view; **Cancel** aborts it, and a failure keeps the dialog with a localized reason, the log, and **Retry**. A connection already open passes straight to the browser, and a fast failure still opens the failure dialog. The first connection installs the execution service on the destination, and Node when its `PATH` has no compatible one, so it can take a while. **Cancel** in the connection dialog returns to the list of hosts, and ends the action when the list was skipped. After the connection opens, the app shows this app's directory browser on that host, titled with the host's name and starting at the default working directory of a saved host, or at the host's home directory; **Open** adds the directory the browser shows as a workspace and opens a Session in it. **Cancel** in that browser returns to the list of hosts, with the focus on the host that was left; when the list was skipped, **Cancel** ends the action. A folder can fail to be added in two ways. When the Host cannot create the workspace's folder on this machine, or can no longer use the host or the folder, the browser closes and the list of hosts shows the reason above it, with the focus on that host; choosing the host again opens its browser on the folder that failed, where **Open** tries again. When the app refuses the workspace's folder while it adds the workspace, the app's own folder-error dialog says so and the action ends. A host whose first directory cannot be read after it connected also returns to the list of hosts with the reason, and choosing it again starts at its home directory. While the list shows a reason it says that choosing the host tries again, and a list that was skipped shows then, with its one host. While the app is adding another workspace, the browser stays up, frozen, and the folder is added afterwards. Closing the list adds nothing, and the focus returns to the button. The button is disabled while the app adds a workspace by another route. In a browser the button is absent while no execution host is listed.

The browser is the one that picks a local workspace directory, so a host's folders navigate the same way: breadcrumbs, the parent level, typing a path, a hidden-file toggle, and a child list that scrolls. A directory this execution host does not have opens nothing, and the browser reports it in its own error surface, where editing the path is the way to a directory the host does have. The browser's **New folder** action is absent here, because an execution host has no way to create one.

A workspace of a folder on an execution host is titled with the folder's name, like a workspace of a local folder, and can be renamed like any workspace; the root directory of a host, which has no name, is titled with the host's display name. Every Session created in it may use that host alone and runs its tool calls in that folder; its forks and subagents keep both. Adding the same folder of the same host again opens the workspace that already exists, under the title it has.

Tool calls then execute on the workspace's execution host. Files, shell commands, and searches run there through the host's own filesystem and permissions; the Session log, the Web UI, and the model stay on the Host.

A new Session of such a workspace names its host in the workspace control above the composer, the control that shows the workspace's title and opens the workspace menu: the host's icon and display name stand before the folder icon and the title, as in **dev │ app**. It is still one control, whose click opens the workspace menu. A host name wider than 12em is cut to that width. In a row short of room the host's name shortens to an ellipsis first, down to its first letter, and then goes, which leaves the host's icon; the workspace title shortens after that, and the mode control beside it last. A pointer that rests on the control, or keyboard focus on it, shows a tooltip with the host's whole name and the folder's path on the host, and the control's accessible name starts with **Runs on** and the host's whole name. Once the Session has a message, the **Environment** section of the Session panel names the host and the folder. A Session that runs on this machine leaves the control as it is.

On this machine such a workspace is an empty directory, `<id>/<title>` inside the `workspaces` directory of this package's row, and a file `<id>.json` in the same `workspaces` directory names the host and the folder. The app treats the empty directory as the workspace's folder: it is the path the workspace shows, and it stays empty because no tool call runs in it. Deleting `<id>.json` leaves the workspace unable to start Sessions until the folder is added again.

The **Environment** section of the Session panel names where the open Session's tool calls run now: the execution host and its directory, or **This machine**, in a row under the main folder. Hovering, focusing, or tapping the row explains it. It follows the Session's log, so a change shows there as it commits, and a host the Host no longer lists keeps its handle. The row shows nothing while no execution host is listed and nothing is selected.

The hosts saved in the desktop app are listed there alone. Another device signed in to this Host, such as a browser, can still open a workspace the desktop app added and start Sessions in it. Its workspace control and Session panel then show **Remote host (restricted)** instead of the host's name and folder. This display rule does not change access to Session history.

A Session that chose a host above the composer in an earlier release continues on that host, in the folder it chose, and may use no other machine. Its local project folder stays as it is.

A Session of such a workspace may use one machine, so its model has no `change_host` tool and a person chooses the execution host by choosing the workspace. A Host plugin that also lets the model switch hosts records several machines with `ctx.execHostPolicy.setAllowedHosts()`; `change_host` then commits the same recorded selection.

### Configure the bundle

For a custom [profile](../../boot/app-boot/README.md#profiles), include `@deepseek-ai/dsh-client-ui-exec-host` in `dsh.profile.bundles` of its `package.json`. The bundle inserts four plugin rows. Only the last carries configuration:

| Row id | Package | Role |
|---|---|---|
| `exec-host` | [`@deepseek-ai/dsh-exec-host`](../exec-host/README.md) | Execution-host registry and remote execution |
| `exec-host-ssh-config` | [`@deepseek-ai/dsh-exec-host-ssh-config`](../exec-host-ssh-config/README.md) | One execution host for each concrete `Host` alias in `~/.ssh/config`, named after the alias |
| `exec-host-policy` | [`@deepseek-ai/dsh-exec-host-policy`](../exec-host-policy/README.md) | The Session's recorded selection, and routing of the tool calls that support execution hosts, in the default switch style |
| `client-ui-exec-host` | This package | The **SSH hosts** settings of the desktop app, the **Add a folder on another machine** button of the sidebar header, the workspaces of folders on execution hosts, the host's mark in the workspace control above the composer, and the Session panel row. Its `workspaces` field names the directory that holds those workspaces on this machine, `data/client-ui-exec-host/workspaces` of the Harness home. |

A profile patch on the `exec-host-ssh-config` row restricts [alias discovery](../exec-host-ssh-config/README.md#use-this-package), pins host keys in `ssh.hostKeys`, or names a Node executable outside the remote `PATH`. These settings do not apply to hosts saved in the desktop app:

```yaml
- id: exec-host-ssh-config
  config:
    hosts: [dev]
    ssh:
      node: /opt/node/bin/node
```

<a id="understand-the-implementation"></a>
## Understand the implementation

The Host half registers two Typert Remote services. [`sshManager`](src/ssh-manager.ts) accepts only the authenticated local desktop Peer, not other callers with an owner role. Its [types](src/types.ts) distinguish a connection draft from a registered host and a check result.

| Method | Behavior |
|---|---|
| `sshManager.list(signal)` | Returns `SshHostRow` entries with a handle, display name, source and revision. A `managed` row includes its `SshHostDraft`; an `openssh` row has a null draft and an empty revision. |
| `sshManager.save(draft, handle, revision, signal)` | Creates a profile with `null` and `''` as the handle and revision, or replaces the displayed revision of a managed profile. Returns the committed row. |
| `sshManager.removeHost(handle, revision, signal)` | Removes only the matching managed revision and releases its registration. |
| `sshManager.test(target, fingerprint, signal)` | Checks a `SshHostCheckTarget`: a `saved` handle, including an alias, or a `draft` in an isolated registry. Pass `null` first. After `trust`, retry once for the same target with the exact fingerprint the user verified, before the prompt expires. |

`SshHostDraft` carries `name`, `hostname`, `port`, `user`, `auth` (`agent` or `key`), `identityFile` (empty for `agent`) and `directory`. `SshHostCheck` is `verified` with `directory`, `platform`, `writable`, `sandbox` and `search`, `trust` with `hostname`, `port` and one entry in `keys` (`type` and `fingerprint`), or `failed` with an `issue` of type `SshHostIssue`. Rejected management requests use `sshManager/failed` with an issue, not raw SSH diagnostics. `save` and `removeHost` answer the issue `conflict` for an edit that would close a connection in use: they ask the `workspace/session-activity` providers about every live Session whose allowed hosts hold the handle, and count a turn or a job, not a schedule.

[`execHostOption`](src/index.ts) serves the add-folder flow with four methods. A managed host, whose handle starts with `vd-ssh-`, is listed only to the desktop Peer that owns the settings; for every other caller its handle names no listed host:

| Method | Behavior |
|---|---|
| `watchHosts(signal)` | A stream of the listed execution hosts, which are the ones `ctx.execHosts` registers without one that carries the local host's name: the list now, then the list after each `exec-hosts/change` and after the exec-host-policy service or the execution-host registry loads or unloads. A managed host that configures a starting directory carries it as `directory`, and an edit of the profiles sends a new list. A Host without the exec-host-policy service lists none. The stream ends with its signal and when the plugin unloads. |
| `connect(handle, signal)` | A stream method that opens or reuses the execution host's connection without reading a directory, so the connection can finish before the browser opens. It yields each stage the open enters and each line of its diagnostic log, starting with the stage an open already in flight is in, and ends once the connection is open, at once when it already is. An unavailable host or setup failure ends the stream with `execHostOption/unavailable`, and a handle that names no listed host with `execHostOption/unknown-host`. |
| `listDirectories(handle, path, signal)` | Lists one directory of a listed execution host through `ExecHostFiles` over `ctx.execHosts` (or that host's home directory when `path` is omitted): the canonical path, the host's home anchor, its breadcrumb ancestry from the host's own root, and the direct subdirectories in name order. A failed directory read reports the directory above the requested path, read in the syntax that path shows; a failure before a path is resolved reports `execHostOption/unavailable`. |
| `createWorkspace(handle, cwd, signal)` | Checks the handle as `listDirectories` does, so one handle fails the same way in both, and checks the directory on the execution host with one resolve and one stat, which gives its canonical path and refuses a missing path or a file. It does not list the directory, so a directory whose entries cannot be read, or are too many to report, can still be added. It then creates the workspace's local directory and its `<id>.json`, or finds the ones an earlier call created for the same host and canonical directory, and returns the canonical local path. Calls for one host and directory run one at a time under a file lock. It registers no workspace: the browser half hands the path to the sidebar header, whose workspace registry answers with the existing workspace for a path it already holds. |

The directory the required `workspaces` field names is the store; the generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-client-ui-exec-host) lists the field. The local directory of a workspace is `<id>/<title>` inside the store. `<id>` is the first 16 hexadecimal digits of the SHA-256 of the host handle and the canonical directory, so one host and directory always give one workspace. `<title>` is the directory's name, or the host's display name for the host's root, without the characters a file name cannot hold; the workspace registry titles a workspace after this name. The file `<id>.json` in the store holds `{ host, cwd, directory }` and is the only record of what the local directory stands for. It lies outside `<id>`, so no title can take its name. `directory` keeps the title of the first call.

The Host half listens to `agent/created`. For every Session lifecycle that does not load a stored log, whatever its start source, a Session that has no `parentSession`, is not seeded from another Session, and whose header `cwd` is such a local directory gets the workspace's host: the Host half calls `ctx.execHostPolicy.setAllowedHosts()` with the workspace's host and directory as the only entry, then awaits `setCurrentHost()` with the Session's Agent, the same entry, and the cancellation signal of the Agent's creation. Neither call contacts the host. A fork and a child Session are left alone, because their logs already hold their hosts, and so is a resumed Session whose log selects an execution host, while the Host runs the exec-host-policy service. Before that, a resumed Session or a fork whose log selects an execution host but holds no record of allowed hosts, as releases based on dsh 0.3.0-rc.5 or earlier wrote it, is allowed that one host in its selected directory; a recorded list is never changed, and no host is contacted. A resumed Session whose log selects none is placed, or refused, like one that starts; a start that this listener refused leaves such a log. A Session whose `cwd` is inside the store without being the local directory of a readable `<id>.json` fails to start with `ExecHostWorkspaceError` and the code `EXEC_HOST_WORKSPACE_UNKNOWN`, and one whose Host runs no exec-host-policy service with `EXEC_HOST_WORKSPACE_POLICY_UNAVAILABLE`; neither runs on this machine in the empty directory. The store itself is no workspace, so a Session created in it runs on this machine.

This package writes neither the allowed hosts nor `workspace-root/change` itself: the exec-host-policy service records the list and selects the host through the working-directory service, so the model's `change_host` and a workspace commit the same selection, and the Session's `workingDirectory.host(session)` projection answers both.

Failures use the Remote error codes `execHostOption/unknown-host` for a handle that names no listed execution host, `execHostOption/not-a-directory` for a missing directory, `execHostOption/unavailable` for an unavailable execution host or required Host service, and `execHostOption/workspace-failed` when the local directory cannot be created. A recognized setup failure on `unavailable`, such as a missing remote Node or a rejected login, also carries its reason. For a managed host the error carries no original message, because it can name local key and configuration files; the connection log, which only the desktop receives for such a host, still shows it. The connection dialog, the list of hosts and the directory browser turn each failure into localized recovery instructions. The connection dialog also shows the log of the open; the message of the Remote error itself is not rendered in this UI.

The browser half follows `watchHosts` through one stream that reconnects after a lost connection. In the local desktop window it also registers the section `ssh-hosts` in `settings.section`, and the add-folder flow receives the way to that section. While the list holds a host, and always in that window, it registers one entry under the id `exec-host.add` in [`sidebar.workspaces.header.action`](../../client/ui-workspace/README.md#header-actions), the action list of the sidebar header; with no host listed a browser registers none, so its header is what it is without this bundle. It never occupies a directory-flow hole, so the page's own picker serves **Add workspace** either way. The entry renders the plain icon button that list asks for, in the shared `Tooltip`, disabled while the header reports `busy`, and the header gives the button its form. Its icon is a folder with a cloud at its lower right, which this package draws because the shared icon set holds no glyph for a folder on another machine; the header's own **Add workspace** button shows a folder with a plus. A press starts the flow, whose dialogs are body-portaled: the list of hosts, skipped outside the desktop window when the flow starts with exactly one host listed, then the chosen host's connection, then the reusable `directory.browser.dialog` Factory of [`ui-directory-picker-browse`](../../client/ui-directory-picker-browse/README.md), rendered through the slot renderer with this package's listing call and a title that names the host, so the dialog's other labels come from that package's locale namespace. The flow reads the header's callback when it calls it and keeps its listing call for as long as the chosen host stays, so the dialog keeps its folder while the header behind it renders again. The flow keeps one connection attempt at a time as its own state: the stage the `connect` stream reported last and at most 200 log lines. The connection dialog renders that attempt after a short delay so a connection that is already open does not flash a modal, and the list of hosts stays up meanwhile; a failure reports its localized reason, and cancel, another choice in the list, or unmounting aborts the Remote call. On a page that does not define the folder dialog's Factory the flow shows a notice instead. The confirmed directory goes to `createWorkspace`, and the returned local path to the header's `addWorkspace`, which adds the workspace like one of a picked local directory; the dialog stays busy until the header answers, and the flow then ends. The header shows a directory the Host refuses in its own folder-error dialog, so the flow does not report it. A header that reports `busy` when the directory is ready would refuse the request, so the flow waits with its dialog and calls `addWorkspace` once the header is free. A failed home read and a failed `createWorkspace` are the flow's to report: it returns to the list of hosts with the localized reason, whose description then says that choosing the host tries again, and shows the list for that when the flow had skipped it. `execHostOption/workspace-failed` has a message of its own, which names this machine instead of advising to check the host. After a failed `createWorkspace` the flow keeps the folder and answers that host's next dialog with it when the dialog asks for its starting level, until a person leaves that dialog, chooses another host, or the folder cannot be read. Each dialog returns the focus to the element that had it, which at the flow's end is the header's button.

The browser half also contributes the host's mark to [`conversation.hero.workspace.mark`](../../client/ui-conversation/README.md#shell-and-standard-props), the list inside the New Session workspace control, with the id `exec-host.host`, and one row to `conversation.session.panel.environment.row` with the id `exec-host.execution` at order 10, between the main folder row and the checkout rows. Both read the Session's `workingDirectoryHost` projection. The mark takes the host's display name from the list `watchHosts` keeps, so it asks the Host nothing for a Session and follows a host that registers or is renamed. Until the Host has sent the first list the mark is the icon alone; a host the list does not hold is named by its handle, and so is every host once the stream has failed, except a managed host on a page that does not own it, which the mark and the row show as restricted without its handle or folder. The visible name is hidden from assistive technology, and a line of text that is not drawn states the host in the control's accessible name. The mark's tooltip is the shared `Tooltip` attached to the control: the mark's root gives the Tooltip its closest `button` to measure and passes that button's pointer, press, and focus events to it, because the mark is content of the button and neither a pointer over the title nor keyboard focus reaches the mark itself. The bubble opens above the control and under `document.body`, and a pointer that enters the control while its menu is open raises none. The mark's root is a flex item of the control with a large shrink factor and a minimum of its icon and separator, so the name gives way before the workspace title. The row takes the host's name from the same list, shows nothing until the Host has sent it, and names a host by its handle like the mark. The copy of the dialogs, the mark, and the row lives in a typed dictionary, and the plugin card's in `locale/*.json`.

<a id="further-exploration"></a>
## Further Exploration

- [Tool execution hosts](../exec-host-policy/README.md) own the recorded selection, the `change_host` tool, and the execution-host registry the tools run on.
- [SSH configuration discovery](../exec-host-ssh-config/README.md) decides which aliases become execution hosts and how they connect.
- [Execution hosts](../exec-host/README.md) provide the daemons behind the execution hosts they register, and their providers decide which machines are registered.
- [Workspace UI](../../client/ui-workspace/README.md#header-actions) declares the sidebar header's action list this bundle registers its button in, and adds the workspace of the directory the button hands over.

<a id="model-experience"></a>
## Model Experience

Indirectly, through the [`exec-host-policy` plugin](../exec-host-policy/README.md#model-experience), which runs supported tool calls on the workspace's execution host and, because a Session of the workspace may use that one machine, makes that host the model's only machine: the model's working directory is the workspace's folder on the host, its context names no host, and the skills whose resources are on this machine give way to the host's own.

#### KV Cache effect

This package itself sends no model request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Features that read the local folder show an empty one** — the file tree, terminals, the changes panel, opening the folder in another application, the `/` skill menu, and `@` file references read the workspace's directory on this machine, which is the empty stand-in for a folder on an execution host. Tool calls are not affected.
- **A workspace on a host looks like a local one in the lists** — in the sidebar, in the workspace's hover card, and in the workspace menu it has the same icon and the folder's name as its title. The hover card, the copy action, and the path that tells two workspaces of equally named folders apart in the menu show the directory inside `workspaces`, not the host and the folder. The host is named in the workspace control above a new Session's composer and in the Session panel row; renaming the workspace is the way to tell it apart in the lists.
- **A Session's host is fixed when it is created** — the host and folder are recorded as the Session starts, and this bundle offers no control that changes them afterwards. Start a Session in another workspace to work elsewhere.
- **A workspace whose host is gone still starts Sessions** — when the execution host is no longer registered, a new Session of its workspace starts and each of its tool calls fails; nothing reports the missing host earlier.
- **The local directories are never removed** — removing a workspace in the app leaves its directory and `<id>.json` inside `workspaces`; adding the folder again reuses them.
- **The host list needs its stream** — when the stream of execution hosts fails or ends, for example because the Peer may not call it, the browser half lists no host until the page reloads: the **Add a folder on another machine** button is absent, and the workspace control and the Session panel row name a Session's host by its handle.
- **The collapsed sidebar has no button** — the sidebar header shows **Add a folder on another machine** only while the sidebar is wide; the collapsed sidebar keeps **Add workspace** alone.
- **The sidebar header has room for one such button** — each further action a plugin registers in the header takes its room from the **Workspaces** label, which shortens to an ellipsis; the [Workspace UI limitations](../../client/ui-workspace/README.md#known-limitations-and-deferred-work) state the room.
- **A folder that cannot be added is not retried in place** — when the Host cannot create the workspace's folder, the folder dialog closes and the list of hosts shows the reason; choosing the host again opens its dialog on that folder, where **Open** tries again. When the app refuses the folder while it adds the workspace, its folder-error dialog reports that, the action ends, and nothing offers to try again.
- **A touch screen shows no tooltip on a new Session** — a tap on the workspace control opens the workspace menu, so the tooltip with the host's whole name and the folder's path needs a pointer that can rest or a keyboard. On a touch screen a host name that the row shortens or reduces to the icon is whole in the control's accessible name and, once the Session holds a message, in the Session panel row, which also shows the path.
- **A long list of hosts has no filter** — the list of hosts scrolls, and Tab moves through it; it offers neither a search field nor arrow-key navigation.
- **One execution host per Session** — a Session of such a workspace may use that workspace's host alone. Running each tool call on its own host is the `parameter` style of the exec-host-policy plugin, which this bundle does not present.
- **No folder creation on an execution host** — the browser's **New folder** action needs an execution host that can create a directory, which this release does not provide, so the action is absent.
- **The add-folder flow confirms no host key** — connecting to a host with an unknown key fails with a notice that leads to **Settings → SSH hosts**, where **Test connection** asks a person to verify the fingerprint, also for an alias. In a browser, the key of an alias must already be trusted or pinned in `ssh.hostKeys`.
- **Desktop-only management** — browsers and remote views cannot manage or list the hosts saved in the desktop app. They can still list other registered hosts, including OpenSSH aliases.
- **Other devices can use a workspace the desktop app added** — once a folder on a saved host is a workspace, every device signed in as an owner can start Sessions in it, although the host itself stays hidden from that device.
- **A changed connection is another host** — the workspaces and Sessions of the earlier handle are not moved, and nothing in the app moves them.
- **A new Session left empty keeps its host** — a Session that had a host but no message when the app was updated keeps that host, and **New Session** in its local workspace opens it again until it has a message. Its workspace control names the host.
- **An older Session shows its local project** — for a Session that chose its host in an earlier release, the tooltip of the Session panel row says that the window shows an empty folder, while its file tree still shows the local project.
- **Unavailable keys** — a missing or linked private key leaves the saved entry editable but removes its host. Choose a regular local key file or use the SSH agent.
- **Platform limits** — `glob` and `grep` need remote ripgrep. Native Windows destinations do not support remote Bash, ripgrep or confined commands. A listed alias is not evidence that the remote service can start.
- **Shell commands need a sandbox runner on the host** — under **Workspace Write** or **Read Only**, a `bash` command on an execution host without a usable sandbox runner, such as `bwrap` on Linux, fails instead of running unconfined; **Full access** runs it. File tools run under the host's own file guard. The [exec-host-policy limitations](../exec-host-policy/README.md#known-limitations-and-deferred-work) state the rule.
- **Every concrete alias is listed** — discovery registers each concrete `Host` alias of `~/.ssh/config`, including hosts that cannot run the daemon; such a host fails when the action connects to it. The `hosts` allowlist of the `exec-host-ssh-config` row narrows the list.
- **Only stages reach the progress bar** — a stage's work has no byte-level progress, so the bar advances when the connection enters the next stage. A long download keeps the bar where it is while the log reports what the stage does.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
