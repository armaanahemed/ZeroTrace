/// <reference lib="webworker" />

import {
  ALL_FORMATS,
  BlobSource,
  EncodedAudioPacketSource,
  EncodedPacket,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  Mp4OutputFormat,
  Output,
  StreamTarget,
  VideoSampleSink,
  type AudioCodec,
  type InputVideoTrack,
  type StreamTargetChunk,
  type VideoCodec,
} from 'mediabunny';
import type { ExportSettings, VideoMetadata, WorkerRequest, WorkerResponse } from '../types/pipeline';
import { probeVideoEncoderConfig } from './codecProbe';
import { LocalFaceTracker } from './faceTracker';
import { createOpfsOutputSession, type OpfsOutputSession } from './opfsStorage';
import { WebGLBlurRenderer, type NormalizedBox } from './webglBlurRenderer';

const scope = self as unknown as DedicatedWorkerGlobalScope;
const post = (msg: WorkerResponse, xfer?: Transferable[]) =>
  xfer?.length ? scope.postMessage(msg, xfer) : scope.postMessage(msg);

const proxyDims = (dw: number, dh: number) => {
  const s = Math.min(1, 640 / Math.max(dw, dh));
  const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
  return { pw: even(dw * s), ph: even(dh * s) };
};

const toMbCodec = (c: string): VideoCodec =>
  c.startsWith('hvc1') || c.startsWith('hev1') ? 'hevc' : c.startsWith('vp09') || c.startsWith('vp9') ? 'vp9' : 'avc';

function resolveFps(fpsM: { bestGuessFrameRate: number; averageFrameRate: number; frameRateIsConstant: boolean }): number {
  const guess = fpsM.bestGuessFrameRate, avg = fpsM.averageFrameRate;
  if (avg > 1 && (!Number.isFinite(guess) || guess <= 0 || (!fpsM.frameRateIsConstant && guess > avg * 1.35))) return avg;
  return guess > 0 ? guess : avg > 0 ? avg : 30;
}

async function pickDecoderAccel(vt: InputVideoTrack): Promise<HardwareAcceleration> {
  const cfg = await vt.getDecoderConfig();
  if (cfg) {
    for (const accel of ['prefer-hardware', 'no-preference', 'prefer-software'] as HardwareAcceleration[]) {
      try {
        if ((await VideoDecoder.isConfigSupported({ ...cfg, hardwareAcceleration: accel })).supported) return accel;
      } catch { /* try next */ }
    }
  }
  return 'no-preference';
}

function waitEncoderSlot(encoder: VideoEncoder): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; encoder.removeEventListener('dequeue', finish); resolve(); } };
    encoder.addEventListener('dequeue', finish);
    setTimeout(finish, 12);
  });
}

let cached: { file: File; input: Input; vt: InputVideoTrack; sink: VideoSampleSink; accel: HardwareAcceleration; meta: VideoMetadata } | null = null;
let previewGl: WebGLBlurRenderer | null = null;
let previewKey = '';
const tracker = new LocalFaceTracker();
let isExporting = false;
let exportCancelled = false;
let pendingPreview: Extract<WorkerRequest, { type: 'PREVIEW_FRAME' }> | null = null;
let previewBusy = false;

async function ensureProbed(file: File) {
  if (cached?.file === file) return cached;
  cached?.input.dispose();
  cached = null;

  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  const vt = await input.getPrimaryVideoTrack();
  if (!vt || !(await vt.canDecode())) {
    input.dispose();
    throw new Error(!vt ? 'No video track found.' : 'Browser WebCodecs cannot decode this codec.');
  }

  const [codedWidth, codedHeight, displayWidth, displayHeight, rotation, flip, duration, fpsM, audioTrack, accel] =
    await Promise.all([
      vt.getCodedWidth(), vt.getCodedHeight(), vt.getDisplayWidth(), vt.getDisplayHeight(),
      vt.getRotation(), vt.getFlip(), vt.computeDuration(),
      vt.computeFrameRateMetrics({ targetPacketCount: 120 }), input.getPrimaryAudioTrack(), pickDecoderAccel(vt),
    ]);

  const audioCodec = audioTrack ? await audioTrack.getCodec() : null;
  const audioPassthrough = Boolean(audioCodec && new Mp4OutputFormat({ fastStart: false }).getSupportedAudioCodecs().includes(audioCodec));
  const meta: VideoMetadata = {
    fileName: file.name, fileSize: file.size, codedWidth, codedHeight, displayWidth, displayHeight,
    rotation, flip, fps: resolveFps(fpsM), duration, hasAudio: Boolean(audioTrack), audioCodec, audioPassthrough,
  };
  cached = { file, input, vt, sink: new VideoSampleSink(vt, { hardwareAcceleration: accel }), accel, meta };
  return cached;
}

