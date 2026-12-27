interface TauriInternals {
  invoke<T = unknown>(
    cmd: string,
    payload?: unknown,
    options?: { headers?: Record<string, string> },
  ): Promise<T>;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternals;
  }
}

export interface SaveExportFileOptions {
  readonly fileName: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
  readonly filterName: string;
  readonly extensions: readonly string[];
}

export interface SaveExportFileResult {
  /** False when the user cancelled the native Save As dialog. */
  readonly saved: boolean;
  /** Full filesystem path returned in Tauri desktop builds, or undefined in browser downloads. */
  readonly savedPath?: string;
}

export function isTauriDesktop(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.__TAURI_INTERNALS__?.invoke === 'function'
  );
}

/**
 * Saves an exported file:
 * - In Tauri desktop builds, opens a native OS Save As dialog via the `save_export_file`
 *   command and writes raw bytes directly to the chosen path.
 * - In standard web browsers (e.g. GitHub Pages), triggers a normal Blob file download.
 */
export async function saveExportFile(
  options: SaveExportFileOptions,
): Promise<SaveExportFileResult> {
  const tauriInvoke =
    typeof window !== 'undefined' ? window.__TAURI_INTERNALS__?.invoke : undefined;

  if (typeof tauriInvoke === 'function') {
    const savedPath = await tauriInvoke<string | null>('save_export_file', options.bytes, {
      headers: {
        'x-file-name': encodeURIComponent(options.fileName),
        'x-filter-name': encodeURIComponent(options.filterName),
        'x-filter-extensions': options.extensions.join(','),
      },
    });
    if (!savedPath) {
      return { saved: false };
    }
    return { saved: true, savedPath };
  }

  const blob = new Blob([options.bytes.slice().buffer], { type: options.mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = options.fileName;
  a.click();
  URL.revokeObjectURL(url);
  return { saved: true };
}
