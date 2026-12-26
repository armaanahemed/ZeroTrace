export interface SelectedEncoderConfig {
  codec: string;
  hardwareAcceleration: HardwareAcceleration;
  bitrate: number;
  width: number;
  height: number;
  framerate: number;
}

function getCandidateCodecs(width: number, height: number, fps: number): string[] {
  const px = width * height;
  const pxPerSec = px * Math.max(30, fps);
  if (px > 2048 * 1088 || pxPerSec > 130_000_000) {
    return ['avc1.640034', 'avc1.640033', 'avc1.4d0033', 'avc1.420033', 'hvc1.1.6.L153.B0', 'vp09.00.51.08'];
  }
  if (px > 1280 * 720 || pxPerSec > 35_000_000) {
    return ['avc1.64002a', 'avc1.640028', 'avc1.4d0028', 'avc1.420028', 'avc1.640033', 'hvc1.1.6.L123.B0'];
  }
  return ['avc1.64001f', 'avc1.4d001f', 'avc1.42001f', 'avc1.640028', 'avc1.64002a', 'hvc1.1.6.L93.B0'];
}

export async function probeVideoEncoderConfig(
  width: number,
  height: number,
  fps: number,
  sourceBitrate?: number,
): Promise<SelectedEncoderConfig> {
  const px = width * height;
  const framerate = Math.max(1, Math.min(120, Math.round(fps || 30)));
  const minRate = px > 2048 * 1088 ? 14_000_000 : px > 1280 * 720 ? 6_000_000 : 2_500_000;
  const target =
    sourceBitrate && Number.isFinite(sourceBitrate) && sourceBitrate > 250_000
      ? Math.round(sourceBitrate * 1.1)
      : Math.round(px * framerate * 0.11);
  const bitrate = Math.max(minRate, Math.min(60_000_000, target));

  for (const hardwareAcceleration of ['prefer-hardware', 'no-preference', 'prefer-software'] as HardwareAcceleration[]) {
    for (const codec of getCandidateCodecs(width, height, framerate)) {
      try {
        const res = await VideoEncoder.isConfigSupported({
          codec, width, height, bitrate, framerate, hardwareAcceleration, latencyMode: 'quality',
        });
        if (res.supported && res.config) {
          return {
            codec: res.config.codec,
            hardwareAcceleration,
            bitrate: res.config.bitrate ?? bitrate,
            width,
            height,
            framerate,
          };
        }
      } catch { /* try next codec */ }
    }
  }
  throw new Error(`No supported VideoEncoder config for ${width}x${height} @ ${framerate}fps.`);
}