async function processPreviewQueue(): Promise<void> {
  if (previewBusy || isExporting) return;
  previewBusy = true;
  try {
    while (pendingPreview && !isExporting) {
      const req = pendingPreview;
      pendingPreview = null;
      const entry = await ensureProbed(req.file);
      const { meta } = entry;
      const { pw, ph } = proxyDims(meta.displayWidth, meta.displayHeight);
      const key = `${meta.codedWidth}x${meta.codedHeight}:${pw}x${ph}`;
      if (!previewGl || previewKey !== key) {
        previewGl?.dispose();
        previewGl = new WebGLBlurRenderer(meta.codedWidth, meta.codedHeight, pw, ph);
        previewKey = key;
      }

      await tracker.init(req.settings.sensitivity, req.mediapipeBaseUrl, 'IMAGE');
      tracker.resetTracks();

      let sample = await entry.sink.getSample(req.timestamp).catch(async (err) => {
        if (entry.accel !== 'prefer-hardware') throw err;
        entry.accel = 'no-preference';
        entry.sink = new VideoSampleSink(entry.vt, { hardwareAcceleration: 'no-preference' });
        return entry.sink.getSample(req.timestamp);
      });
      if (!sample) continue;
      try {
        const frame = sample.toVideoFrame();
        try {
          previewGl.uploadFrame(frame);
          const proxyImg = previewGl.extractUprightProxy(meta.rotation, meta.flip);
          const boxes = await tracker.detectSingleFrame(proxyImg, pw, ph, meta.rotation, meta.flip);

          previewGl.renderFrame([], req.settings.blurStyle, req.settings.blurStrength);
          const originalBitmap = previewGl.captureUprightPreviewBitmap(meta.rotation, meta.flip, meta.displayWidth, meta.displayHeight);
          previewGl.renderFrame(boxes, req.settings.blurStyle, req.settings.blurStrength);
          const bitmap = previewGl.captureUprightPreviewBitmap(meta.rotation, meta.flip, meta.displayWidth, meta.displayHeight);

          post({ type: 'PREVIEW_READY', bitmap, originalBitmap, facesDetected: boxes.length, delegateUsed: tracker.getDelegate() }, [bitmap, originalBitmap]);
        } finally { frame.close(); }
      } finally { sample.close(); }
    }
  } catch (err) {
    post({ type: 'ERROR', message: err instanceof Error ? err.message : 'Preview failed.' });
  } finally {
    previewBusy = false;
  }
}

