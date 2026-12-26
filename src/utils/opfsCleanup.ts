const PREFIX = 'zerotrace-export-';

type IterableDir = FileSystemDirectoryHandle & { keys(): AsyncIterableIterator<string> };

export async function cleanupStaleOpfsFiles(): Promise<void> {
  if (!navigator.storage?.getDirectory) return;
  try {
    const root = (await navigator.storage.getDirectory()) as IterableDir;
    for await (const name of root.keys()) {
      if (name.startsWith(PREFIX)) await root.removeEntry(name).catch(() => undefined);
    }
  } catch { /* ignore restricted storage contexts */ }
}

export async function deleteOpfsFile(fileName: string): Promise<void> {
  if (!fileName || !navigator.storage?.getDirectory) return;
  await navigator.storage.getDirectory().then((r) => r.removeEntry(fileName)).catch(() => undefined);
}

export async function getOpfsExportFile(opfsFileName: string, downloadName: string): Promise<File> {
  const root = await navigator.storage.getDirectory();
  const raw = await (await root.getFileHandle(opfsFileName)).getFile();
  return new File([raw], downloadName, { type: 'video/mp4' });
}
