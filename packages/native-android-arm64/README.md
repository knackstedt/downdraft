# `@downdraft/native-android-arm64`

Prebuilt Downdraft native binaries for **Android arm64**: the `libdowndraft_android` NativeActivity shell (winit + wgpu statics) plus the optional engine cdylibs that Android APK packaging stages by bundle reference.

This package is fetched explicitly by `draft release --target=android`; npm does not install it as a normal host optional dependency because desktop hosts never satisfy `os: android`. The embedded Node runtime remains separate in `@downdraft/native-mobile-android-arm64`.

See the [Downdraft engine repository](https://github.com/knackstedt/downdraft) for architecture docs and examples.