async function runExport(file: File, settings: ExportSettings, mediapipeBaseUrl: string): Promise<void> {
  isExporting = true;
  exportCancelled = false;
  pendingPreview = null;
  previewGl?.dispose();
  previewGl = null;
  previewKey = '';

  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  let gl: WebGLBlurRenderer | null = null;
  let opfs: OpfsOutputSession | null = null;
  let output: Output<Mp4OutputFormat, StreamTarget> | null = null;
  let encoder: VideoEncoder | null = null;

  try {
    const vt = await input.getPrimaryVideoTrack();
    if (!vt) throw new Error('No video track found.');
    const [codedWidth, codedHeight, displayWidth, displayHeight, rotation, flip, duration, fpsM, stats, audioTrack, decAccel] =
      await Promise.all([
        vt.getCodedWidth(), vt.getCodedHeight(), vt.getDisplayWidth(), vt.getDisplayHeight(),
        vt.getRotation(), vt.getFlip(), vt.computeDuration(),
        vt.computeFrameRateMetrics({ targetPacketCount: 150 }), vt.computePacketStats(150), input.getPrimaryAudioTrack(), pickDecoderAccel(vt),
      ]);

    const fps = resolveFps(fpsM);
    const totalFrames = Math.max(1, Math.round(duration * fps));
    const { pw, ph } = proxyDims(displayWidth, displayHeight);
    const encConfig = await probeVideoEncoderConfig(codedWidth, codedHeight, fps, stats.averageBitrate);

    await tracker.init(settings.sensitivity, mediapipeBaseUrl, 'VIDEO');
    tracker.resetTracks();
    gl = new WebGLBlurRenderer(codedWidth, codedHeight, pw, ph);
    opfs = await createOpfsOutputSession();

    const format = new Mp4OutputFormat({ fastStart: false });
    output = new Output({
      format,
      target: new StreamTarget(opfs.writable as WritableStream<StreamTargetChunk>, { chunked: true, chunkSize: 4 * 1024 * 1024 }),
    });

    const videoSource = new EncodedVideoPacketSource(toMbCodec(encConfig.codec));
    output.addVideoTrack(videoSource, { rotation, flip, frameRate: fps });

    let audioSource: EncodedAudioPacketSource | null = null;
    let audioIter: AsyncGenerator<EncodedPacket, void, unknown> | null = null;
    let nextAudio: IteratorResult<EncodedPacket, void> | null = null;
    let audioCfg: AudioDecoderConfig | null = null;
    let audioSent = false;

    if (audioTrack) {
      const ac = await audioTrack.getCodec();
      if (ac && format.getSupportedAudioCodecs().includes(ac)) {
        audioCfg = await audioTrack.getDecoderConfig();
        audioSource = new EncodedAudioPacketSource(ac as AudioCodec);
        output.addAudioTrack(audioSource);
        audioIter = new EncodedPacketSink(audioTrack).packets();
        nextAudio = await audioIter.next();
      }
    }

    await output.start();

    let muxPending = 0, muxError: Error | null = null, muxChain = Promise.resolve(), videoSent = false;
    encoder = new VideoEncoder({
      output(chunk, meta) {
        muxPending += 1;
        const pkt = EncodedPacket.fromEncodedChunk(chunk);
        const addMeta = !videoSent && meta?.decoderConfig ? meta : undefined;
        if (addMeta) videoSent = true;
        muxChain = muxChain.then(() => videoSource.add(pkt, addMeta))
          .catch((e) => { if (!muxError) muxError = e instanceof Error ? e : new Error(String(e)); })
          .finally(() => { muxPending -= 1; });
      },
      error(e) { if (!muxError) muxError = e; },
    });

    encoder.configure({
      codec: encConfig.codec, width: codedWidth, height: codedHeight,
      bitrate: encConfig.bitrate, framerate: encConfig.framerate,
      hardwareAcceleration: encConfig.hardwareAcceleration, latencyMode: 'quality',
    });

    const videoSink = new VideoSampleSink(vt, { hardwareAcceleration: decAccel });
    const startMs = performance.now(), keyInterval = Math.max(15, Math.round(fps * 2)), defaultDurUs = Math.max(1, Math.round(1_000_000 / fps));
    let lastProgressMs = 0, sinceDetect = 0, processed = 0, lastTsUs = -1;

    const pumpAudio = async (limitSec: number) => {
      if (!audioSource || !audioIter || !nextAudio) return;
      while (!nextAudio.done && nextAudio.value.timestamp <= limitSec) {
        await audioSource.add(nextAudio.value, !audioSent && audioCfg ? ((audioSent = true), { decoderConfig: audioCfg }) : undefined);
        nextAudio = await audioIter.next();
      }
    };

    for await (const sample of videoSink.samples()) {
      if (exportCancelled || muxError) { sample.close(); if (muxError) throw muxError; break; }
      while (!exportCancelled && !muxError && (encoder.encodeQueueSize >= 3 || muxPending >= 4)) {
        await waitEncoderSlot(encoder);
      }
      if (exportCancelled || muxError) { sample.close(); if (muxError) throw muxError; break; }

      const raw = sample.toVideoFrame();
      let boxes: NormalizedBox[] = [];
      try {
        gl.uploadFrame(raw);
        const stride = settings.mode === 'precision' ? 1 : tracker.getRecommendedStride(fps);
        if (processed === 0 || sinceDetect >= stride) {
          sinceDetect = 1;
          boxes = await tracker.detectAndUpdate(gl.extractUprightProxy(rotation, flip), pw, ph, rotation, flip, sample.timestamp, raw.timestamp, fps);
        } else {
          sinceDetect += 1;
          boxes = tracker.coastTracks(sample.timestamp);
        }

        const canvas = gl.renderFrame(boxes, settings.blurStyle, settings.blurStrength);
        const tsUs = Math.max(lastTsUs + 1, Math.round(raw.timestamp));
        lastTsUs = tsUs;
        const outFrame = new VideoFrame(canvas, { timestamp: tsUs, duration: raw.duration && raw.duration > 0 ? Math.round(raw.duration) : defaultDurUs });
        try { encoder.encode(outFrame, { keyFrame: processed % keyInterval === 0 }); } finally { outFrame.close(); }
      } finally { raw.close(); sample.close(); }

      await pumpAudio(sample.timestamp + 0.5);
      processed += 1;

      const now = performance.now();
      if (now - lastProgressMs >= 150) {
        lastProgressMs = now;
        const elapsed = Math.max(0.001, (now - startMs) / 1000);
        const curFps = processed / elapsed;
        post({
          type: 'EXPORT_PROGRESS',
          progress: {
            processedFrames: processed, totalFrames,
            percent: Math.min(99.5, duration > 0 ? (sample.timestamp / duration) * 100 : (processed / totalFrames) * 100),
            fps: curFps, speedMultiplier: curFps / fps,
            etaSeconds: curFps > 0 ? Math.max(0, totalFrames - processed) / curFps : 0,
            facesDetected: boxes.length,
          },
        });
      }
    }

    if (exportCancelled) {
      if (encoder.state !== 'closed') encoder.close();
      await output.cancel().catch(() => undefined);
      await opfs.abortAndDelete();
      post({ type: 'EXPORT_CANCELLED' });
      return;
    }

    await encoder.flush();
    encoder.close();
    encoder = null;
    await muxChain;
    if (muxError) throw muxError;
    videoSource.close();
    if (audioSource) { await pumpAudio(Infinity); audioSource.close(); }
    await output.finalize();

    const byteSize = await opfs.finalizeSize();
    const elapsedSeconds = Math.max(0.01, (performance.now() - startMs) / 1000);
    const stem = file.name.replace(/\.[^/.]+$/, '') || 'video';
    post({
      type: 'EXPORT_DONE',
      result: {
        opfsFileName: opfs.fileName, outputFileName: `${stem}-blurred.mp4`,
        durationSeconds: duration, elapsedSeconds, averageFps: processed / elapsedSeconds,
        codecUsed: encConfig.codec, audioPassthrough: Boolean(audioSource), byteSize,
      },
    });
  } catch (err) {
    try { if (encoder && encoder.state !== 'closed') encoder.close(); } catch { /* ignore */ }
    if (output && output.state !== 'finalized' && output.state !== 'canceled') await output.cancel().catch(() => undefined);
    await opfs?.abortAndDelete();
    post({ type: 'ERROR', message: err instanceof Error ? err.message : 'Export failed.' });
  } finally {
    gl?.dispose();
    input.dispose();
    isExporting = false;
  }
}

scope.onmessage = async (ev: MessageEvent<WorkerRequest>) => {
  const req = ev.data;
  if (req.type === 'PROBE_FILE') {
    ensureProbed(req.file).then(({ meta }) => post({ type: 'PROBED', metadata: meta }))
      .catch((e) => post({ type: 'ERROR', message: e instanceof Error ? e.message : 'Inspect failed.' }));
  } else if (req.type === 'PREVIEW_FRAME') {
    pendingPreview = req;
    void processPreviewQueue();
  } else if (req.type === 'START_EXPORT' && !isExporting) {
    void runExport(req.file, req.settings, req.mediapipeBaseUrl);
  } else if (req.type === 'CANCEL_EXPORT') {
    exportCancelled = true;
  }
};
