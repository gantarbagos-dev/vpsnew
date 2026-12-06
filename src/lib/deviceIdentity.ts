export type ClientPlatform = 'android-apk' | 'web';

export interface ClientDeviceIdentity {
  deviceId: string;
  label: string;
  platform: ClientPlatform;
}

const WEB_DEVICE_ID_KEY = 'migsock_device_id_v1';

interface AndroidBridgeLike {
  isLocalApk?: () => boolean;
  getDeviceId?: () => string;
  getDeviceLabel?: () => string;
}

function getAndroidBridge(): AndroidBridgeLike | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { MigSockAndroidBridge?: AndroidBridgeLike }).MigSockAndroidBridge;
}

function normalizeDeviceId(raw: string, prefix: 'apk' | 'web'): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '');
  const base = cleaned.startsWith(`${prefix}-`) ? cleaned : `${prefix}-${cleaned}`;
  if (base.length >= 8 && base.length <= 64) {
    return base;
  }
  const padded = `${base}-00000000`.slice(0, 24);
  return padded;
}

function createRandomHex(byteLen = 8): string {
  const bytes = new Uint8Array(byteLen);
  if (typeof window !== 'undefined' && window.crypto?.getRandomValues) {
    window.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function detectWebDeviceLabel(): string {
  if (typeof navigator === 'undefined') return 'Web Browser';
  const ua = navigator.userAgent || '';
  if (/Android/i.test(ua)) {
    const modelMatch = /Android\s+[\d.]+;\s*([^;)]+)/i.exec(ua);
    const model = modelMatch ? modelMatch[1].trim() : 'Android';
    return `${model} (Browser)`.slice(0, 120);
  }
  if (/iPhone|iPad|iPod/i.test(ua)) return 'iOS Safari/Browser';
  if (/Windows/i.test(ua)) return 'Windows Browser';
  if (/Macintosh|Mac OS X/i.test(ua)) return 'macOS Browser';
  if (/Linux/i.test(ua)) return 'Linux Browser';
  return 'Web Browser';
}

export function getClientDeviceIdentity(): ClientDeviceIdentity {
  if (typeof window === 'undefined') {
    return {
      deviceId: 'web-server-default',
      label: 'Server',
      platform: 'web',
    };
  }

  const bridge = getAndroidBridge();
  const isApk =
    Boolean(bridge?.getDeviceId) ||
    Boolean(bridge?.isLocalApk?.()) ||
    window.navigator.userAgent.includes('MigSockLocalApk/') ||
    window.localStorage.getItem('migsock_apk_local') === '1';

  if (isApk) {
    let rawAndroidId = '';
    try {
      rawAndroidId = bridge?.getDeviceId?.() || '';
    } catch {
      rawAndroidId = '';
    }
    if (!rawAndroidId) {
      const saved = window.localStorage.getItem(WEB_DEVICE_ID_KEY);
      if (saved) {
        rawAndroidId = saved;
      } else {
        rawAndroidId = createRandomHex(8);
        window.localStorage.setItem(WEB_DEVICE_ID_KEY, rawAndroidId);
      }
    }

    let rawLabel = '';
    try {
      rawLabel = bridge?.getDeviceLabel?.() || '';
    } catch {
      rawLabel = '';
    }

    return {
      deviceId: normalizeDeviceId(rawAndroidId, 'apk'),
      label: (rawLabel.trim() || 'Android APK').slice(0, 120),
      platform: 'android-apk',
    };
  }

  let webId = window.localStorage.getItem(WEB_DEVICE_ID_KEY) || '';
  if (!webId) {
    webId = `web-${createRandomHex(8)}`;
    try {
      window.localStorage.setItem(WEB_DEVICE_ID_KEY, webId);
    } catch {
      // ignore storage errors
    }
  }

  return {
    deviceId: normalizeDeviceId(webId, 'web'),
    label: detectWebDeviceLabel(),
    platform: 'web',
  };
}
