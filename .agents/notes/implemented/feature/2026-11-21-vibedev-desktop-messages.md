# Agent Note: Native VibeDev Messages in the desktop shell

Status: implemented

English | [中文](2026-11-21-vibedev-desktop-messages.zh.md)

## Problem

The `@vibedev-si/dsh-vibedev-messages` plugin embeds the VibeDev Element chat in the right sidebar. In a browser tab or a sidebar browser guest, the chat cannot share a screen, keeps its sign-in only for one run, and asks the person to sign in to VibeDev again on a web page although the app is already signed in. An internal beta gave the desktop shell a native bridge for it, but fixed the test deployment in code for every build, intercepted the authorization page through a plugin service no released account plugin provides, let a malformed service answer terminate the Host, treated an unreadable account as a signed-out one and closed calls on it, and granted screen capture to legacy `getUserMedia()` calls without a picker.

## Decision

The shell offers Messages only in a build that names a deployment. `DSH_DESKTOP_MESSAGES` selects a checked-in `config/messages/<name>.json`; packaging writes it into the manifest and the development launcher hands the same file to Electron. The shell validates every field at startup and derives all origins, paths, the identity provider and the Matrix user mapping from it. Without a deployment no Messages IPC, bridge or partition exists, and `off` is the default.

The plugin creates the `<webview>` from a main-issued lease, as the Sidebar browser does, and the main process decides the guest's navigation, requests and permissions. Each VibeDev user has one persistent partition per homeserver. A token-carrying request leaves the partition only after the homeserver confirms it belongs to that user's Matrix id, so a chat signed in as someone else cannot act in that partition; a rejected token reaches the homeserver so Element can sign in again. Service-worker requests carry no document and are limited to the media reads Element's service worker performs.

Account identity has three states. Only a confirmed sign-out or switch releases guests; an unreadable account keeps them. Reads are numbered when issued and tagged with the Host start, so a late answer cannot undo a newer one.

The one-time authorization asks the Host whether the account plugin offers `vibedevChatConsent` before it intercepts anything. Without it the gateway's own authorization page loads. With it the person confirms in a native dialog that names the accounts and the site. A failed native attempt can continue on the web page. Both the Host and the shell check the service's answer, and a malformed one fails that attempt only.

Electron 44 reports `getDisplayMedia()` and the legacy desktop and tab sources identically and only `getDisplayMedia()` reaches the display-media handler, synchronously inside the grant, as an Electron 44.7.0 run confirmed. The shell therefore grants such a request and checks, when the grant returns, that the handler ran; otherwise it ends the guest's renderer before the stream is delivered. The handler requires a gesture and a native choice and shares no system audio. The choice takes two steps, screens and then windows a page at a time, because the ordinary shell dialog keeps its buttons in a sticky footer, which covers the prompt once the buttons outgrow the dialog.

The chat guest guards itself against its `<webview>` element, which every client plugin in the application document can reach. Electron 44.7.0's guest-view IPC looks each element method up on the guest object at call time, and native events reach JavaScript through that object's `emit`, so own properties defined when Electron creates the guest decide what the element can call and learn. The guest refuses the methods that script, capture, print, save, download, search, inject input or open DevTools; edit commands do nothing; `loadURL` loads only Element; and `getURL()`, events and titles lose the values of `loginToken` and `access_token`. The shell's own calls, including the Windows Edit menu's key events, use the original methods it kept.

## Alternatives considered

**Enabling Messages in every build.** The deployment is a test site today, and a production build must not depend on it or carry its IPC; a build flag with a validated file keeps the choice reviewable and the default empty.

**Intercepting the authorization page unconditionally.** The bundled account plugin 0.10.0 has no consent service, so every sign-in failed back to the login page. Probing the Host first lets the web page work until the service ships, and needs no release coordination.

**Denying screen capture without device types.** Both capture paths look the same to the permission handler, so denying them would also remove `getDisplayMedia()` and with it screen sharing in calls. Patching the page's `getUserMedia()` is undone by the page itself; ending the renderer is enforced in the main process.

**A main-process `WebContentsView` instead of the plugin's `<webview>`.** It would keep the Matrix session out of reach of other client plugins, as the Platform view does, but it changes the cross-repository bridge, in which the plugin owns the element, and the sidebar's layout ownership while the plugin and account plugin are developed in parallel against that bridge, and a native view would cover the application's own popups. Guarding the guest closes scripting, capture and token reading through the element without either change.

**Blocking only the listed methods.** Synapse passes a single sign-on login token in Element's address, and the element reports that address in navigation events and `getURL()` before Element removes it; a plugin can exchange the token for an access token first. Redacting what the guest reports closes this, which no method block does.

**Refusing the edit commands outright.** Electron's edit roles call them on the focused guest on Linux, where a refusal would throw from a menu click; doing nothing keeps the menu harmless there, and the Windows Edit menu sends key events through the kept original instead.

**One entitlements file with the camera for every macOS build.** The camera serves only Messages video calls, so builds without Messages keep the existing file; a test keeps the Messages file equal to it plus the camera.

**One shared partition, or a partition per launch.** A shared partition would let one VibeDev account read another's chat; a per-launch partition would lose the Matrix sign-in and the end-to-end keys at every start.

## Consequences

Builds and development launches name their deployment, and a deployment change is a reviewed file. Element's homeserver requests wait for one `whoami` per access token. A legacy capture attempt crashes the chat view, which the plugin shows as a closed guest. Until the account plugin ships `vibedevChatConsent`, sign-in uses the web page. Partitions persist until the person clears them in Messages or removes the application data. Other client plugins can still reserve a lease and show the chat, and they see its addresses without tokens, its title and its load events. On Linux the application menu's Edit commands do nothing in the chat. A macOS build with Messages carries the camera entitlement, which signing covers with the existing certificate; macOS behavior is not verified yet.
