# MIGSOCKNEW — Proyek Android (Mode Localhost & Latar Belakang)

Aplikasi Android Kotlin **`MIGSOCKNEW`** menggunakan logo MigSock sebagai ikon launcher dan berjalan **langsung di `localhost` (`127.0.0.1`)** tanpa bergantung pada server Cloud Run eksternal:
- **Server Localhost Tertanam (`LocalMigServer`)**: menyajikan antarmuka MigSock dari `assets/www/` pada `http://localhost:3000` (atau port lokal otomatis bila 3000 dipakai server lain), sekaligus jembatan WebSocket native (`OkHttp`) ke `wss://developer.mig33.id/developer/ws` sehingga login developer & semua bot berjalan langsung dari HP.
- **Deteksi Otomatis `localhost:3000` Eksternal**: jika kamu menjalankan `node server.ts` di Termux pada `http://localhost:3000`, APK otomatis terhubung ke server Termux tersebut.
- **Foreground Service (`KeepAliveForegroundService`)**: aktif di latar belakang dengan `PARTIAL_WAKE_LOCK`, `WifiLock`, dan notifikasi persisten agar WebSocket & timer tetap jalan saat layar mati atau diminimalkan.

## Cara Build `MIGSOCKNEW.apk`

### Opsi 1: Otomatis via GitHub Actions
1. Push repository ini ke GitHub.
2. Buka tab **Actions** → **Build MIGSOCKNEW APK** → **Run workflow**.
3. Unduh artifact **`MIGSOCKNEW-APK`** yang berisi **`MIGSOCKNEW.apk`**.

### Opsi 2: Lokal via Android Studio / Gradle
1. Pastikan aset web sudah disalin ke `android-migsocknew/app/src/main/assets/www/` (`npm run build && cp -r dist/* android-migsocknew/app/src/main/assets/www/`).
2. Buka folder `android-migsocknew/` di **Android Studio** (JDK 17, Android SDK 34) → **Build APK(s)**.
