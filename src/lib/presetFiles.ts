interface MigSockAndroidBridge {
  isLocalApk?: () => boolean;
  saveFile?: (filename: string, content: string, mimeType: string) => string;
  saveFileToFolder?: (
    filename: string,
    content: string,
    mimeType: string,
    folder: string
  ) => string;
}

export type PresetSaveFolder = 'migsock' | 'set';

export interface SaveFileResult {
  ok: boolean;
  savedToAndroid?: boolean;
  location?: string;
  folder?: PresetSaveFolder;
}

export function exportPresetFile(
  filename: string,
  content: string,
  mimeType = 'application/json',
  folder: PresetSaveFolder = 'migsock'
): SaveFileResult {
  const safeFilename = filename.trim() || 'preset.json';
  const safeFolder: PresetSaveFolder = folder === 'set' ? 'set' : 'migsock';
  const bridge = (window as unknown as { MigSockAndroidBridge?: MigSockAndroidBridge })
    .MigSockAndroidBridge;
  if (bridge?.saveFileToFolder || bridge?.saveFile) {
    try {
      const raw = bridge.saveFileToFolder
        ? bridge.saveFileToFolder(safeFilename, content, mimeType, safeFolder)
        : bridge.saveFile!(safeFilename, content, mimeType);
      const parsed = JSON.parse(raw) as { ok?: boolean; location?: string; error?: string };
      if (parsed.ok) {
        return {
          ok: true,
          savedToAndroid: true,
          location: parsed.location || `Download/${safeFolder}/${safeFilename}`,
          folder: safeFolder,
        };
      }
    } catch {
      // fall back to browser blob download
    }
  }

  try {
    // Force octet-stream on Web so Chrome/Android/desktop always downloads instead of previewing inline
    const blob = new Blob([content], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = safeFilename;
    a.rel = 'noopener';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      try {
        document.body.removeChild(a);
      } catch {
        // ignore
      }
      URL.revokeObjectURL(url);
    }, 30_000);
    return { ok: true, savedToAndroid: false, folder: safeFolder };
  } catch {
    return { ok: false, folder: safeFolder };
  }
}

export function readStoredPresetMap<T>(storageKey: string): Record<string, T> {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, T>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function writeStoredPreset<T>(storageKey: string, name: string, value: T): void {
  const store = readStoredPresetMap<T>(storageKey);
  store[name] = value;
  window.localStorage.setItem(storageKey, JSON.stringify(store));
}

export function deleteStoredPreset(storageKey: string, name: string): void {
  const store = readStoredPresetMap<unknown>(storageKey);
  delete store[name];
  window.localStorage.setItem(storageKey, JSON.stringify(store));
}
