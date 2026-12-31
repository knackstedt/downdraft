# `@downdraft/engine/modules/xr`

XR/WebXR module — camera rig, frame loop, input mapping, and support detection for VR/AR.

**Runtime support:** browser WebXR/XRGPUBinding only. XR is not currently supported on the native winit/wgpu runtime; support probes return false and `enterVR()` fails explicitly there.

## Install

```sh
bun add @downdraft/engine/modules/xr
```

## Key exports

- `DEFAULT_XR_CONFIG`
- `XRCameraRig`
- `XRFrameLoop`
- `XRInputMapper`
- `XRLayerManager`
- `XRModule`
- `XRSessionManager`
- `checkXRSupport`
- `formatXRDebugInfo`
- `getXRDebugInfo`
- …and 4 more

See the [Downdraft engine repository](https://github.com/knackstedt/downdraft) for architecture docs and examples.
