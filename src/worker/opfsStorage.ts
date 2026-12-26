export interface OpfsOutputSession {
  fileName: string;
  writable: WritableStream<unknown>;
  finalizeSize(): Promise<number>;
  abortAndDelete(): Promise<void>;
}

export async function createOpfsOutputSession(): Promise<OpfsOutputSession> {
  const root = await navigator.storage.getDirectory();
  const fileName = `zerotrace-export-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp4`;
  const handle = await root.getFileHandle(fileName, { create: true });

  if (typeof handle.createSyncAccessHandle === 'function') {
    const sync = await handle.createSyncAccessHandle();
    let cursor = 0, closed = false;
    const closeSync = () => {
      if (closed) return;
      closed = true;
      try { sync.flush(); } catch { /* ignore */ }
      try { sync.close(); } catch { /* ignore */ }
    };

    const writable = new WritableStream<unknown>({
      write(chunk) {
        if (closed) throw new Error('OPFS SyncAccessHandle closed');
        if (chunk instanceof Uint8Array) { cursor += sync.write(chunk, { at: cursor }); return; }
        const c = chunk as { type?: string; position?: number; data?: Uint8Array };
        if (c?.type === 'truncate' && typeof c.position === 'number') { sync.truncate(c.position); return; }
        if (c?.data instanceof Uint8Array) {
          const offset = typeof c.position === 'number' ? c.position : cursor;
          cursor = offset + sync.write(c.data, { at: offset });
          return;
        }
        throw new Error('Unsupported chunk for OPFS SyncAccessHandle');
      },
      close: closeSync,
      abort: closeSync,
    });

    return {
      fileName,
      writable,
      async finalizeSize() { closeSync(); return (await handle.getFile()).size; },
      async abortAndDelete() { closeSync(); await root.removeEntry(fileName).catch(() => undefined); },
    };
  }

  const fsWritable = await handle.createWritable();
  return {
    fileName,
    writable: fsWritable as unknown as WritableStream<unknown>,
    async finalizeSize() { return (await handle.getFile()).size; },
    async abortAndDelete() {
      await fsWritable.abort().catch(() => undefined);
      await root.removeEntry(fileName).catch(() => undefined);
    },
  };
}
