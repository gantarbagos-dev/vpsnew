import React, { useEffect, useState } from 'react';
import { Download, Loader2, Smartphone } from 'lucide-react';
import type { UiThemeTokens } from '../lib/themes';
import { isApkLocalMode } from '../lib/localRuntime';

interface ApkDownloadButtonProps {
  theme: UiThemeTokens;
  fullWidth?: boolean;
}

interface PackageStatus {
  apkReady: boolean;
  apkSizeBytes: number;
  zipReady: boolean;
  zipSizeBytes: number;
}

function formatMb(bytes: number): string {
  if (!bytes) return '';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const ApkDownloadButton: React.FC<ApkDownloadButtonProps> = ({
  theme,
  fullWidth = false,
}) => {
  const [pkg, setPkg] = useState<PackageStatus | null>(null);
  const inLocalApk = isApkLocalMode();

  useEffect(() => {
    if (inLocalApk) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const check = async () => {
      try {
        const res = await fetch('/api/app-packages');
        if (!res.ok) return;
        const data = (await res.json()) as PackageStatus;
        if (cancelled) return;
        setPkg(data);
        if (!data.apkReady) {
          timer = setTimeout(() => void check(), 3500);
        }
      } catch {
        if (!cancelled) {
          timer = setTimeout(() => void check(), 5000);
        }
      }
    };

    void check();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [inLocalApk]);

  if (inLocalApk) {
    return null;
  }

  if (pkg?.apkReady) {
    return (
      <a
        href="/MIGSOCKNEW.apk"
        download="MIGSOCKNEW.apk"
        title={`Unduh MIGSOCKNEW.apk (${formatMb(pkg.apkSizeBytes)})`}
        className={`inline-flex items-center justify-center gap-2 rounded-xl border border-emerald-500/45 bg-emerald-950/40 px-3 text-[11px] font-bold uppercase tracking-wider text-emerald-200 hover:bg-emerald-900/50 transition-colors ${
          fullWidth ? 'w-full py-3' : 'h-11'
        }`}
      >
        <Smartphone className="h-4 w-4 text-emerald-400 shrink-0" />
        <span className={fullWidth ? 'inline' : 'hidden md:inline'}>
          DOWNLOAD MIGSOCKNEW.APK{fullWidth && pkg.apkSizeBytes > 0 ? ` (${formatMb(pkg.apkSizeBytes)})` : ''}
        </span>
        {!fullWidth && <Download className="h-3.5 w-3.5 md:hidden text-emerald-400" />}
      </a>
    );
  }

  return (
    <div
      className={`inline-flex items-center justify-center gap-2 rounded-xl border px-3 text-[11px] font-mono ${
        fullWidth ? 'w-full py-2.5' : 'h-11'
      } ${theme.inputBg} ${theme.inputBorder} ${theme.textMuted}`}
    >
      <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-400 shrink-0" />
      <span className={fullWidth ? 'inline' : 'hidden md:inline'}>Menyiapkan MIGSOCKNEW.apk...</span>
    </div>
  );
};
