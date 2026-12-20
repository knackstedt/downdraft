# `@downdraft/webui-cef`

Opt-in CEF/Chromium runtime for Downdraft's heavyweight `webui` tier.

Install this package in apps that embed real browser views:

```sh
bun add @downdraft/webui-cef
```

The package itself is small. Its `optionalDependencies` select the correct platform runtime (`@downdraft/native-webui-cef-linux-x64`, `@downdraft/native-webui-cef-linux-arm64`, or `@downdraft/native-webui-cef-win32-x64`); unsupported platforms skip those packages. The runtime is large because it contains Chromium/CEF, which is why it is not part of the core Downdraft native download.

Currently Linux x64/arm64 and Windows x64 runtime packages are published. macOS needs staged CEF framework/helper validation before it can be enabled. Windows ARM64 is a follow-up: it first requires the core `aarch64-pc-windows-msvc` platform package and validation, after which the existing `windowsarm64` CEF staging mappings can be enabled.
