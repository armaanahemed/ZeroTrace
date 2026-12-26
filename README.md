# ZeroTrace

Strictly client-side, zero-network Progressive Web App (PWA) for blurring faces in long videos entirely on-device using native **WebCodecs**, **Mediabunny**, **WebGL2** (`OffscreenCanvas` ROI shaders), **OPFS** streaming (`StreamTarget`), and locally self-hosted **MediaPipe** face detection.

## How It Works (Pipeline Workflow)

All demuxing, decoding, face detection, GPU blurring, encoding, and MP4 muxing run inside a dedicated **Web Worker** (`src/worker/videoPipeline.worker.ts`) so the UI thread stays responsive with zero full-video RAM buffering.

```mermaid
flowchart LR
  A["Local Video File (MP4 / MOV / WebM)"] --> B["Mediabunny BlobSource + Metadata Probe"]
  B --> C["WebCodecs VideoDecoder (HW/SW Auto-Fallback)"]
  C --> D["WebGL2 Texture Upload on OffscreenCanvas"]
  D --> E["Upright Proxy Shader (<=640px, Rotation/Flip Fix)"]
  E --> F["Local MediaPipe FaceDetector (GPU -> CPU Fallback)"]
  F --> G["Adaptive Tracker (Smart Fast Stride + 3-Frame Hold)"]
  G --> H["WebGL2 ROI Blur (Gaussian SDF / Solid Black)"]
  D --> H
  H --> I["WebCodecs VideoEncoder (Dynamic Codec Probe)"]
  B --> J["Audio Packet Copy (No Re-Encode)"]
  I --> K["Mediabunny Mp4OutputFormat + OPFS StreamTarget"]
  J --> K
  K --> L["Save / Share MP4 + Auto OPFS Cleanup"]
```

### Step-by-Step Flow

1. **Inspect & Configure Decoders:** Reads native dimensions, rotation/flip metadata, VFR-safe FPS, and probes `VideoDecoder.isConfigSupported()` (`prefer-hardware` → `no-preference` → `prefer-software`).
2. **Instant Scrub Preview:** Seeks single frames in `IMAGE` detection mode with live **Hold to Compare**, **Transparent Blur** vs. **Square Black**, **Smart Fast** vs. **Every Frame**, and **Standard / High** sensitivity.
3. **Orientation-Safe Detection:** `WebGLBlurRenderer.extractUprightProxy()` rotates and flips each frame upright in GLSL on a `<=640px` proxy before running local `blaze_face_short_range.tflite`, then maps normalized boxes back to coded frame space.
4. **Zero-Readback GPU ROI Blur:** Applies a 3-pass separable Gaussian blur inside each padded face ROI with a rounded-rect SDF feather mask (or draws solid `#000000` quads) directly on the `OffscreenCanvas` passed to `VideoFrame`.
5. **Bounded Streaming Export:** Encodes with a dynamically probed H.264/HEVC/VP9 profile (`encodeQueueSize < 3` backpressure), closes every `VideoFrame` in `try/finally`, copies compatible audio packets untouched, and streams `4 MiB` chunks directly to the browser's Origin Private File System (OPFS).

## Project Structure

```text
├── public/mediapipe/           # Self-hosted MediaPipe WASM runtime & TFLite model (zero CDN calls)
├── scripts/
│   ├── audit-constraints.mjs   # Verifies zero forbidden network/ffmpeg/Canvas-2D patterns
│   └── setup-mediapipe-assets.mjs
├── src/
│   ├── App.tsx & App.css       # Mobile-first Red & White UI, Wake Lock, scrub & export controls
│   ├── types/pipeline.ts       # Worker request/response and settings types
│   ├── utils/                  # Browser capability check, OPFS cleanup, Screen Wake Lock
│   └── worker/
│       ├── videoPipeline.worker.ts
│       ├── faceTracker.ts      # Motion-adaptive tracker & coordinate mapper
│       ├── webglBlurRenderer.ts# WebGL2 ROI Gaussian / black quad shaders
│       ├── codecProbe.ts       # Resolution + pixel-rate encoder probing
│       └── opfsStorage.ts      # SyncAccessHandle / OPFS WritableStream session
└── .github/workflows/ci.yml    # Automated constraint audit, typecheck & PWA build
```

## Key Guarantees

- **100% On-Device Privacy:** Self-hosted `.wasm` and `.tflite` assets cached via Workbox Service Worker with strict `connect-src 'self'` CSP.
- **Native Resolution & Rotation:** Preserves exact coded dimensions, aspect ratio, orientation metadata, and audio sync.
- **Memory-Safe Long Videos:** Lazy demuxing, tight bounded encoder queue, strict `VideoFrame.close()`, and OPFS disk streaming.

## Development & Build

```bash
npm install
npm run dev
npm run build
npm run audit:constraints
```
