# VibeDev 桌面端：CI 打包与发布

本文件说明「打 tag → 自动打包 → 草稿 Release → 你点发布」这套流程，以及需要配置的东西。

对应的 workflow：`.github/workflows/vibedev-release.yml`

一次打 tag 会跑四个打包 job（互不影响，任一失败不阻塞其他几个；macOS 的两个 job 还要等 `macos-helper` 构建 Computer Use helper）：

| job | 机器 | 产物 |
|---|---|---|
| `windows` | `windows-latest` | 未签名的 x64 安装包 + 更新清单 |
| `macos` | `macos-14`（Apple 芯片） | 签名 + 公证的 arm64 DMG/ZIP |
| `macos-x64` | `macos-15-intel`（原生 Intel） | 签名 + 公证的 x64 DMG/ZIP |
| `linux` | `ubuntu-24.04` | 未签名的 x64 AppImage + 更新清单 + 完成记录（见 [Linux x64（AppImage）](#linux-x64)） |

> ⚠️ **更新清单在 Release 里的名字带目标名**：两个 mac 架构的清单同名（`nightly-mac.yml` 或 `stable-mac.yml`），
> 同名上传会互相覆盖，发布脚本也就分不清拿到的是哪个架构。所以每个打包 job 都把清单上传成 `<目标名>-<清单名>`，
> 例如 `win-x64-nightly.yml`、`mac-arm64-nightly-mac.yml`、`mac-x64-nightly-mac.yml`、`linux-x64-stable-linux.yml`。
> 服务器上的目录不变（仍是 `dsh-desk/feeds/<target>/`）。`publish-release.ts` 优先找带目标名的，
> 找不到才退回原名——20261013.4 之前发布的 Release 里只有原名，仍然可用。
>
> **Release 里每个目标一份清单，推下载服务器时发两个渠道**：electron-builder 只写安装包自己那个渠道的清单——
> 0.2.3-alpha.2 及以前是 nightly；合入上游 0.2.3-alpha.3 后打包默认渠道是 stable，清单变成 `stable.yml` / `stable-mac.yml`。
> 每个打包 job 两种都收，但必须正好一份。`publish-release.ts` 用这一份同时写出 nightly 和 stable 两个更新源，
> 见[两个更新渠道](#two-channels)。

## 一次性配置

### 1. 仓库设为公开

公开仓库的标准 runner **不花分钟数**，Windows 和 macOS 都免费。私有仓库按分钟计费（Windows ×2、macOS ×10，一次 macOS 打包约合 $48），而且本组织当前账单还是被拒状态。

注意：设成公开**之前**，上游那 23 个 workflow 已经被手动禁用了（它们会在每次推送时跑起来、大量报错）。真要恢复哪一个，去仓库的 Actions 页面单独启用。

### 2. 打开 Actions

`Settings → Actions → General → Allow all actions`（之前按需关闭过）。Workflow permissions 保持默认的 read 即可，本 workflow 自己声明了 `contents: write`。

### 3. 配置 macOS 签名与公证的 secrets

macOS 使用 Developer ID 签名和公证，App ID 固定为 `studio.vibedev.app`；后续 Mac 版本保持这个 ID。Windows 配置独立。

在 `Settings → Secrets and variables → Actions` 配置四项签名 secret，再选择一组完整的公证凭据。两组公证 secrets 不能同时存在，缺项或混用会在打包前失败。

| Secret | 内容 | 怎么拿 |
|---|---|---|
| `MACOS_CSC_P12` | 签名证书 `.p12` 的 base64 | 钥匙串访问里找到 `Developer ID Application: …`，导出为 `.p12`（自己设一个密码），然后 `base64 -i cert.p12 \| pbcopy` |
| `MACOS_CSC_PASSWORD` | 上面 `.p12` 的导出密码 | 导出时设的那个 |
| `MACOS_SIGNING_IDENTITY` | 证书名，**必须去掉 `Developer ID Application:` 前缀**，例如 `VibeDev Technology Limited (AB12CD34EF)` | Mac 上跑 `security find-identity -v -p codesigning` 看 |
| `MACOS_TEAM_ID` | 10 位团队 ID | 同上，括号里那串（10 位大写字母或数字） |

公证方式 A：Apple ID 和 App 专用密码。

| Secret | 内容 | 怎么拿 |
|---|---|---|
| `APPLE_ID` | 有公证权限的 Apple ID | 该签名团队的成员账号 |
| `APPLE_APP_SPECIFIC_PASSWORD` | App 专用密码 | 在 Apple 账号管理页面生成；不能用账号登录密码 |
| `APPLE_TEAM_ID` | 公证使用的团队 ID | 与 `MACOS_TEAM_ID` 对应的团队 |

本机的 `vibedev-notary` 钥匙串 profile 不会传到 GitHub runner；CI 需要这三项 secrets。不要把密码写入仓库或发布日志。

写入 `.env.macos` 的 secret 必须是单行值；CI 验证 dotenv 解析后与原值一致，无法保真保存时拒绝打包，避免密码中的 `#` 等字符被截断。

公证方式 B：App Store Connect 团队 API 密钥。

| Secret | 内容 | 怎么拿 |
|---|---|---|
| `APPLE_API_KEY_P8` | App Store Connect API 密钥 `.p8` 的 base64 | App Store Connect →「用户和访问」→「集成」→「团队密钥」→ 生成（权限选 Developer ID / 公证）→ 下载 `.p8`（**只能下一次**）→ `base64 -i AuthKey_XXXX.p8 \| pbcopy` |
| `APPLE_API_KEY_ID` | 密钥 ID | `.p8` 文件名里的那串 |
| `APPLE_API_ISSUER` | Issuer ID（UUID） | 团队密钥页面顶部 |

在 Mac 上配置签名和方式 A 的 secrets：

```bash
GH_REPO=VibeDev-Si/vibedev
gh secret set MACOS_CSC_P12        --repo $GH_REPO < cert.p12.base64
gh secret set MACOS_CSC_PASSWORD   --repo $GH_REPO   # 会提示输入
gh secret set MACOS_SIGNING_IDENTITY --repo $GH_REPO
gh secret set MACOS_TEAM_ID        --repo $GH_REPO
gh secret set APPLE_ID --repo $GH_REPO
gh secret set APPLE_APP_SPECIFIC_PASSWORD --repo $GH_REPO
gh secret set APPLE_TEAM_ID --repo $GH_REPO
```

选择方式 B 时，用 `APPLE_API_KEY_P8`、`APPLE_API_KEY_ID`、`APPLE_API_ISSUER` 替代上面的三项 Apple ID secrets；不要配置另一组。`MACOS_CSC_P12` 和 `APPLE_API_KEY_P8` 分别接收对应文件的 base64 文本。

`--check` 验证本地配置和工具链，不导入证书，也不验证 Apple 凭据。证书导入、签名与公证由实际打包步骤验证；首次 CI 运行的操作者负责确认这三个步骤成功。

## 日常发版

```bash
git tag -a desktop-v0.2.1-alpha.2.20261013.3 -m "这次改了什么，用户可以在这里看到"
git push origin desktop-v0.2.1-alpha.2.20261013.3
```

⚠️ tag 说明里**不要用 `#` 开头的行**：`git tag` 默认的 cleanup 会把它当注释删掉（20261013.4 那次实测丢过两个 `##` 小标题），
要分段就用 **加粗**；一定要用 `#` 标题就加 `--cleanup=verbatim`。丢了之后工作流拿到的说明里本来就没有那些行，无法补救。
写长说明用 `-F 文件` 更稳（避免命令行引号问题），但同样受这条限制。

之后：

1. 各平台各自打包（约 30–60 分钟；Linux 是否更快要看第一次实测）
2. 安装包自动传进**草稿 Release**
3. 你在 `Releases` 页面核对版本号、文件、更新内容 → 点 **Publish release**
4. 推下载服务器（见下一节）

想重跑：同一页点 Re-run，或手动触发这个 workflow 并填已有的 tag。

### 内置插件必须是 npm 最新版

`prepare` job 会拒绝发版（不建草稿 Release、不打包）：只要 tag 里内置的 VibeDev 插件（FK Claude `@vibedev-si/dsh-cc`、账号插件 `@vibedev-si/dsh-vibedev`、消息插件 `@vibedev-si/dsh-vibedev-messages`、新手指南 `@vibedev-si/dsh-vibedev-super`、远程访问插件 `@vibedev-si/dsh-vibedev-remote-access`）有一个不是 npm latest，或在 `apps/cli/package.json`、`packages/vibedev/defaults/package.json`、`packages/vibedev/web-defaults/package.json` 里版本不一致，它就会失败。比 npm latest 新也算失败（npm 上还没有）。打 tag 前先在本地跑 `pnpm --dir apps/desktop run check:bundled-plugins`，每个包一行，全是 `OK` 才行。

升版本：先把插件发到 npm，再改 pin。

- 写 npm 精确版本（如 `0.3.5`），同时改 `apps/cli/package.json` 和 `packages/vibedev/defaults/package.json`。不要用 `raw.githubusercontent.com` 或 GitHub 归档地址：私有仓库匿名安装会 404，`check:bundled-plugins` 也会拒绝。
- 把内置目录里的旧 tgz 换成 npm 上这个版本的 tarball：FK Claude 放 `apps/desktop/resources/bundled-fk-claude/`，文件名 `vibedev-si-dsh-cc-<版本>.tgz`；账号插件放 `apps/desktop/resources/bundled-account/`，文件名 `vibedev-si-dsh-vibedev-<版本>.tgz`；消息插件放 `apps/desktop/resources/bundled-messages/`，文件名 `vibedev-si-dsh-vibedev-messages-<版本>.tgz`；新手指南放 `apps/desktop/resources/bundled-guide/`，文件名 `vibedev-si-dsh-vibedev-super-<版本>.tgz`；远程访问插件放 `apps/desktop/resources/bundled-remote-access/`，文件名 `vibedev-si-dsh-vibedev-remote-access-<版本>.tgz`。每个目录只放一个包，它的 sha512 必须等于 npm 的 `dist.integrity`。每个打包 job 都会对照 pin 和 lockfile 校验它们，所以 Windows、两个 macOS 和 Linux 安装包带的是同一批文件。
- 最后跑 `pnpm install --lockfile-only`，确认 `pnpm-lock.yaml` 只改了这个插件的条目，再跑 `pnpm install --frozen-lockfile`。
- 内置插件不能在插件页关闭或卸载（可以更新到 npm 上更新的版本，或恢复内置版本）。用户不想用「消息」时，在它自己的设置里隐藏悬浮按钮；新手指南有自己的「首次使用时自动打开指南」开关。远程访问插件在桌面 profile 里运行；`@vibedev/dsh-defaults` 里它那一行在别的 profile 里是关的，除非那个 profile 自己选了这个插件的 bundle（比如在远程访问的服务器上手动安装过），云端的 `web` profile 没选，它用自己的 `vibedev-edge-auth` 行以登录模式运行这个插件；主人在「远程访问」页登录之前它什么也不请求（0.3.1），打开那里的开关之后手机或别的浏览器才能连到这台电脑。FK Claude 也只在桌面 profile 里运行，条件写法相同；安装包里只有插件，Claude Code 在用户第一次选 FK Claude 模型并同意之后才下载。用户如果装着原版 `dsh-oh-my-claude`，内置的 FK Claude 会让位（两者注册同一个 `claude-code` 来源），在插件页卸载原版并重启后才启用。

### 内置消息（正式聊天站）

发布构建内置「消息」：打包 job 写的 `.env.windows`、`.env.macos`、`.env.linux` 里都有 `DSH_DESKTOP_MESSAGES=production`，打包时把 `apps/desktop/config/messages/production.json`（`https://chat.vibedev.studio/`、`https://matrix.vibedev.studio`）写进安装包。带消息的 macOS 构建改用含摄像头权限的 `scripts/macos-entitlements-messages.plist` 签名，证书和公证照常，不需要新的 secrets。

- 打 tag 前确认正式聊天站和网关的正式聊天客户端都已上线（`design/messages-port/production.md`），否则新版本里的「消息」只能打开错误页。
- 原生一次授权要求内置的账号插件提供 `vibedevDesktopChatConsent`，且其默认回调是正式回调 `https://matrix.vibedev.studio/_synapse/client/oidc/callback`；内置的 0.12.0 满足这两点。换成不带该服务的账号插件时，「消息」改走网页授权，其他功能不受影响。
- 要临时发不带消息的版本，把工作流里每一处 `DSH_DESKTOP_MESSAGES`（Windows、macOS helper、两个 macOS、Linux，以及 `vibedev-linux-verify.yml`）改成 `off`，并同步修改 `apps/desktop/tests/messages-deployment.spec.ts` 里对发布目标的检查。

### Computer Use helper（macOS）

Mac 上的 Computer Use 由独立的 helper 应用 `VibeDev Computer Use.app`（bundle id `studio.vibedev.computer-use`）执行，系统设置的「辅助功能」「屏幕录制」里授权的就是它。dsh 0.3.0 起应用投屏的 `dsh-app-cast-helper` 也在这个应用里（`Contents/Helpers/`）。它不在 git 里，由单独的 `macos-helper` job 构建一次：`scripts/cua-helper/package.ts` 读这个 job 写的 `.env.macos`，用主 app 的 Developer ID 证书和公证凭据构建 arm64、x64 两个架构的 helper，逐个公证、装订、`spctl` 评估，打成 `dist/cua-helper/cua-helper.tgz`，作为本次运行的 artifact `cua-helper-macos-<run id>` 上传。两个 macOS 打包 job 等它完成后才开始：「下载 Computer Use helper」取回这份 artifact，「放入并核对 Computer Use helper」用 `stage.ts` 校验后放进 `packages/computer-use/cua-macos/native/bin/darwin-{arm64,x64}`，再逐个检查签名、bundle id、装订和 `spctl`。打包把它整体解包到 `VibeDev.app/Contents/Resources/app.asar.unpacked/dsh/node_modules/@deepseek-ai/dsh-cua-macos/native/bin/`，只校验、不重签。打包后「核对安装包里带了 Computer Use helper」检查更新 ZIP 里两个架构都有签名（`_CodeSignature/CodeResources`）、公证票据（`Contents/CodeResources`）、`MacOS/dsh-cua-native` 和 `Helpers/dsh-app-cast-helper`。任何一步失败都会让 job 失败，不会出不带 helper 的 Mac 包；0.2.3-alpha.2.20261123.1 及以前的 Mac 包都没有这一步，Computer Use 报「helper application is missing」。

helper 的两次 Swift 编译和两次公证约 10–20 分钟，Mac 包要多等这么久。helper 用 Xcode 26.6（17F113）编译，`macos-helper` job 跑在 `macos-26`（Apple 芯片）镜像上。这一步设 `DEVELOPER_DIR=/Applications/Xcode_26.6.app/Contents/Developer`，先打出 `xcodebuild -version` 和 `swift --version`，不是 26.6 就失败。之所以不在 macos-15 上编：dsh 0.3.0-alpha.1 的 helper 源码需要 Xcode 26.5 以上，Xcode 26.3（Swift 6.2.4）会把 `AXWorker.swift` 和 `WindowShow.swift` 的 5 处闭包捕获判为数据竞争，`desktop-v0.3.0-alpha.1.20261212.1` 的两个 Mac job 就停在这里，而 macos-15 和 macos-15-intel 镜像最高只有 26.3。主 app 的打包、签名、公证仍在 macos-15 / macos-15-intel 上用 runner 默认工具链。镜像不再提供 Xcode 26.6 时，到 actions/runner-images 的 `images/macos/macos-26-arm64-Readme.md` 另选一个版本，同时改 workflow 和 `apps/desktop/tests/vibedev-release-workflow.spec.ts`。helper 被嵌在 VibeDev.app 里时，第一次启动会把它复制到 `~/Library/Application Support/VibeDev/Computer Use/<runtime-key>/` 再运行（权限引导里「在 Finder 中显示」看到的就是这个目录）。

### Computer Use helper（Windows）

Windows 上由 `dsh-cua-windows.exe`（.NET 10、WPF/WinForms 的自包含发布，未签名，和主程序一样）执行。Windows job 在打包前：用锁定到 commit 的 `actions/setup-dotnet`（v5.4.0，`dotnet-version: '10.0.x'`，仓库里没有 global.json，SDK 用本步临时写入、publish 后删除的 `global.json`（`10.0.100` + `rollForward: latestFeature`）选 runner 上最新的 10.0；不写它时 dotnet 会选镜像里更新的 SDK，`.20261123.2` 用的就是 11.0.100。选中的版本不是 10.0 就失败，实际版本记在日志、job summary 和 `cua-helper.json` 的 `buildKey` 里）装 SDK，然后按上游 `cua-helper-package-windows.yml` 的参数 `dotnet restore … --locked-mode`、跑 `Protocol.Tests`、`dotnet publish … --runtime win-x64 --self-contained true`，用 `scripts/vibedev/windows-cua-helper.ts write` 写上游格式的 `cua-helper.json`（每个文件的 SHA-256），复制到 `packages/computer-use/cua-windows/native/bin/win-x64`，再 `check --probe`：核对文件与记录一致，并只读启动两次（错误的和正确的 runtime key、都不带服务模式；不读桌面、不截图、不发输入）。整个目录由 `electron-builder-config.mjs` 解包到 `resources\app.asar.unpacked\dsh\node_modules\@deepseek-ai\dsh-cua-windows\native\bin\win-x64\`。打包后「核对安装包里带了 Windows Computer Use helper」对 `win-unpacked` 里的电脑操作助手再做一次同样的核对。打包时投屏助手会在同一目录生成程序、JSON 记录和许可证。`--app-cast-from` 逐个对比这三个文件与构建目录中的原件，仍会拒绝缺失、内容不同或额外的文件。检查通过后记录大小并上传。

<a id="linux-x64"></a>

### Linux x64（AppImage）

官方 dsh 0.3.0-alpha.1 加了 Linux x64 AppImage 打包（`package:linux:x64`），但官方自己只在自建机上打 test 环境的 nightly 包，再走 DeepSeek 的 COS 发布；那条链路（`linux-package.yml`、`desktop-upload-plan.ts`、`desktop-rollout.ts` 等）对 Linux 的 test/nightly 限制保持原样，我们不用它，`linux-package.yml` 保持停用。打包本身对 Linux 没有渠道限制，我们的 `linux` job 和 Windows 一样打正式包：

- **机器**：GitHub 托管的 `ubuntu-24.04`，不签名、不公证，不用任何 secrets。先删掉用不到的预装工具链腾磁盘（前后 `df -h` 记进 job summary），再 `apt-get install` Electron 需要的系统库（和官方打包 VM 一样：`libnss3`、`libatk-bridge2.0-0t64`、`libgtk-3-0t64`、`libgbm1`、`libasound2t64`、`libfuse2t64`）和 `xvfb`。
- **设置**：现写 `apps/desktop/.env.linux`，内容和 `.env.windows` 相同（production、`https://api.vibedev.studio`、npmmirror、`DSH_DESKTOP_MESSAGES=production`），只是没有签名开关。渠道不设，默认 stable，所以产出 `stable-linux.yml`，更新源写进包里的是 `https://download.vibedev.studio/dsh-desk/feeds/linux-x64/`。
- **打包流程自带的检查**：sharp 换成 Linux Electron 版（`@janhapke/sharp-electron` 0.35.4-electron.1，校验 SHA-512），两次运行时冒烟（Host、插件装卸、Office 技能、DOCX/XLSX/PPTX 转换与重算），都过了才写 `linux-x64-release.json`。
- **「核对 AppImage」**（`scripts/vibedev/linux-appimage.ts check`）：正好一个 `vibedev-<版本>-linux-x86_64.AppImage`（x86-64、type 2 AppImage、可执行）、正好一份 `<渠道>-linux.yml`（版本、SHA-512、大小、`blockMapSize`）、完成记录（production、渠道、更新源、当前 commit、`dirty: false`）；用 AppImage 自己的运行时 `--appimage-extract` 解包（顺带证明静态运行时能跑），要求与做过冒烟的 `linux-unpacked` 每个文件一致；再查 `AppRun`（用户命名空间探测）、`vibedev.desktop`（`Exec=AppRun %U`、`x-scheme-handler/vibedev-app`）、`resources/app-update.yml`、Landlock 启动器、LibreOffice 引擎；最后用解出来的程序跑 `vibedev-app --version`（命令行启动器的 Linux 分支）和一次 sharp 的 PNG 往返。
- **「在虚拟显示器里启动」**（`linux-appimage.ts launch`，`xvfb-run`）：用临时的 `HOME`、`DSH_HOME` 启动解出来的 `AppRun`，120 秒内要通过 DevTools 端点看到加载好的页面，再稳定 10 秒，然后结束进程组；输出存进日志 artifact。
- **Release 资产**：AppImage、`linux-x64-stable-linux.yml`、`linux-x64-release.json`。草稿一共 16 个资产。

**发版前先验证（不建 Release）**：`.github/workflows/vibedev-linux-verify.yml` 跑同样的步骤（`apps/desktop/tests/vibedev-release-workflow.spec.ts` 逐条比对），只有 `contents: read`，不用 secrets，不碰 Release；版本是 `<产品版本>.0.ci.<运行号>.<尝试次数>`，低于任何已发布的版本；产物（AppImage、清单、完成记录）存 7 天。合并进 main 后在 Actions 页面对任意分支 Run workflow；改动这个工作流或 `linux-appimage.ts` 的 PR 也会自动跑一次。

**推下载服务器**：`pnpm --dir apps/desktop run upload:release:linux:x64 --tag … --ssh … --identity … --known-hosts … --root /data/vibedev-download/public --latest [--dry-run]`。写到服务器上的是：

```text
dsh-desk/bin/linux-x64/vibedev-<版本>-linux-x86_64.AppImage      # 先传；服务器按清单的 SHA-512 和 GitHub 的 SHA-256 校验
dsh-desk/feeds/linux-x64/nightly-linux.yml                       # 三份字节相同，载荷改写为绝对地址
dsh-desk/feeds/linux-x64/stable-linux.yml
dsh-desk/feeds/linux-x64/develop-linux.yml
desktop/vibedev-latest-linux-x64.AppImage                        # --latest：服务器上复制
```

目录由脚本 `mkdir -p`，服务器不用事先建。固定下载名里没有 `x.y.z`：electron-updater 的 AppImage 更新器对这种文件原地替换、保留文件名；带版本号的文件名更新后会换成新名字（桌面快捷方式随之失效），所以官网应该给固定名。

**人工冒烟**（带桌面的 Ubuntu 24.04，默认 Wayland 会话，普通用户，最好是干净虚拟机）：

1. `chmod +x` 后先在终端运行一次（看有没有缺库），再从文件管理器双击；出现欢迎页。终端里出现 `--no-sandbox` 相关提示是预期的：Ubuntu 24.04 默认限制非特权用户命名空间，`AppRun` 会关掉 Chromium 沙箱。
2. 关于里的版本与 tag 一致；VibeDev 账号登录、账号中心、余额正常。
3. 插件页：账号、消息、远程访问、新手指南都已启用、版本正确。
4. 新建会话：读文件、跑命令（Landlock 沙箱不该挡住正常命令）、打开终端；让它转一个 docx 为 PDF、读一张图片。
5. 中文输入法（ibus 或 fcitx5）能在输入框里打字。
6. 消息：收发、通知、语音视频通话、共享屏幕（Wayland 下应弹系统的选择框；再在「Ubuntu on Xorg」会话里测一次）。
7. 远程访问：打开开关，从别的设备连进来。
8. Computer Use、应用投屏不可用时只是不出现或提示不可用，不报错；Dock 图标与窗口能对上。
9. 正式 Linux 源发布后测自动更新：装验证工作流的 `.0.ci.N` 版本，「检查更新」应下载、替换并重启到正式版；分别用带版本号的文件名和固定名各测一次；放在只读目录时的报错要看得懂。
10. 退出后没有残留进程（`pgrep -f vibedev`），重开后会话还在。

**Linux 版没有的功能**：电脑操作（没有 Linux 原生 provider）、应用投屏（没有共享纹理和投屏 helper）、标题栏机器标签（只有 Windows）、「安装 `vibedev-app` 命令」（菜单只在 macOS 和 Windows 出现；AppImage 每次挂载到不同路径）、岛插件（岛程序只有 Windows）。

<a id="local-update-testing"></a>

## 本地构建怎么测更新

更新源只在打包时写入，运行时不能改：

- 打包读 `.env.windows`（或 `.env.macos`、`.env.linux`）里的 `DSH_DESKTOP_AUTO_UPDATE_ENV`。`production` 把 `https://download.vibedev.studio/dsh-desk/feeds/<target>/`（`stable` 渠道：dsh 0.2.3-alpha.3 起 `DSH_DESKTOP_UPDATE_CHANNEL` 缺省为 `stable`，工作流不设它，所以打包产出 `stable.yml` / `stable-mac.yml` / `stable-linux.yml`）写进安装包的 `resources/app-update.yml`；`test` 用 `DOWNLOAD_TEST_ORIGIN` 和 `DOWNLOAD_TEST_RELEASE_ID`（见[发布说明](apps/desktop/publishing/README.zh.md)）。CI 的打包 job 都是 `production`。
- `--unsigned`（`DSH_DESKTOP_UNSIGNED=1`）的包和开发运行没有 `app-update.yml`，「检查更新」会说「当前安装没有配置更新源，无法检查更新」并给出官网安装包地址。`DSH_DESKTOP_WINDOWS_SIGNING=off` 不算 `--unsigned`，照样写更新源。
- 不提供运行时改更新源的环境变量：Windows 包没有代码签名，更新器不校验发布者，谁能改源谁就能让应用下载并运行任意安装包。

更新器只安装 semver **严格更高**的版本，所以本地包的版本号决定它能不能看到更新。用 `--build-version 0.2.3-alpha.2.20261126.1.local` 打的包排在已发布的 `0.2.3-alpha.2.20261125.1` 之后，检查更新显示「已是最新版本」是对的，不是没连上源。

要在本地包上走一遍「发现 → 下载 → 安装 → 重启」：

1. 看线上清单里的版本：`curl -s https://download.vibedev.studio/dsh-desk/feeds/win-x64/nightly.yml`（macOS 是 `feeds/mac-arm64/nightly-mac.yml` 或 `mac-x64`；同目录的 `stable.yml` / `stable-mac.yml` 内容相同）。
2. 用 `production` 环境打包，把版本号压到线上版本之下，例如 `pnpm --dir apps/desktop run package:win:x64 --build-version 0.2.3-alpha.2.0.local`。版本必须以产品版本 `0.2.3-alpha.2.` 开头（`desktop-build-version.mjs` 会校验），`0` 比任何日期都小。
3. 安装后点「检查更新…」：应提示发现线上版本，下载、安装后重启到线上版本。装上的是真正的线上包；本地包不要上传。
4. 两个本地包之间互升（不碰线上）用 `test` 环境和自己的 HTTPS 源，按[真实安装升级专项手测](apps/desktop/tests/README.zh.md#verification-installed)准备两个版本。只测更新器逻辑、不打包时，跑 `node apps/desktop/node_modules/pnpm/bin/pnpm.mjs --dir apps/desktop run test:updates:local`（本机回环清单，不需要凭据）。

## 推下载服务器

CI 只负责打包和建 Release。你在页面上点了 **Publish release** 之后，用 `publish-release.ts`
把 Release 里的资产推到下载服务器——它读的是 Release，**不需要本地有构建产物**：

Mac 资产包含安装包、ZIP、blockmap、带架构名的更新清单（`mac-arm64-nightly-mac.yml`，构建默认渠道是 stable 时为 `mac-arm64-stable-mac.yml`）和记录 commit 与版本的 `mac-arm64-release.json`。
Linux 资产是 AppImage（blockmap 在文件末尾，没有单独的 `.blockmap`）、`linux-x64-stable-linux.yml` 和 `linux-x64-release.json`。

在与这个 Release **同一产品版本**的检出里运行（先 `git checkout` 到这个 tag 或同版本的提交，并 `pnpm install`），脚本和清单格式才对得上。

```bash
# 先看一眼要做什么：只读 GitHub，不连服务器
corepack pnpm --dir apps/desktop run upload:release:win:x64 \
  --tag desktop-v0.2.1-alpha.2.20261013.4 \
  --ssh root@216.106.177.177 --identity gthost_vm2api_ed25519 --known-hosts known_hosts_216_106_177_177 \
  --root /data/vibedev-download/public --latest --dry-run

# 确认无误后去掉 --dry-run 真跑
```

- macOS 把 `upload:release:win:x64` 换成 `upload:release:mac:arm64`（Intel 是 `mac:x64`）。
- Linux 是 `upload:release:linux:x64`：上传 AppImage、`nightly-linux.yml`、`stable-linux.yml`、`develop-linux.yml`，`--latest` 时再复制成固定下载名 `desktop/vibedev-latest-linux-x64.AppImage`（见 [Linux x64（AppImage）](#linux-x64)）。
- Node 25 起不再自带 corepack；没有 corepack 时把 `corepack pnpm` 换成 `npx pnpm@11.28.5`（仓库 `packageManager` 固定的版本）。
- `--dry-run` 只读 GitHub、不连服务器，所以它通过不代表密钥和主机密钥没问题。想先确认连接，可以用同样的私钥和 known_hosts 跑一条只读 ssh：

  ```bash
  ssh -i gthost_vm2api_ed25519 -o UserKnownHostsFile=known_hosts_216_106_177_177 -o StrictHostKeyChecking=yes \
    -o BatchMode=yes root@216.106.177.177 'ls /data/vibedev-download/public'
  ```

服务器：下载站已迁到 GTHost `216.106.177.177`（与正式聊天站同一台机器），`download.vibedev.studio` 解析到这里，目录布局不变（`--root /data/vibedev-download/public`）。

- `--ssh` 必须写 IP `root@216.106.177.177`：known_hosts 只登记了这个 IP，写域名会因主机密钥校验失败而拒绝连接。
- `--identity` 用 `gthost_vm2api_ed25519`，`--known-hosts` 用 `known_hosts_216_106_177_177`，两个文件都在交接压缩包 `GTHost.zip` 里。
- 下载站证书是 `*.vibedev.studio` 通配证书，2027-01-06 到期，**不会自动续期**，到期前要手动换。
- 原来的 `64.204.x` 服务器（`vmrack_us_*` 密钥）不再用于下载站。

它做的事：

- 服务器用 GitHub 给的一次性签名链接拉取每个文件（服务器仍然不需要 GitHub 凭据），中途存成临时名；
- **校验**：更新载荷对比清单里承诺的 SHA-512，其余文件对比 GitHub 记录的 SHA-256（两处都是服务器本机算的）；
- 通过后改名到位；**更新清单最后发布**（先 nightly 后 stable，两份字节相同），保证清单不会先指向还不存在的文件；
- 已发布的带版本文件不可修改：字节相同＝跳过，字节不同＝报错停下；清单是唯一允许变的；
- 清单只往前走：服务器上的清单如果已经是更新的版本，脚本在替换它之前报错停下，后面的清单和固定下载名都不动；
- `--latest` 把同一个安装包复制到固定下载地址（服务器端 cp，不重新传）；
- 最后在服务器本机用 nginx 回读每个地址，确认真的能下。

> 为什么清单必须改写：electron-builder 写的是**相对**载荷名，而应用会把它解析到清单所在目录
> （`feeds/win-x64/`）。二进制实际在 `bin/win-x64/`，不改写就会 404。脚本发布前把它改成绝对地址。

<a id="two-channels"></a>

### 两个更新渠道（nightly 和 stable）

每次推送都把**同一份**改写后的清单写成两个更新源，都指向 `bin/<target>/` 里的同一个安装包：

| 目标 | 更新源（`dsh-desk/feeds/<target>/`） |
|---|---|
| `win-x64` | `nightly.yml`、`stable.yml` |
| `mac-arm64`、`mac-x64` | `nightly-mac.yml`、`stable-mac.yml` |
| `linux-x64` | `nightly-linux.yml`、`stable-linux.yml` |

dsh 0.2.3-alpha.4 起还多一个开发渠道 `develop`（`develop.yml`、`develop-mac.yml`、`develop-linux.yml`），同样是这一份清单，排在 stable 之后。

为什么：0.2.3-alpha.2 及以前的客户端读安装包里写的渠道，我们发过的版本都是 nightly；上游 0.2.3-alpha.3 起，
客户端只要没在设置里解锁渠道，就固定读 stable，不看安装包里的渠道
（上游 `docs/upgrade-guide/v0.2.3-alpha.2/desktop-channel-convergence/guide.zh.md`）。下载站原来只有 nightly，
alpha.3 版本发出后升级上来的用户会去读 stable，读到 404 就再也收不到更新。两边内容相同，新老客户端都能收到每一次发版。

- 清单从 Release 里来：`<target>-nightly*.yml` 或 `<target>-stable*.yml` 哪一份都行；两份都在时必须逐字节相同，否则报错停下。
  所以已经发布、只有 nightly 那份的 Release（比如 `desktop-v0.2.3-alpha.2.20261127.1`）也能补出 stable，
  以后只产出 stable 那份的构建也照样发两个渠道。
- 二进制只有一份，在 `bin/<target>/`。上游给 stable 用的 `bin/<target>/stable/` 不用：两个清单写的都是绝对载荷地址，
  老版本的 blockmap 也都在 `bin/<target>/`，差分下载不受影响。
- `--dry-run` 列出两个更新源（标出渠道）、它们共同的 SHA-512 和载荷地址，例如：

  ```text
  desktop release publish: win-x64 0.2.3-alpha.2.20261127.1 -> https://download.vibedev.studio (feed from release asset win-x64-nightly.yml)
    binary dsh-desk/bin/win-x64/vibedev-0.2.3-alpha.2.20261127.1-win-x64.exe
    binary dsh-desk/bin/win-x64/vibedev-0.2.3-alpha.2.20261127.1-win-x64.exe.blockmap
    feed   dsh-desk/feeds/win-x64/nightly.yml (nightly channel)
    feed   dsh-desk/feeds/win-x64/stable.yml (stable channel)
    feeds  2 files with the same bytes: sha512 <…>, payload https://download.vibedev.studio/dsh-desk/bin/win-x64/vibedev-0.2.3-alpha.2.20261127.1-win-x64.exe
  ```

- `upload:server:*`（从本地构建目录上传）仍然只发安装包自己那个渠道的清单，不用于发版。

**给已发布的版本补 stable**（只需要一次：在第一个 alpha.3 版本发出之前，让 stable 先指向当前版本）：

1. 用 nightly 现在指向的那个版本，不要用更早的 tag（`curl -s https://download.vibedev.studio/dsh-desk/feeds/win-x64/nightly.yml` 看 `version`）。
   脚本不会把清单退回旧版本，用错了会在替换前停下。
2. 在包含本改动、产品版本与 tag 相同（目前是 `0.2.3-alpha.2`）的检出里运行；合入 alpha.3 后产品版本变了，
   `publish-release.ts` 会拒绝 alpha.2 的 tag。
3. 先 `--dry-run`，再去掉它真跑；不要加 `--latest`，固定下载名保持原样。预期每个平台：二进制和 nightly 清单都是 unchanged，
   只上传 stable 清单，nginx 回读全部 200。

### 这个脚本验证到什么程度

- `apps/desktop/tests/publish-release.spec.ts` 31 个单元测试：标签解析、两个平台的清单改写与路径规划（两个渠道、同一目录）、
  缺文件/清单不匹配的报错、固定下载名、按目标和渠道挑清单（只有 nightly、只有 stable、两份相同、两份不同）、
  服务器返回相同/不同字节时的行为、补 stable、清单不退回旧版本、dry-run 输出。
- `apps/desktop/tests/vibedev-release-workflow-feeds.spec.ts`：各打包 job（含 Linux）的上传脚本在真的 bash / PowerShell 里跑，
  只有 nightly、只有 stable 时都上传 `<target>-<清单名>`，没有或两份都有时不上传。
- 2026-11-30 对 `desktop-v0.2.3-alpha.2.20261127.1` 的三个目标跑过 `--dry-run`：都从 `<target>-nightly*.yml` 读清单，
  列出 nightly 和 stable 两个更新源；改写后的清单与下载站上现在的 nightly 清单逐字节相同（SHA-512 一致），
  所以给它补 stable 时 nightly 会是 unchanged，只新增 stable。
- 对真实 Release（`desktop-v0.2.1-alpha.2.20261013.2`）跑过一次幂等流程：服务器上三个文件
  全部识别为「未变」（字节确实一致），`--latest` 复制成功，nginx 回读 4 个地址都是 200。
- **从零上传这条路已于 2026-10-13 实测通过**（见下一节的表格）。

## 已实测通过（2026-10-13，发布 `0.2.1-alpha.2.20261013.4`）

第一次完整的 CI 发布，从 tag 到下载服务器：

| 环节 | 结果 |
|---|---|
| `prepare` / `windows` / `macos` 三个 job | 全绿；Windows ≈14 分钟、macOS ≈19 分钟（日志里 `DMG creation and notarization completed in 237.82s`） |
| 托管 runner 上的签名 + 公证 + 装订 | 通过（打包流程内的 `verifyMacOSSignatureAfterSign` / `verifyMacOSNotarizedApplication` / `verifyMacOSDiskImage` 都执行了，job 绿即通过） |
| 草稿 Release（人工闸门） | 8 个资产齐全；草稿状态下 `publish-release.ts` 按 tag 读不到（404）→ **天然拒绝提前推送** |
| 从 Release 推下载服务器（第一次走这条路） | macOS 5 个 key、Windows 4 个 key 全部上传 + nginx 回读 200；服务器本机算出的 SHA-256 与 GitHub 记录的 digest 一致 |
| 公网复核 | 三个固定下载名与两个 feed 都可用；feed 里的载荷是**绝对地址**且指向正确的二进制 |

### ⚠️ app id 就是 Windows 的升级身份（花了一整轮沙盒验证换来的）

`multiUser.nsh:8` 把 `INSTALL_REGISTRY_KEY` 定义成 `Software\<APP_GUID>`，而 electron-builder 默认让 GUID 等于 appId；
`installSection.nsh:52` 的 `uninstallOldVersion` **只清理自己 GUID 下的旧记录**。所以：

- **改了 appId，就换了升级身份。** 新安装器装到旧装目录上会被目录守卫拦下，直接弹窗
  「请选择空文件夹，或 VibeDev 原来的安装目录」——**不会就地升级**。
- 实测：`20261013.1/.2`（旧 id `cn.bigopen.vibedev.app`）→ `20261013.4`（新 id `studio.vibedev.app`）必须先**卸载再安装**；
  卸载不会删用户数据（`uninstaller.nsh:217` 默认 `$isDeleteAppData="0"`，我们也没定义 `DELETE_APP_DATA_ON_UNINSTALL`）。
- 对自动更新的影响：旧装会反复下载却永远装不上（静默模式下安装器 1 秒返回、零改动）。**所以换 id 的那一版不要急着推 feed**，
  等旧装都手动清理干净再推。
- 结论：**appId 从此视为不可再改**。真要改，就得接受一次全员手动卸载重装。

## 遇到过的问题与处理

| 现象 | 原因 | 处理 |
|---|---|---|
| macOS 票据操作失败：退出码 `68` 且包含 `NSURLErrorDomain Code=-1005` | 访问 Apple 票据服务时连接中断 | 脚本在现有产物上对装订或独立票据校验有限重试，签名与 Gatekeeper 验收继续执行，详见[打包说明](apps/desktop/packaging/README.zh.md#macos-release-signing)。预算耗尽仍失败，保留诊断后可运行 `gh run rerun <run-id> --failed`；已完成 job 的产物保留 |
| 草稿 Release 的说明里 `##` 标题没了 | `git tag -a -F` 默认 cleanup 会把 `#` 开头的行当注释删掉 | 说明里分段用 **加粗**；非要 `#` 就加 `--cleanup=verbatim`（见「日常发版」一节） |
| helper 编译报 `sending 'enclosing' risks causing data races`（`AXWorker.swift:427`，`.20261123.2` 的 Intel job） | runner 默认的 Xcode 16.4（Swift 6.1）在 Swift 6 语言模式下比 Swift 6.2 严格 | helper 这一步用 Xcode 26.3（见「Computer Use helper（macOS）」） |
| macOS arm64 job 排队 15 分钟后显示「cancelled」，没有任何步骤日志 | 不是 workflow 取消的：注解是「The job was not acquired by Runner of type hosted even after multiple attempts」和「Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times」，GitHub 托管的 Apple 芯片 runner 没排上。各平台 job 只依赖 `prepare`，没有 matrix 和 fail-fast，一个失败不影响其他 | 等其他 job 结束后 `gh run rerun <run-id> --failed`（失败和取消的 job 都会重跑），已经上传的产物保留 |
| Windows helper 用了 .NET 11 SDK（`.20261123.2`） | `setup-dotnet` 装好 10.0，但没有 `global.json` 时 dotnet 选机器上最新的 SDK | 步骤里临时写只接受 10.0 的 `global.json` |
| 两个 mac 架构的更新清单在 Release 里互相覆盖 | 两个架构的清单都叫 `nightly-mac.yml` | 各 job 上传时改名为 `<target>-<清单名>`，发布脚本优先取带目标名的（见「推下载服务器」一节） |
| 上游 0.2.3-alpha.3 起客户端只读 stable，下载站的 `stable.yml` / `stable-mac.yml` 是 404 | 我们一直只发 nightly | 每次推送同时写 nightly 和 stable（内容相同）；已发布的版本按「两个更新渠道」一节补 stable |
| Windows 旧装反复下载却装不上 | 换过 appId（见上一节） | 先卸载再安装；feed 在旧装清理干净前不推 |

## 还没验证过的地方

- **Linux x64**（2026-12-12 加入）：`linux` job 和 `vibedev-linux-verify.yml` 都还没在托管 runner 上跑过（磁盘、xvfb 启动、Office 转换耗时都要看第一次）；
  人工冒烟和自动更新（需要先有正式 Linux 源）也都还没做，见 [Linux x64（AppImage）](#linux-x64)。
- **两个渠道的真推**（2026-11-30 加入）：只跑过 dry-run 和本机模拟（服务器命令在本机 bash 里执行），还没往下载站真推过；
  第一次是给 `0.2.3-alpha.2.20261127.1` 补 stable，之后核对 `download-verify-release.sh` 的 stable 项和公网回读。
- 未签名的 Windows 包自动更新正常；已签名的 macOS 包自动更新**待实测**（Squirrel.Mac 会校验签名，我们的包有签名）。
- **macOS Intel(x64)**：`--check` 与整条打包链已经通过（首次运行到公证完成，只在最后的装订步骤遇到 Apple 网络抖动），
  等重跑成功即视为打通；之后还要在真 Intel 机器上装一次确认能启动。
- 苹果的 Intel 机器已经进入退场期（macOS 26 之后不再支持），但存量机器还有，所以这一版先出着。
- **Computer Use helper 步骤**（2026-11-23 加入）还没在托管 runner 上跑过：上游只在自己的 Apple 芯片打包机上跑 `package.ts`。
  `macos-15-intel` 上要交叉编译 arm64 的 helper，并对它做 `spctl` 评估（打包时的 `verifyMacOSNotarizedApplication` 也会评估两个架构）；
  第一次发版要看这一步的日志，并在 Apple 芯片和 Intel 机器上各授权、用一次 Computer Use。
  `.20261123.2` 在 Intel job 上用 Xcode 16.4 编译失败；改用 Xcode 26.3 之后，在托管 runner 上还没编过。
- **Windows Computer Use helper**（2026-11-23 加入）的 .NET 构建只在 CI 上做（开发机没有 .NET SDK），合并前一次都没跑过，真机也没有用过：
  第一次发版要看 job summary 里 helper 和安装包的大小，并在一台 Windows 10/11 上开启 Computer Use 用一次。
