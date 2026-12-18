---
description: "VibeDev product packages layered on the DeepSeek Harness SDK: shared defaults, browser branding, and Web/Desktop composition."
kind: "package-group"
---

# packages/vibedev

English | [中文](README.zh.md)

## Summary

VibeDev's own packages compose the product over DeepSeek Harness without changing upstream identities. They are packed into the VibeDev app as the private `@vibedev/dsh-*` family; the fork owns their source and records changes in [FORK-DELTA.md](../../FORK-DELTA.md).

## Table of Contents

- [Packages](#packages)
- [Related documentation](#related-documentation)
- [Dev Note](#dev-note)

-----

<a id="packages"></a>
## Packages

| Package | Role | ctx key |
|---|---|---|
| [`client-brand`](client-brand/README.md) | VibeDev branding for browser sidebar and conversation views | — |
| [`defaults`](defaults/README.md) | VibeDev product composition shared by the shipped profiles | — |
| [`web-defaults`](web-defaults/README.md) | VibeDev product composition for Web and Desktop | — |

<a id="related-documentation"></a>
## Related documentation

- [FORK-DELTA](../../FORK-DELTA.md) — VibeDev changes carried over upstream, including these packages.
- [Application startup](../../docs/subsystems/boot.md) — how profiles load the bundles that supply VibeDev defaults.
- [Packages overview](../README.md) — all package groups.

<a id="dev-note"></a>
## Dev Note

These packages carry the dsh release family version and are never published to npm.
