# `@downdraft/webui-cef`

Opt-in CEF/Chromium runtime for Downdraft's heavyweight `webui` tier.

Install this package in apps that embed real browser views:

```sh
bun add @downdraft/webui-cef
```

The package itself is small. Its `optionalDependencies` select the correct platform runtime (`@downdraft/native-webui-cef-linux-x64` or `@downdraft/native-webui-cef-linux-arm64`); unsupported platforms skip those packages. The runtime is large because it contains Chromium/CEF, which is why it is not part of the core Downdraft native download.

Currently only Linux x64/arm64 runtime packages are published. Other desktop platforms need staged CEF runtime validation before they can be enabled.
