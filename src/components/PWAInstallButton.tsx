import React, { useState } from 'react';
import { Download, Smartphone, X } from 'lucide-react';
import type { UiThemeTokens } from '../lib/themes';
import { usePWAInstall } from '../lib/usePWAInstall';

interface PWAInstallButtonProps {
  theme: UiThemeTokens;
  fullWidth?: boolean;
}

export const PWAInstallButton: React.FC<PWAInstallButtonProps> = ({ theme, fullWidth = false }) => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showIOSGuide, setShowIOSGuide] = useState(false);

  if (isInstalled) {
    return null;
  }

  if (isInstallable) {
    return (
      <button
        type="button"
        onClick={() => void install()}
        title="Install aplikasi MIGSOCKNEW ke perangkat"
        className={`inline-flex items-center justify-center gap-1.5 rounded-xl border border-sky-500/40 px-3 text-[11px] font-bold uppercase tracking-wider transition-colors ${
          fullWidth ? 'w-full py-3' : 'h-11'
        } ${theme.darkBtn}`}
      >
        <Download className="h-4 w-4 text-sky-400" />
        <span className={fullWidth ? 'inline' : 'hidden sm:inline'}>INSTALL MIGSOCKNEW</span>
      </button>
    );
  }

  if (isIOS) {
    return (
      <>
        <button
          type="button"
          onClick={() => setShowIOSGuide(true)}
          title="Panduan install MIGSOCKNEW di iOS Safari"
          className={`inline-flex items-center justify-center gap-1.5 rounded-xl border border-sky-500/40 px-3 text-[11px] font-bold uppercase tracking-wider transition-colors ${
            fullWidth ? 'w-full py-3' : 'h-11'
          } ${theme.darkBtn}`}
        >
          <Smartphone className="h-4 w-4 text-sky-400" />
          <span className={fullWidth ? 'inline' : 'hidden sm:inline'}>INSTALL iOS</span>
        </button>

        {showIOSGuide && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
            <div
              className={`w-full max-w-sm rounded-2xl border p-6 shadow-2xl space-y-4 ${theme.cardBg} ${theme.cardBorder}`}
            >
              <div className="flex items-center justify-between">
                <h3 className="font-display text-base font-bold">Install MIGSOCKNEW di iPhone / iPad</h3>
                <button
                  type="button"
                  onClick={() => setShowIOSGuide(false)}
                  className={`rounded-lg p-1 ${
                    theme.isDark ? 'text-slate-400 hover:text-slate-200' : 'text-slate-500 hover:text-slate-800'
                  }`}
                  aria-label="Tutup panduan"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <ol className={`space-y-2 text-xs leading-relaxed list-decimal list-inside ${theme.textMuted}`}>
                <li>
                  Buka halaman ini di browser <strong className={theme.textPrimary}>Safari</strong>.
                </li>
                <li>
                  Ketuk tombol <strong className={theme.textPrimary}>Share</strong> (ikon kotak dengan panah ke atas).
                </li>
                <li>
                  Gulir ke bawah lalu pilih <strong className={theme.textPrimary}>Add to Home Screen</strong>.
                </li>
              </ol>
              <button
                type="button"
                onClick={() => setShowIOSGuide(false)}
                className={`w-full rounded-xl py-2.5 text-xs font-bold uppercase tracking-wider ${theme.limeBtn}`}
              >
                Mengerti
              </button>
            </div>
          </div>
        )}
      </>
    );
  }

  return null;
};
