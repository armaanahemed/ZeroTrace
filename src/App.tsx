import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BlurStyle, ExportProgress, ExportResult, ExportSettings,
  ProcessingMode, Sensitivity, VideoMetadata, WorkerResponse,
} from './types/pipeline';
import { checkBrowserCapabilities } from './utils/capabilities';
import { cleanupStaleOpfsFiles, deleteOpfsFile, getOpfsExportFile } from './utils/opfsCleanup';
import { useWakeLock } from './utils/wakeLock';

const fmtTime = (sec: number) => {
  const s = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  return `${Math.floor(s / 60)}:${(s % 60).toString().padStart(2, '0')}`;
};
const fmtBytes = (b: number) =>
  b < 1048576 ? `${(b / 1024).toFixed(0)} KB` : b < 1073741824 ? `${(b / 1048576).toFixed(1)} MB` : `${(b / 1073741824).toFixed(2)} GB`;
const resLabel = (w: number, h: number) => {
  const m = Math.max(w, h);
  return `${m >= 3800 ? '4K • ' : m >= 1900 ? '1080p • ' : m >= 1200 ? 'HD • ' : ''}${w}×${h}`;
};

export default function App() {
  const caps = useMemo(() => checkBrowserCapabilities(), []);
  const mediapipeBaseUrl = useMemo(() => new URL('./mediapipe/', window.location.href).href, []);

  const workerRef = useRef<Worker | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const scrubTimerRef = useRef<number | null>(null);
  const blurredBmpRef = useRef<ImageBitmap | null>(null);
  const origBmpRef = useRef<ImageBitmap | null>(null);

  const [file, setFile] = useState<File | null>(null);
  const [meta, setMeta] = useState<VideoMetadata | null>(null);
  const [dragging, setDragging] = useState(false);
  const [scrubTime, setScrubTime] = useState(0);
  const [showOrig, setShowOrig] = useState(false);
  const [previewInfo, setPreviewInfo] = useState<{ faces: number; delegate: 'GPU' | 'CPU' | null }>({ faces: 0, delegate: null });
  const [blurStyle, setBlurStyle] = useState<BlurStyle>('transparent');
  const [blurStrength, setBlurStrength] = useState(0.75);
  const [mode, setMode] = useState<ProcessingMode>('turbo');
  const [sensitivity, setSensitivity] = useState<Sensitivity>('standard');
  const [status, setStatus] = useState<'idle' | 'probing' | 'ready' | 'exporting' | 'done'>('idle');
  const [progress, setProgress] = useState<ExportProgress | null>(null);
  const [result, setResult] = useState<ExportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [canShare, setCanShare] = useState(false);

  const settings = useMemo<ExportSettings>(() => ({ blurStyle, blurStrength, mode, sensitivity }), [blurStyle, blurStrength, mode, sensitivity]);
  const settingsRef = useRef(settings); settingsRef.current = settings;
  const fileRef = useRef(file); fileRef.current = file;
  useWakeLock(status === 'exporting');

  const drawPreview = useCallback((orig: boolean) => {
    const c = canvasRef.current, bmp = orig ? origBmpRef.current : blurredBmpRef.current;
    if (!c || !bmp) return;
    c.width = bmp.width; c.height = bmp.height;
    c.getContext('2d')?.drawImage(bmp, 0, 0);
  }, []);

  const clearBitmaps = useCallback(() => {
    blurredBmpRef.current?.close(); blurredBmpRef.current = null;
    origBmpRef.current?.close(); origBmpRef.current = null;
  }, []);

  const sendPreview = useCallback((f: File, ts: number, s: ExportSettings) => {
    workerRef.current?.postMessage({ type: 'PREVIEW_FRAME', file: f, timestamp: ts, settings: s, mediapipeBaseUrl });
  }, [mediapipeBaseUrl]);

  useEffect(() => {
    void cleanupStaleOpfsFiles();
    return () => { if (scrubTimerRef.current !== null) clearTimeout(scrubTimerRef.current); clearBitmaps(); workerRef.current?.terminate(); };
  }, [clearBitmaps]);

  useEffect(() => {
    if (!caps.supported) return;
    const w = new Worker(new URL('./worker/videoPipeline.worker.ts', import.meta.url), { type: 'module' });
    workerRef.current = w;
    w.onmessage = (ev: MessageEvent<WorkerResponse>) => {
      const m = ev.data;
      if (m.type === 'PROBED') {
        setMeta(m.metadata); setStatus('ready');
        const ts = Math.min(0.5, Math.max(0, m.metadata.duration * 0.1));
        setScrubTime(ts);
        if (fileRef.current) sendPreview(fileRef.current, ts, settingsRef.current);
      } else if (m.type === 'PREVIEW_READY') {
        clearBitmaps(); blurredBmpRef.current = m.bitmap; origBmpRef.current = m.originalBitmap;
        setPreviewInfo({ faces: m.facesDetected, delegate: m.delegateUsed });
        drawPreview(false);
      } else if (m.type === 'EXPORT_PROGRESS') setProgress(m.progress);
      else if (m.type === 'EXPORT_DONE') {
        setStatus('done'); setResult(m.result); setProgress(null);
        try { setCanShare(Boolean(navigator.canShare?.({ files: [new File(['x'], m.result.outputFileName, { type: 'video/mp4' })] }))); } catch { setCanShare(false); }
      } else if (m.type === 'EXPORT_CANCELLED') { setStatus('ready'); setProgress(null); }
      else if (m.type === 'ERROR') { setError(m.message); setStatus((p) => (p === 'exporting' ? 'ready' : p)); setProgress(null); }
    };
    w.onerror = (ev) => { setError(ev.message || 'Worker error.'); setStatus('idle'); };
    return () => { w.terminate(); if (workerRef.current === w) workerRef.current = null; };
  }, [caps.supported, clearBitmaps, drawPreview, sendPreview]);

  useEffect(() => {
    if (!file || !meta || status !== 'ready') return;
    if (scrubTimerRef.current !== null) clearTimeout(scrubTimerRef.current);
    scrubTimerRef.current = window.setTimeout(() => sendPreview(file, scrubTime, settings), 50);
  }, [file, meta, scrubTime, settings, status, sendPreview]);

  useEffect(() => { drawPreview(showOrig); }, [showOrig, drawPreview]);

  const loadFile = async (picked: File) => {
    if (!workerRef.current) return;
    if (result?.opfsFileName) await deleteOpfsFile(result.opfsFileName);
    clearBitmaps(); setShowOrig(false); setError(null); setResult(null); setProgress(null); setMeta(null);
    setFile(picked); setStatus('probing');
    workerRef.current.postMessage({ type: 'PROBE_FILE', file: picked });
  };

  const handleSave = async (share: boolean) => {
    if (!result) return;
    try {
      const out = await getOpfsExportFile(result.opfsFileName, result.outputFileName);
      if (share) { await navigator.share({ files: [out], title: result.outputFileName }); return; }
      const url = URL.createObjectURL(out);
      const a = Object.assign(document.createElement('a'), { href: url, download: result.outputFileName });
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (e) { if (!(e instanceof Error && e.name === 'AbortError')) setError(e instanceof Error ? e.message : 'Save failed.'); }
  };

  const busy = status === 'exporting';
  const scrubMax = meta ? Math.max(0.01, meta.duration) : 1;
  const scrubPct = `${Math.min(100, Math.max(0, (scrubTime / scrubMax) * 100))}%`;
  const strengthPct = `${Math.round(((blurStrength - 0.2) / 0.8) * 100)}%`;

  const header = (
    <header className="header">
      <div className="brand">
        <span className="brand-mark" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" /><circle cx="12" cy="11" r="3" />
          </svg>
        </span>
        <h1 className="brand-title">ZeroTrace</h1>
      </div>
      <span className="privacy-badge"><span className="privacy-dot" />On-Device • Offline</span>
    </header>
  );

  if (!caps.supported) {
    return (
      <main className="app-shell">
        {header}
        <div className="error-box"><strong>Unsupported Browser</strong><p>Missing: {caps.missing.join(', ')}. Use Chrome/Edge or Safari 16.4+ over HTTPS/localhost.</p></div>
      </main>
    );
  }

  return (
    <main className="app-shell">
      {header}
      {error && <div className="error-box">{error}</div>}

      {!file ? (
        <div className={`dropzone ${dragging ? 'dragging' : ''}`}
          onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => { e.preventDefault(); setDragging(false); if (e.dataTransfer.files?.[0]) void loadFile(e.dataTransfer.files[0]); }}>
          <p className="dropzone-title">Blur faces locally at native resolution</p>
          <p className="dropzone-sub">Zero uploads. Hardware WebCodecs &amp; WebGL2 processing for MP4, MOV, WebM.</p>
          <label className="primary-btn picker-btn">
            <input className="picker-input" type="file" accept="video/*,.mp4,.mov,.m4v,.webm" onChange={(e) => e.target.files?.[0] && void loadFile(e.target.files[0])} />
            Select Video
          </label>
        </div>
      ) : (
        <div className="file-bar">
          <div className="file-info">
            <div className="file-name">{file.name}</div>
            <div className="meta-row">
              {status === 'probing' ? <span className="chip accent">Inspecting metadata…</span> : meta && (
                <>
                  <span className="chip accent">{resLabel(meta.displayWidth, meta.displayHeight)}</span>
                  <span className="chip">{meta.fps.toFixed(1)} fps</span>
                  <span className="chip">{fmtTime(meta.duration)}</span>
                  {meta.rotation !== 0 && <span className="chip">Rot {meta.rotation}°</span>}
                  <span className="chip">{meta.hasAudio ? (meta.audioPassthrough ? `Audio (${meta.audioCodec})` : 'Video Only') : 'No Audio'}</span>
                </>
              )}
            </div>
          </div>
          <label className={`change-btn ${busy ? 'disabled' : ''}`}>
            <input className="picker-input" type="file" accept="video/*,.mp4,.mov,.m4v,.webm" disabled={busy} onChange={(e) => e.target.files?.[0] && void loadFile(e.target.files[0])} />
            Change Video
          </label>
        </div>
      )}

      {meta && (
        <section className="card">
          <div className="preview-stage" style={{ aspectRatio: `${meta.displayWidth} / ${meta.displayHeight}` }}>
            <canvas ref={canvasRef} className="preview-canvas" />
            {showOrig && <div className="compare-badge">Original</div>}
            <div className="preview-overlay">{previewInfo.faces} face{previewInfo.faces === 1 ? '' : 's'}{previewInfo.delegate ? ` · ${previewInfo.delegate}` : ''}</div>
          </div>
          <div className="control-group">
            <div className="row-label">
              <span>Preview <strong className="row-value">{fmtTime(scrubTime)} / {fmtTime(meta.duration)}</strong></span>
              <button type="button" className={`compare-btn ${showOrig ? 'holding' : ''}`} disabled={busy}
                onPointerDown={() => setShowOrig(true)} onPointerUp={() => setShowOrig(false)}
                onPointerCancel={() => setShowOrig(false)} onPointerLeave={() => setShowOrig(false)}>Hold to Compare</button>
            </div>
            <input type="range" min={0} max={scrubMax} step={0.05} value={scrubTime} style={{ '--pct': scrubPct } as React.CSSProperties} disabled={busy} onChange={(e) => setScrubTime(Number(e.target.value))} />
          </div>
        </section>
      )}

      {meta && (
        <section className="card">
          <div className="control-group">
            <span className="control-title">Blur Style</span>
            <div className="segmented">
              <button type="button" className={`seg-btn ${blurStyle === 'transparent' ? 'active' : ''}`} disabled={busy} onClick={() => setBlurStyle('transparent')}>Transparent Blur</button>
              <button type="button" className={`seg-btn ${blurStyle === 'black' ? 'active' : ''}`} disabled={busy} onClick={() => setBlurStyle('black')}>Square Black</button>
            </div>
          </div>
          {blurStyle === 'transparent' && (
            <div className="control-group">
              <div className="row-label"><span>Blur Strength</span><span className="row-value">{Math.round(blurStrength * 100)}%</span></div>
              <input type="range" min={0.2} max={1} step={0.05} value={blurStrength} style={{ '--pct': strengthPct } as React.CSSProperties} disabled={busy} onChange={(e) => setBlurStrength(Number(e.target.value))} />
            </div>
          )}
          <div className="dual-row">
            <div className="control-group">
              <span className="control-title">Tracking</span>
              <div className="segmented">
                <button type="button" className={`seg-btn ${mode === 'turbo' ? 'active' : ''}`} disabled={busy} onClick={() => setMode('turbo')}>Smart Fast</button>
                <button type="button" className={`seg-btn ${mode === 'precision' ? 'active' : ''}`} disabled={busy} onClick={() => setMode('precision')}>Every Frame</button>
              </div>
            </div>
            <div className="control-group">
              <span className="control-title">Sensitivity</span>
              <div className="segmented">
                <button type="button" className={`seg-btn ${sensitivity === 'standard' ? 'active' : ''}`} disabled={busy} onClick={() => setSensitivity('standard')}>Standard</button>
                <button type="button" className={`seg-btn ${sensitivity === 'high' ? 'active' : ''}`} disabled={busy} onClick={() => setSensitivity('high')}>High</button>
              </div>
            </div>
          </div>
        </section>
      )}

      {meta && status !== 'done' && (
        <section className="card">
          {busy && progress ? (
            <>
              <div className="row-label"><span>Exporting…</span><span className="row-value">{progress.percent.toFixed(1)}%</span></div>
              <div className="progress-bar"><div className="progress-fill" style={{ width: `${Math.min(100, progress.percent)}%` }} /></div>
              <div className="stats-grid">
                <div className="stat-box"><div className="stat-val">{progress.speedMultiplier.toFixed(2)}×</div><div className="stat-lbl">Realtime</div></div>
                <div className="stat-box"><div className="stat-val">{progress.fps.toFixed(1)}</div><div className="stat-lbl">FPS</div></div>
                <div className="stat-box"><div className="stat-val">{fmtTime(progress.etaSeconds)}</div><div className="stat-lbl">ETA</div></div>
                <div className="stat-box"><div className="stat-val">{progress.facesDetected}</div><div className="stat-lbl">Faces</div></div>
              </div>
              <button type="button" className="outline-btn" onClick={() => workerRef.current?.postMessage({ type: 'CANCEL_EXPORT' })}>Cancel</button>
            </>
          ) : (
            <button type="button" className="primary-btn" disabled={status !== 'ready'} onClick={() => {
              if (!file || !workerRef.current) return;
              setError(null); setResult(null); setProgress(null); setStatus('exporting');
              workerRef.current.postMessage({ type: 'START_EXPORT', file, settings, mediapipeBaseUrl });
            }}>Blur &amp; Export Video</button>
          )}
        </section>
      )}

      {result && status === 'done' && (
        <section className="card">
          <div className="row-label"><span>Export Complete</span><span className="row-value">{fmtBytes(result.byteSize)}</span></div>
          <div className="meta-row">
            <span className="chip accent">{result.codecUsed}</span>
            <span className="chip">{result.averageFps.toFixed(1)} fps</span>
            <span className="chip">{(result.durationSeconds / Math.max(0.01, result.elapsedSeconds)).toFixed(2)}× realtime</span>
            <span className="chip">{result.audioPassthrough ? 'Audio Copied' : 'Video Only'}</span>
          </div>
          <div className="actions-row">
            <button type="button" className="primary-btn" onClick={() => void handleSave(false)}>Save Video</button>
            {canShare && <button type="button" className="outline-btn" onClick={() => void handleSave(true)}>Share</button>}
          </div>
          <button type="button" className="outline-btn" onClick={async () => { await deleteOpfsFile(result.opfsFileName); setResult(null); setStatus(meta ? 'ready' : 'idle'); }}>
            Clear Temp &amp; Edit Settings
          </button>
        </section>
      )}
    </main>
  );
}
