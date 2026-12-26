export type BlurStyle = 'transparent' | 'black';
export type ProcessingMode = 'turbo' | 'precision';
export type Sensitivity = 'standard' | 'high';

export interface ExportSettings {
  blurStyle: BlurStyle;
  blurStrength: number; // 0.2 .. 1.0
  mode: ProcessingMode;
  sensitivity: Sensitivity;
}

export interface VideoMetadata {
  fileName: string;
  fileSize: number;
  codedWidth: number;
  codedHeight: number;
  displayWidth: number;
  displayHeight: number;
  rotation: 0 | 90 | 180 | 270;
  flip: boolean;
  fps: number;
  duration: number;
  hasAudio: boolean;
  audioCodec: string | null;
  audioPassthrough: boolean;
}

export interface ExportProgress {
  processedFrames: number;
  totalFrames: number;
  percent: number;
  fps: number;
  speedMultiplier: number;
  etaSeconds: number;
  facesDetected: number;
}

export interface ExportResult {
  opfsFileName: string;
  outputFileName: string;
  durationSeconds: number;
  elapsedSeconds: number;
  averageFps: number;
  codecUsed: string;
  audioPassthrough: boolean;
  byteSize: number;
}

export type WorkerRequest =
  | { type: 'PROBE_FILE'; file: File }
  | { type: 'PREVIEW_FRAME'; file: File; timestamp: number; settings: ExportSettings; mediapipeBaseUrl: string }
  | { type: 'START_EXPORT'; file: File; settings: ExportSettings; mediapipeBaseUrl: string }
  | { type: 'CANCEL_EXPORT' };

export type WorkerResponse =
  | { type: 'PROBED'; metadata: VideoMetadata }
  | { type: 'PREVIEW_READY'; bitmap: ImageBitmap; originalBitmap: ImageBitmap; facesDetected: number; delegateUsed: 'GPU' | 'CPU' }
  | { type: 'EXPORT_PROGRESS'; progress: ExportProgress }
  | { type: 'EXPORT_DONE'; result: ExportResult }
  | { type: 'EXPORT_CANCELLED' }
  | { type: 'ERROR'; message: string };
