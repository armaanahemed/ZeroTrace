# ZeroTrace

Strictly client-side, zero-network Progressive Web App (PWA) for blurring faces in long videos entirely on-device using native **WebCodecs**, **Mediabunny**, **WebGL2** (`OffscreenCanvas` ROI shaders), **OPFS** streaming (`StreamTarget`), and locally self-hosted **MediaPipe** face detection.

## Key Guarantees

- **100% On-Device Privacy:** All `.wasm` and `.tflite` assets run locally from `public/mediapipe/` with `connect-src 'self'` CSP and offline Service Worker caching.
- **Native Resolution & Rotation:** Preserves exact coded dimensions, aspect ratio, rotation/flip metadata, and copies compatible audio tracks without re-encoding.
- **Memory-Safe Long Videos:** Bounded `VideoEncoder` queue (`encodeQueueSize`), strict `VideoFrame.close()` cleanup, and direct OPFS file streaming.

## Development & Build

```bash
npm install
npm run dev
npm run build
npm run audit:constraints
```
