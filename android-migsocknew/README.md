# MIGNEWSGP — Proyek Android (VPS & Latar Belakang)

Aplikasi Android Kotlin **`MIGNEWSGP`** menggunakan logo MigSock sebagai ikon launcher (`id.migsock.mignewsgp`) dan otomatis terhubung ke VPS **`http://43.128.92.248:3001/`** (dengan fallback ke `LocalMigServer` bila server VPS sedang tidak terjangkau):
- **Koneksi Langsung ke VPS (`43.128.92.248:3001`)**: antarmuka, persetujuan device lock, dan sesi berjalan langsung dari VPS kamu.
- **Foreground Service (`KeepAliveForegroundService`)**: aktif di latar belakang dengan `PARTIAL_WAKE_LOCK`, `WifiLock`, dan notifikasi persisten agar WebSocket & timer tetap jalan saat layar mati atau diminimalkan.

## Cara Build `MIGNEWSGP.apk`

### Opsi 1: Otomatis via GitHub Actions
1. Push repository ini ke GitHub.
2. Buka tab **Actions** → **Build MIGNEWSGP APK** → **Run workflow**.
3. Unduh artifact **`MIGNEWSGP-APK`** yang berisi **`MIGNEWSGP.apk`**.

### Opsi 2: Lokal / VPS via Gradle / Android Studio
1. Pastikan aset web sudah disalin ke `android-migsocknew/app/src/main/assets/www/` (`npm run build && cp -r dist/* android-migsocknew/app/src/main/assets/www/`).
2. Di folder `android-migsocknew/`, jalankan `gradle assembleDebug --no-daemon` (JDK 17, Android SDK 34), lalu ambil hasil APK di `app/build/outputs/apk/debug/app-debug.apk` (atau buka folder `android-migsocknew/` di **Android Studio** → **Build APK(s)**).
