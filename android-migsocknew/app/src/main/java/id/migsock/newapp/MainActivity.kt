package id.migsock.newapp

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.DownloadManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.PowerManager
import android.provider.MediaStore
import android.provider.Settings
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.nio.charset.StandardCharsets
import java.util.UUID
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private val bootExecutor = Executors.newSingleThreadExecutor()

    @Volatile
    private var isUsingEmbeddedLocal: Boolean = false

    @Volatile
    private var activeLocalPort: Int = 3000

    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null

    private val fileChooserLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val callback = fileChooserCallback
            fileChooserCallback = null
            if (callback == null) return@registerForActivityResult
            if (result.resultCode == Activity.RESULT_OK) {
                val data = result.data
                val uris = mutableListOf<Uri>()
                val clipData = data?.clipData
                if (clipData != null) {
                    for (i in 0 until clipData.itemCount) {
                        clipData.getItemAt(i)?.uri?.let { uris.add(it) }
                    }
                } else {
                    data?.data?.let { uris.add(it) }
                }
                callback.onReceiveValue(if (uris.isNotEmpty()) uris.toTypedArray() else null)
            } else {
                callback.onReceiveValue(null)
            }
        }

    private val notificationPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { _ ->
            startKeepAliveService()
        }

    inner class MigSockJsBridge {
        @JavascriptInterface
        fun isLocalApk(): Boolean = isUsingEmbeddedLocal

        @JavascriptInterface
        fun getDeviceId(): String {
            val androidId = try {
                Settings.Secure.getString(
                    applicationContext.contentResolver,
                    Settings.Secure.ANDROID_ID
                )?.trim().orEmpty()
            } catch (_: Throwable) {
                ""
            }
            if (androidId.isNotBlank() && androidId != "9774d56d682e549c") {
                return "apk-${androidId.lowercase()}"
            }
            val prefs = getSharedPreferences("migsocknew_prefs", MODE_PRIVATE)
            val saved = prefs.getString("fallback_device_id", null)
            if (!saved.isNullOrBlank()) {
                return saved
            }
            val generated = "apk-${UUID.randomUUID().toString().replace("-", "").take(16)}"
            prefs.edit().putString("fallback_device_id", generated).apply()
            return generated
        }

        @JavascriptInterface
        fun getDeviceLabel(): String {
            val manufacturer = Build.MANUFACTURER?.trim().orEmpty()
            val model = Build.MODEL?.trim().orEmpty()
            val release = Build.VERSION.RELEASE?.trim().orEmpty()
            val name = listOf(manufacturer, model).filter { it.isNotBlank() }.distinct().joinToString(" ")
            val full = if (release.isNotBlank()) "$name (Android $release)" else name
            return full.ifBlank { "Android APK" }.take(120)
        }

        @JavascriptInterface
        fun openExternalAdminAuth(): Boolean {
            val authUrl = if (isUsingEmbeddedLocal) {
                "http://localhost:$activeLocalPort/?apk_admin_auth=1"
            } else {
                VPS_SERVER_URL
            }
            return try {
                val chromeIntent = Intent(Intent.ACTION_VIEW, Uri.parse(authUrl)).apply {
                    setPackage("com.android.chrome")
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                startActivity(chromeIntent)
                true
            } catch (_: Throwable) {
                try {
                    val fallbackIntent = Intent(Intent.ACTION_VIEW, Uri.parse(authUrl)).apply {
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    startActivity(fallbackIntent)
                    true
                } catch (_: Throwable) {
                    false
                }
            }
        }

        @JavascriptInterface
        fun saveFile(filename: String, content: String, mimeType: String): String {
            return saveFileToFolder(filename, content, mimeType, "migsock")
        }

        @JavascriptInterface
        fun saveFileToFolder(
            filename: String,
            content: String,
            mimeType: String,
            folder: String
        ): String {
            val safeName = filename
                .trim()
                .replace(Regex("[^a-zA-Z0-9._-]"), "_")
                .ifBlank { "preset.json" }
            val safeFolder = when (folder.trim().lowercase()) {
                "set" -> "set"
                "migsock" -> "migsock"
                else -> folder
                    .trim()
                    .lowercase()
                    .replace(Regex("[^a-z0-9._-]"), "")
                    .ifBlank { "migsock" }
            }
            val cleanMime = mimeType
                .substringBefore(';')
                .trim()
                .ifBlank { "application/octet-stream" }
            val bytes = content.toByteArray(StandardCharsets.UTF_8)

            return try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    val values = ContentValues().apply {
                        put(MediaStore.MediaColumns.DISPLAY_NAME, safeName)
                        put(MediaStore.MediaColumns.MIME_TYPE, cleanMime)
                        put(
                            MediaStore.MediaColumns.RELATIVE_PATH,
                            "${Environment.DIRECTORY_DOWNLOADS}/$safeFolder"
                        )
                        put(MediaStore.MediaColumns.IS_PENDING, 1)
                    }
                    val resolver = applicationContext.contentResolver
                    val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                        ?: return JSONObject().apply {
                            put("ok", false)
                            put("error", "Gagal membuat file di folder Download/$safeFolder.")
                        }.toString()

                    try {
                        resolver.openOutputStream(uri)?.use { out ->
                            out.write(bytes)
                            out.flush()
                        } ?: throw IllegalStateException("Output stream tidak tersedia.")
                        values.clear()
                        values.put(MediaStore.MediaColumns.IS_PENDING, 0)
                        resolver.update(uri, values, null, null)
                    } catch (err: Throwable) {
                        resolver.delete(uri, null, null)
                        throw err
                    }

                    val locationText = "Download/$safeFolder/$safeName"
                    showDownloadNotification(safeName, locationText)
                    JSONObject().apply {
                        put("ok", true)
                        put("location", locationText)
                    }.toString()
                } else {
                    @Suppress("DEPRECATION")
                    val publicDownloads =
                        Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
                    val targetDir = File(publicDownloads, safeFolder)
                    val writtenLocation: String = try {
                        if (!targetDir.exists()) targetDir.mkdirs()
                        val outFile = File(targetDir, safeName)
                        outFile.writeBytes(bytes)
                        try {
                            val dm = getSystemService(DOWNLOAD_SERVICE) as? DownloadManager
                            @Suppress("DEPRECATION")
                            dm?.addCompletedDownload(
                                safeName,
                                "MigSock Preset File",
                                true,
                                cleanMime,
                                outFile.absolutePath,
                                bytes.size.toLong(),
                                true
                            )
                        } catch (_: Throwable) {
                        }
                        "Download/$safeFolder/$safeName"
                    } catch (_: Throwable) {
                        val fallbackDir = File(
                            applicationContext.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS)
                                ?: applicationContext.filesDir,
                            safeFolder
                        )
                        if (!fallbackDir.exists()) fallbackDir.mkdirs()
                        val outFile = File(fallbackDir, safeName)
                        outFile.writeBytes(bytes)
                        outFile.absolutePath
                    }

                    showDownloadNotification(safeName, writtenLocation)
                    JSONObject().apply {
                        put("ok", true)
                        put("location", writtenLocation)
                    }.toString()
                }
            } catch (err: Throwable) {
                JSONObject().apply {
                    put("ok", false)
                    put("error", err.message ?: "Gagal menyimpan file.")
                }.toString()
            }
        }
    }

    private fun showDownloadNotification(filename: String, locationText: String) {
        try {
            val nm = getSystemService(NOTIFICATION_SERVICE) as? NotificationManager ?: return
            val channelId = "migsocknew_downloads"
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val channel = NotificationChannel(
                    channelId,
                    "Unduhan File MigSock",
                    NotificationManager.IMPORTANCE_DEFAULT
                ).apply {
                    description = "Notifikasi saat file preset berhasil didownload"
                }
                nm.createNotificationChannel(channel)
            }
            val viewIntent = Intent(DownloadManager.ACTION_VIEW_DOWNLOADS).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK
            }
            val pending = PendingIntent.getActivity(
                this,
                filename.hashCode(),
                viewIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            val notif = NotificationCompat.Builder(this, channelId)
                .setSmallIcon(R.drawable.ic_notification)
                .setContentTitle("Download selesai · $filename")
                .setContentText("Tersimpan di $locationText")
                .setAutoCancel(true)
                .setContentIntent(pending)
                .build()
            nm.notify(2000 + (filename.hashCode() and 0x0FFF), notif)
        } catch (_: Throwable) {
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val root = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#070B13"))
        }

        webView = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#070B13"))
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                databaseEnabled = true
                allowFileAccess = false
                allowContentAccess = true
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                cacheMode = WebSettings.LOAD_DEFAULT
                mediaPlaybackRequiresUserGesture = false
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
            }

            CookieManager.getInstance().setAcceptCookie(true)
            CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)

            addJavascriptInterface(MigSockJsBridge(), "MigSockAndroidBridge")

            webChromeClient = object : WebChromeClient() {
                override fun onShowFileChooser(
                    webView: WebView?,
                    filePathCallback: ValueCallback<Array<Uri>>?,
                    fileChooserParams: FileChooserParams?
                ): Boolean {
                    fileChooserCallback?.onReceiveValue(null)
                    fileChooserCallback = filePathCallback
                    val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = "*/*"
                    }
                    return try {
                        fileChooserLauncher.launch(Intent.createChooser(intent, "Pilih file preset"))
                        true
                    } catch (_: Throwable) {
                        fileChooserCallback?.onReceiveValue(null)
                        fileChooserCallback = null
                        false
                    }
                }
            }

            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(
                    view: WebView?,
                    request: WebResourceRequest?
                ): Boolean {
                    val uri = request?.url ?: return true
                    val scheme = uri.scheme?.lowercase().orEmpty()
                    val host = uri.host?.lowercase().orEmpty()

                    if (scheme == "http" && (host == VPS_HOST || host == "localhost" || host == "127.0.0.1")) {
                        return false
                    }
                    if (scheme == "https" && (host.endsWith(".run.app") || host.endsWith(".mig33.id"))) {
                        return false
                    }
                    return true
                }

                override fun onRenderProcessGone(
                    view: WebView?,
                    detail: RenderProcessGoneDetail?
                ): Boolean {
                    if (!isFinishing && !isDestroyed) {
                        view?.post {
                            bootLocalhost()
                        }
                    }
                    return true
                }
            }

            setDownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
                if (url.isNullOrBlank() || url.startsWith("blob:", ignoreCase = true)) return@setDownloadListener
                try {
                    val fileName = URLUtil.guessFileName(url, contentDisposition, mimeType)
                    val req = DownloadManager.Request(Uri.parse(url)).apply {
                        setMimeType(mimeType ?: "application/octet-stream")
                        if (!userAgent.isNullOrBlank()) {
                            addRequestHeader("User-Agent", userAgent)
                        }
                        setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                        setDestinationInExternalPublicDir(
                            Environment.DIRECTORY_DOWNLOADS,
                            "migsock/$fileName"
                        )
                    }
                    val dm = getSystemService(DOWNLOAD_SERVICE) as? DownloadManager
                    dm?.enqueue(req)
                } catch (_: Throwable) {
                }
            }
        }

        root.addView(webView)
        setContentView(root)

        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    if (webView.canGoBack()) {
                        webView.goBack()
                    } else {
                        moveTaskToBack(true)
                    }
                }
            }
        )

        ensureBackgroundPermissionsAndService()
        webView.clearCache(true)
        bootLocalhost()
    }

    private fun bootLocalhost() {
        bootExecutor.execute {
            val vpsAlive = isVpsServerAlive()
            val externalAlive = if (!vpsAlive) isExternalLocalhost3000Alive() else false
            val useEmbedded = !vpsAlive && !externalAlive
            val targetUrl = when {
                vpsAlive -> {
                    activeLocalPort = 3001
                    VPS_SERVER_URL
                }
                externalAlive -> {
                    activeLocalPort = 3000
                    "http://localhost:3000/"
                }
                else -> {
                    val port = LocalMigServer.ensureStarted(applicationContext)
                    activeLocalPort = port
                    "http://localhost:$port/?apk_local=1"
                }
            }
            isUsingEmbeddedLocal = useEmbedded
            runOnUiThread {
                if (!isFinishing && !isDestroyed) {
                    val currentUa = webView.settings.userAgentString.orEmpty()
                    val cleanUa = currentUa.replace(Regex("\\s*MigSockLocalApk/\\S+"), "").trim()
                    webView.settings.userAgentString = if (useEmbedded) {
                        "$cleanUa MigSockLocalApk/1".trim()
                    } else {
                        cleanUa
                    }
                    webView.loadUrl(targetUrl)
                }
            }
        }
    }

    private fun isVpsServerAlive(): Boolean {
        return try {
            val conn = (URL(VPS_HEALTH_URL).openConnection() as HttpURLConnection).apply {
                connectTimeout = 3000
                readTimeout = 3000
                requestMethod = "GET"
            }
            val code = conn.responseCode
            val contentType = conn.contentType?.lowercase().orEmpty()
            val body = if (code in 200..299 && contentType.contains("application/json")) {
                conn.inputStream.bufferedReader(StandardCharsets.UTF_8).use { it.readText() }
            } else {
                ""
            }
            conn.disconnect()
            if (body.isBlank()) return false
            val json = JSONObject(body)
            json.optBoolean("ok", false)
        } catch (_: Throwable) {
            false
        }
    }

    private fun isExternalLocalhost3000Alive(): Boolean {
        if (LocalMigServer.isRunning()) {
            return false
        }
        return try {
            val conn = (URL("http://127.0.0.1:3000/api/health").openConnection() as HttpURLConnection).apply {
                connectTimeout = 250
                readTimeout = 250
                requestMethod = "GET"
            }
            val code = conn.responseCode
            val contentType = conn.contentType?.lowercase().orEmpty()
            val body = if (code in 200..299 && contentType.contains("application/json")) {
                conn.inputStream.bufferedReader(StandardCharsets.UTF_8).use { it.readText() }
            } else {
                ""
            }
            conn.disconnect()
            if (body.isBlank()) return false
            val json = JSONObject(body)
            json.optBoolean("ok", false) && json.optString("mode") != "apk-embedded"
        } catch (_: Throwable) {
            false
        }
    }

    private fun ensureBackgroundPermissionsAndService() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) {
                notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            } else {
                startKeepAliveService()
            }
        } else {
            startKeepAliveService()
        }

        promptIgnoreBatteryOptimizationsOnce()
    }

    private fun startKeepAliveService() {
        val serviceIntent = Intent(this, KeepAliveForegroundService::class.java)
        ContextCompat.startForegroundService(this, serviceIntent)
    }

    @SuppressLint("BatteryLife")
    private fun promptIgnoreBatteryOptimizationsOnce() {
        val prefs = getSharedPreferences("migsocknew_prefs", MODE_PRIVATE)
        if (prefs.getBoolean("battery_prompted", false)) return

        val pm = getSystemService(POWER_SERVICE) as PowerManager
        if (!pm.isIgnoringBatteryOptimizations(packageName)) {
            prefs.edit().putBoolean("battery_prompted", true).apply()
            try {
                val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                    data = Uri.parse("package:$packageName")
                }
                startActivity(intent)
            } catch (_: Throwable) {
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        dispatchAdminAuthReadyIfAvailable()
    }

    private fun dispatchAdminAuthReadyIfAvailable() {
        if (!LocalMigServer.hasPendingAdminToken()) return
        runOnUiThread {
            if (!isFinishing && !isDestroyed) {
                webView.evaluateJavascript(
                    "window.dispatchEvent(new CustomEvent('migsock-apk-admin-ready'));",
                    null
                )
            }
        }
    }

    override fun onStart() {
        super.onStart()
        startKeepAliveService()
        if (!isFinishing && !isDestroyed) {
            webView.onResume()
            webView.resumeTimers()
        }
    }

    override fun onResume() {
        super.onResume()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
        }
        webView.onResume()
        webView.resumeTimers()
        dispatchAdminAuthReadyIfAvailable()
    }

    override fun onPause() {
        super.onPause()
        // Keep WebView JS timers & WebSocket connections alive when app moves to background without split screen
        if (!isFinishing && !isDestroyed) {
            webView.onResume()
            webView.resumeTimers()
        }
    }

    override fun onStop() {
        super.onStop()
        if (!isFinishing && !isDestroyed) {
            startKeepAliveService()
            webView.onResume()
            webView.resumeTimers()
        }
    }

    override fun onDestroy() {
        fileChooserCallback?.onReceiveValue(null)
        fileChooserCallback = null
        bootExecutor.shutdownNow()
        webView.destroy()
        super.onDestroy()
    }

    companion object {
        private const val VPS_HOST = "43.128.92.248"
        private const val VPS_SERVER_URL = "http://43.128.92.248:3001/"
        private const val VPS_HEALTH_URL = "http://43.128.92.248:3001/api/health"
    }
}
