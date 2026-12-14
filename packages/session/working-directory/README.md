---
description: "Change a Session’s local working directory or restore its original project without losing a selected execution host during recovery."
kind: "package-reference"
---

# @deepseek-ai/dsh-working-directory

English | [中文](README.zh.md)

## Summary

Change one Session’s local working directory while existing processes retain theirs. The directory and execution host survive replay. If the local directory disappears, automatic recovery restores the original project when available and keeps the selected host.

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

Mount alongside `fs` and `sessionProjections`. `defaultDirectory` selects an absolute fallback for Sessions without an original directory; omission uses the launch directory. See the [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-working-directory). Mount [`dsh-working-directory-context`](../../context/working-directory-context/README.md) beside it to report the working directory or unavailable remote routing in model requests.

```yaml
- name: '@deepseek-ai/dsh-working-directory'
```

-----

Client programs that read the `workingDirectory` and `workingDirectoryHost` projections import their type declarations from `@deepseek-ai/dsh-working-directory/types`, which loads no runtime code. `workingDirectoryHost` is the execution host the last `workspace-root/change` selected, as `{ id, cwd }`, or null while tool calls run on the local host; an open Session's client view carries it, and a Session list summary does not.

`get(session)` reads the recorded directory; `host(session)` reads the execution host that the last `workspace-root/change` selected, or undefined while calls run on the local host. Consumers that must read the same files as the Agent's tool calls, such as project instruction and skill discovery, resolve their checkout from `host`.

Directory validation and publication delegate through `working-directory/access`, so the owner of a directory being removed can hold `ensure` and `set` into that directory until its operation settles. A listener waits only for an operation on the requested or current path, honours the request's `signal` while waiting, and otherwise calls `next()` at once; a rejection fails that access and leaves the recorded directory unchanged, with no fallback. Existing subprocesses keep their own directories.

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The Session header identifies the original project. Two projections read the latest `workspace-root/change`: `workingDirectory` reads its local `cwd`, and `workingDirectoryHost` reads its optional `host`. Session observations expose both without activating an Agent. Both projections ignore legacy `working-directory/change` events, so a directory the model once chose never becomes the workspace.

`set` records a move to a different directory without `host`, selecting the local machine. When `ensure` restores a missing local directory, it copies the host and remote directory selected at commit time. A selection made during filesystem inspection therefore survives recovery. Neither operation changes existing processes or sandbox grants.

Changes serialize per Session and check filesystem validity, cancellation and Agent lifetime before commit. If a notice cannot be queued after commit, the service warns and returns the committed directory. The [service implementation](src/index.ts) defines the API. Failures are `WorkingDirectoryError` instances: `WORKING_DIRECTORY_INVALID` for an empty or malformed path, `WORKING_DIRECTORY_NOT_FOUND` when a requested change names no existing directory, and `WORKING_DIRECTORY_UNAVAILABLE` when neither the current directory nor the original project exists or the service has been disposed.

No runtime invariant companion is published because the service reads its only directory state from the Session projection and checks filesystem validity at use.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Working directories](../../../docs/subsystems/working-directory.md) — shared runtime behavior.
- [Session group](../README.md) — durable Session services.
- [Testing](../../../docs/testing.md) — composition and replay verification.

-----

<a id="model-experience"></a>
## Model Experience

### Directory change notices

#### What the model sees

An explicit move queues `The working directory changed from <previous> to <directory>.` in the Agent inbox. Recovery on the local host queues `The working directory <previous> is unavailable. The working directory is now <directory>.` Paths are JSON-quoted. Recovery while a remote host is selected queues no notice: only the local directory changed. Cancellation or disposal may discard unadmitted notices without reverting the directory. [`dsh-working-directory-context`](../../context/working-directory-context/README.md#model-experience) reports the current selection in runtime context.

#### Token effect

Each admitted notice adds one short message. An unchanged directory or local recovery under a remote selection adds nothing.

#### KV Cache effect

Append-only: a notice follows retained history and leaves the stable system-prompt prefix unchanged.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Stored directory changes** — a Session stored by an earlier release resumes in its original project, even when it had entered a worktree or its model had changed directory. `enter_worktree` or another Host move returns it to the worktree.
- **Missing original project** — when the current directory and the original project are both unavailable, `ensure` rejects. The service does not choose or recreate a repository. Restore the original directory, or use SDK `setWorkingDirectory` (`set_working_directory` in Python) or `ctx.workingDirectory.set` to select an existing absolute directory before retrying. Existing shells retain their process-local directories.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
