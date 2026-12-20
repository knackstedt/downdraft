# `@downdraft/native-webui-cef-linux-arm64`

Optional CEF/Chromium runtime binaries for Downdraft's heavyweight `webui` tier on **Linux arm64**.

This package is large because it carries `libcef.so`, Chromium resources, the `libdowndraft_webui_cef` ABI shim, and the CEF subprocess helper. It is intentionally separate from the core `@downdraft/native-linux-arm64` package so applications that do not embed web content do not pay the download/install cost.

Most applications should depend on `@downdraft/webui-cef` rather than this platform package directly.
