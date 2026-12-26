export interface CapabilityReport {
  supported: boolean;
  missing: string[];
}

export function checkBrowserCapabilities(): CapabilityReport {
  const missing: string[] = [];
  if (typeof VideoDecoder === 'undefined') missing.push('WebCodecs VideoDecoder');
  if (typeof VideoEncoder === 'undefined') missing.push('WebCodecs VideoEncoder');
  if (typeof VideoFrame === 'undefined') missing.push('WebCodecs VideoFrame');
  if (typeof Worker === 'undefined') missing.push('Web Workers');

  if (typeof OffscreenCanvas === 'undefined') {
    missing.push('OffscreenCanvas');
  } else if (!new OffscreenCanvas(2, 2).getContext('webgl2')) {
    missing.push('WebGL2 on OffscreenCanvas');
  }

  if (!navigator.storage?.getDirectory) missing.push('Origin Private File System (OPFS)');
  return { supported: missing.length === 0, missing };
}
