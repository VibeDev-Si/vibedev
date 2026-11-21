# Agent Note: 桌面壳中的原生 VibeDev 消息

Status: implemented

[English](2026-11-21-vibedev-desktop-messages.md) | 中文

## Problem

`@vibedev-si/dsh-vibedev-messages` 插件在右栏嵌入 VibeDev Element 聊天。在浏览器标签页或侧栏浏览器 guest 中，聊天无法共享屏幕，登录态只在本次运行有效，而且应用已经登录 VibeDev 时仍要求用户在网页上再次登录。内测版为它提供了桌面原生桥接，但把测试部署写死在代码中并在所有构建中启用；它通过一个尚无已发布账号插件提供的插件服务拦截授权页；服务返回异常值会终止 Host；读不到账号被当作已退出并据此挂断通话；旧式 `getUserMedia()` 调用无需选择器即可获准屏幕采集。

## Decision

只有指定了部署的构建才提供消息。`DSH_DESKTOP_MESSAGES` 选择仓库内受检的 `config/messages/<name>.json`；打包时写入清单，开发启动器把同一文件交给 Electron。壳在启动时校验每个字段，所有源、路径、身份提供方和 Matrix 用户映射都由它导出。没有部署时不存在消息 IPC、桥接和分区，默认值为 `off`。

插件按主进程签发的租约创建 `<webview>`，与 Sidebar 浏览器相同；guest 的导航、请求和权限由主进程决定。每个 VibeDev 用户在每个 homeserver 上有一个持久分区。带令牌的请求只有在 homeserver 确认令牌属于该用户的 Matrix ID 后才发出，因此以他人身份登录的聊天无法在该分区内操作；被拒绝的令牌照常发往 homeserver，使 Element 能重新登录。Service Worker 请求没有文档，只能进行 Element 的 Service Worker 所做的媒体读取。

账号身份有三种状态。只有确认的退出或切换会释放 guest，读不到账号时保留它们。读取在发出时编号并标记所属的 Host 启动，迟到的回答无法覆盖更新的回答。

一次授权在拦截任何页面之前，先询问 Host 账号插件是否提供 `vibedevChatConsent`。没有该服务时加载网关自己的授权页。有该服务时，用户在列出账号和站点的原生对话框中确认。原生授权失败后可以在网页上继续。Host 和壳都检查服务的回答，格式错误的回答只让这一次授权失败。

Electron 44 对 `getDisplayMedia()` 与旧式 desktop、tab 来源的上报完全相同，只有 `getDisplayMedia()` 会进入 display-media 处理器，并且是在授权过程中同步进入，这一点已在 Electron 44.7.0 中实际运行确认。因此壳先授予这类请求，在授权返回时检查处理器是否已运行；未运行时在媒体流送达之前结束该 guest 的渲染进程。处理器要求用户手势和原生选择，且不共享系统声音。

## Alternatives considered

**在所有构建中启用消息。** 目前的部署是测试站，正式构建不能依赖它或携带它的 IPC；使用带校验文件的构建开关，让选择可评审，并保持默认为空。

**无条件拦截授权页。** 内置的账号插件 0.10.0 没有授权服务，因此每次登录都会失败并回到登录页。先探测 Host，可以在服务发布之前让网页授权正常工作，且不需要协调发布顺序。

**拒绝不带设备类型的屏幕采集。** 两种采集路径在权限处理器看来完全相同，全部拒绝也会去掉 `getDisplayMedia()`，从而去掉通话中的共享屏幕。修补页面的 `getUserMedia()` 可以被页面自己撤销；结束渲染进程由主进程强制执行。

**用主进程持有的 `WebContentsView` 代替插件的 `<webview>`。** 它能像 Platform 视图那样让其他客户端插件接触不到 Matrix 会话，但会改变跨仓库桥接约定（插件持有该元素）和侧栏的布局归属，而插件和账号插件正按这一约定并行开发。它作为已记录的限制保留。

**共用一个分区，或每次启动一个分区。** 共用分区会让一个 VibeDev 账号读到另一个账号的聊天；每次启动一个分区会在每次启动时丢失 Matrix 登录和端到端密钥。

## Consequences

构建和开发启动都要指定部署，部署的变更就是一次受评审的文件修改。Element 发往 homeserver 的请求要等每个访问令牌一次 `whoami`。旧式采集尝试会让聊天视图崩溃，插件将其显示为已关闭的 guest。账号插件发布 `vibedevChatConsent` 之前，登录使用网页授权。分区一直保留，直到用户在消息中清除，或删除应用数据。渲染进程持有的 `<webview>` 使其他客户端插件仍能接触 Matrix 会话；macOS 视频通话需要摄像头 entitlement，打包构建目前尚未携带。
