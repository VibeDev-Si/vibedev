---
description: "Enable experimental speech input from the plugin manager."
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-voice-input-bundle

English | [中文](README.zh.md)

## Summary

This optional bundle composes a speech Service Definition, local SenseVoice and DeepSeek cloud providers, authenticated Remote and browser microphone control; in VibeDev, Automatic tries the VibeDev account plugin's cloud provider first. Shipped profiles leave it disabled.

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

Open Plugins in the Web sidebar and enable Voice Input, marked by a blue waveform icon. While the recognizer Automatic picks is ready, no prompt appears. Windows ARM64 supports only cloud recognition. When Automatic falls back to local models that need preparation on other supported platforms, a dialog offers Sign in to VibeDev, Download local model, and Later while the VibeDev cloud provider waits for a sign-in, and Go to setup and Later without that provider; both buttons open the bundle details. Complete caches need no setup prompt. In the details, choose Download and prepare; the collapsed current-step summary expands to the complete step list. Downloads report actual bytes; verification and loading show elapsed time. Once ready, click the microphone between the model selector and Send, then Stop to insert a transcript. Bundle details store the recognizer and language through the Settings service. Disabling the bundle cancels active work; cached assets remain on disk.

Recognition defaults to Automatic. In VibeDev it uses the VibeDev cloud provider, which the VibeDev account plugin registers and which needs a VibeDev sign-in, and otherwise the local SenseVoice provider where available. The DeepSeek cloud provider takes no part in Automatic: it records only once chosen in the bundle details, then needs a DeepSeek account sign-in or a DeepSeek API key, bills that credential, and sends recordings to the DeepSeek service as its [README](../speech-to-text-deepseek/README.md) describes. A recognizer chosen in the bundle details replaces Automatic.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Maintainer details — click to expand</summary>

The static `cordis.patch.yml` adds the five voice rows, sets `defaultProvider: auto` with `autoOrder: [vibedev-asr, sensevoice-local]`, and supplies the local provider cache directory with `dshHomePath`. `vibedev-asr` comes from the VibeDev account plugin (`@vibedev-si/dsh-vibedev` 0.12.0 and later); automatic selection skips it while it is not registered, which leaves local SenseVoice as the whole order. Upstream orders `[deepseek-asr, sensevoice-local]`; VibeDev leaves DeepSeek's recognizer, billed to the person's own DeepSeek credential, to an explicit choice. Optional-bundle installation makes the package available to management without selecting it in default profiles. The browser contribution owns its generated Remote mount; stable API Remotes do not import experimental code.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

[Voice input subsystem](../../../docs/subsystems/voice-input.md)

-----

<a id="model-experience"></a>
## Model Experience

None, as recordings and preparation remain outside model requests; ordinary user submission owns any later text.

#### KV Cache effect

No direct effect; ordinary submission owns the message content.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The bundle supplies one cloud and one local recognizer. Additional providers register with the same service under distinct ids. The bundle does not add a model tool or change the agent loop.
- Installing dsh also installs `sherpa-onnx-node` and its platform-specific native runtime, including ONNX Runtime, even when this bundle is disabled. Runtime installation adds disk and download costs separate from the models downloaded by Download and prepare; the native package size varies by platform and version.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer details — click to expand</summary>

None.

</details>
