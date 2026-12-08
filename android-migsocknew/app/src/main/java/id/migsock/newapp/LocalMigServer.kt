package id.migsock.newapp

import android.content.Context
import android.content.res.AssetManager
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import android.util.Base64
import java.util.Locale
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

class LocalMigServer private constructor(private val assets: AssetManager) {

    private var serverSocket: ServerSocket? = null
    private val running = AtomicBoolean(false)
    private val acceptExecutor = Executors.newSingleThreadExecutor()
    private val clientExecutor = Executors.newCachedThreadPool()

    private val noDelaySocketFactory = object : javax.net.SocketFactory() {
        private val delegate = getDefault()

        private fun tune(socket: Socket): Socket {
            try {
                socket.tcpNoDelay = true
            } catch (_: Throwable) {
            }
            return socket
        }

        override fun createSocket(): Socket = tune(delegate.createSocket())

        override fun createSocket(host: String?, port: Int): Socket =
            tune(delegate.createSocket(host, port))

        override fun createSocket(
            host: String?,
            port: Int,
            localHost: InetAddress?,
            localPort: Int
        ): Socket = tune(delegate.createSocket(host, port, localHost, localPort))

        override fun createSocket(host: InetAddress?, port: Int): Socket =
            tune(delegate.createSocket(host, port))

        override fun createSocket(
            address: InetAddress?,
            port: Int,
            localAddress: InetAddress?,
            localPort: Int
        ): Socket = tune(delegate.createSocket(address, port, localAddress, localPort))
    }

    private val okHttpClient = OkHttpClient.Builder()
        .socketFactory(noDelaySocketFactory)
        .pingInterval(20, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    @Volatile
    var port: Int = 0
        private set

    fun start() {
        if (running.get()) return
        val loopback = InetAddress.getByName("127.0.0.1")
        val bound = try {
            ServerSocket(3000, 64, loopback)
        } catch (_: IOException) {
            ServerSocket(0, 64, loopback)
        }
        serverSocket = bound
        port = bound.localPort
        running.set(true)

        acceptExecutor.execute {
            while (running.get()) {
                try {
                    val client = bound.accept()
                    client.tcpNoDelay = true
                    clientExecutor.execute { handleClient(client) }
                } catch (_: Throwable) {
                    if (!running.get()) break
                }
            }
        }
    }

    fun stop() {
        running.set(false)
        try {
            serverSocket?.close()
        } catch (_: Throwable) {
        } finally {
            serverSocket = null
        }
    }

    private fun handleClient(socket: Socket) {
        try {
            val input = BufferedInputStream(socket.getInputStream(), 16384)
            val output = socket.getOutputStream()

            val headerText = readHttpHeaders(input) ?: run {
                socket.close()
                return
            }

            val lines = headerText.split("\r\n")
            if (lines.isEmpty()) {
                socket.close()
                return
            }
            val requestParts = lines[0].split(" ")
            if (requestParts.size < 2) {
                socket.close()
                return
            }
            val method = requestParts[0].uppercase(Locale.US)
            val rawTarget = requestParts[1]
            val pathOnly = rawTarget.substringBefore('?')

            val headers = mutableMapOf<String, String>()
            for (i in 1 until lines.size) {
                val idx = lines[i].indexOf(':')
                if (idx > 0) {
                    val k = lines[i].substring(0, idx).trim().lowercase(Locale.US)
                    val v = lines[i].substring(idx + 1).trim()
                    headers[k] = v
                }
            }

            val upgrade = headers["upgrade"]?.lowercase(Locale.US)
            if (method == "GET" && pathOnly == "/mig33-relay" && upgrade == "websocket") {
                val wsKey = headers["sec-websocket-key"]
                if (wsKey.isNullOrBlank()) {
                    writeSimpleHttp(
                        output,
                        400,
                        "application/json; charset=utf-8",
                        """{"ok":false,"error":"Missing Sec-WebSocket-Key"}""".toByteArray(StandardCharsets.UTF_8)
                    )
                    socket.close()
                    return
                }
                handleWebSocketRelay(socket, input, output, wsKey)
                return
            }

            if (pathOnly == "/api/apk-admin-token") {
                if (method == "POST") {
                    val contentLen = headers["content-length"]?.toIntOrNull() ?: 0
                    if (contentLen <= 0 || contentLen > 32768) {
                        writeSimpleHttp(
                            output,
                            400,
                            "application/json; charset=utf-8",
                            """{"ok":false,"error":"Invalid body length"}""".toByteArray(StandardCharsets.UTF_8)
                        )
                        socket.close()
                        return
                    }
                    val bodyBytes = ByteArray(contentLen)
                    val dataIn = DataInputStream(input)
                    dataIn.readFully(bodyBytes)
                    val bodyJson = JSONObject(String(bodyBytes, StandardCharsets.UTF_8))
                    val idToken = bodyJson.optString("idToken", "").trim()
                    val accessToken = bodyJson.optString("accessToken", "").trim()
                    if (idToken.isBlank() && accessToken.isBlank()) {
                        writeSimpleHttp(
                            output,
                            400,
                            "application/json; charset=utf-8",
                            """{"ok":false,"error":"Missing token"}""".toByteArray(StandardCharsets.UTF_8)
                        )
                        socket.close()
                        return
                    }
                    setPendingAdminToken(idToken, accessToken)
                    writeSimpleHttp(
                        output,
                        200,
                        "application/json; charset=utf-8",
                        """{"ok":true}""".toByteArray(StandardCharsets.UTF_8)
                    )
                    socket.close()
                    return
                }
                if (method == "GET") {
                    val pair = consumePendingAdminToken()
                    val resp = JSONObject().apply {
                        put("ok", true)
                        put("hasToken", pair != null)
                        put("idToken", pair?.first ?: "")
                        put("accessToken", pair?.second ?: "")
                    }.toString()
                    writeSimpleHttp(
                        output,
                        200,
                        "application/json; charset=utf-8",
                        resp.toByteArray(StandardCharsets.UTF_8)
                    )
                    socket.close()
                    return
                }
            }

            if (method != "GET" && method != "HEAD") {
                writeSimpleHttp(
                    output,
                    405,
                    "application/json; charset=utf-8",
                    """{"ok":false,"error":"Method Not Allowed"}""".toByteArray(StandardCharsets.UTF_8)
                )
                socket.close()
                return
            }

            serveAsset(output, pathOnly, method == "HEAD")
            socket.close()
        } catch (_: Throwable) {
            try {
                socket.close()
            } catch (_: Throwable) {
            }
        }
    }

    private fun serveAsset(output: OutputStream, rawPath: String, headOnly: Boolean) {
        val normalized = rawPath
            .replace('\\', '/')
            .split('/')
            .filter { it.isNotEmpty() && it != "." && it != ".." }
            .joinToString("/")

        if (normalized == "api/health") {
            val healthBytes = """{"ok":true,"mode":"apk-embedded"}""".toByteArray(StandardCharsets.UTF_8)
            val header = buildString {
                append("HTTP/1.1 200 OK\r\n")
                append("Content-Type: application/json; charset=utf-8\r\n")
                append("Content-Length: ").append(healthBytes.size).append("\r\n")
                append("Cache-Control: no-store\r\n")
                append("Connection: close\r\n\r\n")
            }
            output.write(header.toByteArray(StandardCharsets.US_ASCII))
            if (!headOnly) {
                output.write(healthBytes)
            }
            output.flush()
            return
        }

        if (normalized == "api" || normalized.startsWith("api/")) {
            writeSimpleHttp(
                output,
                404,
                "application/json; charset=utf-8",
                """{"ok":false,"error":"Not Found"}""".toByteArray(StandardCharsets.UTF_8)
            )
            return
        }

        if (normalized == "sw.js") {
            val unregisterJs =
                "self.addEventListener('install',function(){self.skipWaiting();});" +
                "self.addEventListener('activate',function(e){e.waitUntil(" +
                "caches.keys().then(function(ks){return Promise.all(ks.map(function(k){return caches.delete(k);}));})" +
                ".then(function(){return self.registration.unregister();})" +
                ".then(function(){return self.clients.matchAll({type:'window'});})" +
                ".then(function(cs){cs.forEach(function(c){c.navigate(c.url);});})" +
                ");});"
            val swBytes = unregisterJs.toByteArray(StandardCharsets.UTF_8)
            val header = buildString {
                append("HTTP/1.1 200 OK\r\n")
                append("Content-Type: application/javascript; charset=utf-8\r\n")
                append("Content-Length: ").append(swBytes.size).append("\r\n")
                append("Cache-Control: no-store\r\n")
                append("Connection: close\r\n\r\n")
            }
            output.write(header.toByteArray(StandardCharsets.US_ASCII))
            if (!headOnly) {
                output.write(swBytes)
            }
            output.flush()
            return
        }

        val candidates = mutableListOf<String>()
        if (normalized.isEmpty()) {
            candidates.add("www/index.html")
        } else {
            candidates.add("www/$normalized")
            if (!normalized.contains('.')) {
                candidates.add("www/index.html")
            }
        }

        var chosenPath: String? = null
        var data: ByteArray? = null
        for (candidate in candidates) {
            try {
                assets.open(candidate).use { stream ->
                    data = stream.readBytes()
                    chosenPath = candidate
                }
                if (data != null) break
            } catch (_: IOException) {
            }
        }

        val body = data
        if (body == null || chosenPath == null) {
            writeSimpleHttp(
                output,
                404,
                "application/json; charset=utf-8",
                """{"ok":false,"error":"Not Found"}""".toByteArray(StandardCharsets.UTF_8)
            )
            return
        }

        val mime = guessMimeType(chosenPath!!)
        val header = buildString {
            append("HTTP/1.1 200 OK\r\n")
            append("Content-Type: ").append(mime).append("\r\n")
            append("Content-Length: ").append(body.size).append("\r\n")
            append("Cache-Control: no-cache\r\n")
            append("Connection: close\r\n\r\n")
        }
        output.write(header.toByteArray(StandardCharsets.US_ASCII))
        if (!headOnly) {
            output.write(body)
        }
        output.flush()
    }

    private fun handleWebSocketRelay(
        clientSocket: Socket,
        rawIn: InputStream,
        rawOut: OutputStream,
        secKey: String
    ) {
        val acceptHash = Base64.encodeToString(
            MessageDigest.getInstance("SHA-1")
                .digest((secKey + WS_GUID).toByteArray(StandardCharsets.US_ASCII)),
            Base64.NO_WRAP
        )

        val handshake = buildString {
            append("HTTP/1.1 101 Switching Protocols\r\n")
            append("Upgrade: websocket\r\n")
            append("Connection: Upgrade\r\n")
            append("Sec-WebSocket-Accept: ").append(acceptHash).append("\r\n\r\n")
        }
        rawOut.write(handshake.toByteArray(StandardCharsets.US_ASCII))
        rawOut.flush()

        val writeLock = Any()
        val closed = AtomicBoolean(false)
        val pendingMessages = ConcurrentLinkedQueue<String>()
        val upstreamReady = AtomicBoolean(false)

        fun sendFrameToClient(opcode: Int, payload: ByteArray) {
            if (closed.get()) return
            synchronized(writeLock) {
                try {
                    rawOut.write(0x80 or (opcode and 0x0F))
                    val len = payload.size
                    when {
                        len <= 125 -> rawOut.write(len)
                        len <= 65535 -> {
                            rawOut.write(126)
                            rawOut.write((len ushr 8) and 0xFF)
                            rawOut.write(len and 0xFF)
                        }
                        else -> {
                            rawOut.write(127)
                            val l = len.toLong()
                            for (shift in 56 downTo 0 step 8) {
                                rawOut.write(((l ushr shift) and 0xFF).toInt())
                            }
                        }
                    }
                    rawOut.write(payload)
                    rawOut.flush()
                } catch (_: Throwable) {
                    closed.set(true)
                }
            }
        }

        fun closeBoth() {
            if (!closed.compareAndSet(false, true)) return
            try {
                clientSocket.close()
            } catch (_: Throwable) {
            }
        }

        val req = Request.Builder()
            .url("wss://developer.mig33.id/developer/ws")
            .build()

        var upstreamWs: WebSocket? = null
        upstreamWs = okHttpClient.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                upstreamReady.set(true)
                while (true) {
                    val queued = pendingMessages.poll() ?: break
                    webSocket.send(queued)
                }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                sendFrameToClient(0x1, text.toByteArray(StandardCharsets.UTF_8))
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                sendFrameToClient(0x8, ByteArray(0))
                webSocket.close(code, reason)
                closeBoth()
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                closeBoth()
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                sendFrameToClient(0x8, ByteArray(0))
                closeBoth()
            }
        })

        try {
            val dataIn = DataInputStream(rawIn)
            val textAcc = ByteArrayOutputStream()
            while (!closed.get()) {
                val b0 = dataIn.read()
                if (b0 < 0) break
                val b1 = dataIn.read()
                if (b1 < 0) break

                val fin = (b0 and 0x80) != 0
                val opcode = b0 and 0x0F
                val masked = (b1 and 0x80) != 0
                var payloadLen = (b1 and 0x7F).toLong()

                if (payloadLen == 126L) {
                    payloadLen = dataIn.readUnsignedShort().toLong()
                } else if (payloadLen == 127L) {
                    payloadLen = dataIn.readLong()
                }

                if (payloadLen < 0 || payloadLen > 4 * 1024 * 1024) break

                val maskKey = if (masked) ByteArray(4).also { dataIn.readFully(it) } else null
                val payload = ByteArray(payloadLen.toInt())
                dataIn.readFully(payload)

                if (maskKey != null) {
                    for (i in payload.indices) {
                        payload[i] = (payload[i].toInt() xor maskKey[i % 4].toInt()).toByte()
                    }
                }

                when (opcode) {
                    0x8 -> {
                        upstreamWs.close(1000, "client_close")
                        break
                    }
                    0x9 -> sendFrameToClient(0xA, payload)
                    0xA -> Unit
                    0x1, 0x0 -> {
                        textAcc.write(payload)
                        if (fin) {
                            val msg = String(textAcc.toByteArray(), StandardCharsets.UTF_8)
                            textAcc.reset()
                            if (upstreamReady.get()) {
                                upstreamWs.send(msg)
                            } else {
                                pendingMessages.add(msg)
                            }
                        }
                    }
                }
            }
        } catch (_: EOFException) {
        } catch (_: Throwable) {
        } finally {
            try {
                upstreamWs.close(1000, "relay_end")
            } catch (_: Throwable) {
            }
            closeBoth()
        }
    }

    private fun readHttpHeaders(input: InputStream): String? {
        val buf = ByteArrayOutputStream()
        var state = 0
        while (buf.size() < 16384) {
            val b = input.read()
            if (b < 0) return null
            buf.write(b)
            state = when {
                state == 0 && b == '\r'.code -> 1
                state == 1 && b == '\n'.code -> 2
                state == 2 && b == '\r'.code -> 3
                state == 3 && b == '\n'.code -> return String(buf.toByteArray(), StandardCharsets.US_ASCII)
                b == '\r'.code -> 1
                else -> 0
            }
        }
        return null
    }

    private fun writeSimpleHttp(output: OutputStream, status: Int, mime: String, body: ByteArray) {
        val statusText = when (status) {
            200 -> "OK"
            400 -> "Bad Request"
            404 -> "Not Found"
            405 -> "Method Not Allowed"
            else -> "Error"
        }
        val header =
            "HTTP/1.1 $status $statusText\r\nContent-Type: $mime\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n"
        output.write(header.toByteArray(StandardCharsets.US_ASCII))
        output.write(body)
        output.flush()
    }

    private fun guessMimeType(path: String): String {
        val lower = path.lowercase(Locale.US)
        return when {
            lower.endsWith(".html") -> "text/html; charset=utf-8"
            lower.endsWith(".js") || lower.endsWith(".mjs") -> "application/javascript; charset=utf-8"
            lower.endsWith(".css") -> "text/css; charset=utf-8"
            lower.endsWith(".webmanifest") -> "application/manifest+json; charset=utf-8"
            lower.endsWith(".json") -> "application/json; charset=utf-8"
            lower.endsWith(".png") -> "image/png"
            lower.endsWith(".webp") -> "image/webp"
            lower.endsWith(".svg") -> "image/svg+xml"
            lower.endsWith(".ico") -> "image/x-icon"
            lower.endsWith(".woff2") -> "font/woff2"
            lower.endsWith(".woff") -> "font/woff"
            else -> "application/octet-stream"
        }
    }

    companion object {
        private const val WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

        @Volatile
        private var instance: LocalMigServer? = null

        @Volatile
        private var pendingAdminIdToken: String? = null

        @Volatile
        private var pendingAdminAccessToken: String? = null

        @Synchronized
        fun setPendingAdminToken(idToken: String?, accessToken: String?) {
            pendingAdminIdToken = idToken?.takeIf { it.isNotBlank() }
            pendingAdminAccessToken = accessToken?.takeIf { it.isNotBlank() }
        }

        fun hasPendingAdminToken(): Boolean {
            return !pendingAdminIdToken.isNullOrBlank() || !pendingAdminAccessToken.isNullOrBlank()
        }

        @Synchronized
        fun consumePendingAdminToken(): Pair<String?, String?>? {
            val idT = pendingAdminIdToken
            val accT = pendingAdminAccessToken
            if (idT.isNullOrBlank() && accT.isNullOrBlank()) {
                return null
            }
            pendingAdminIdToken = null
            pendingAdminAccessToken = null
            return Pair(idT, accT)
        }

        fun isRunning(): Boolean {
            val current = instance
            return current != null && current.running.get() && current.port > 0
        }

        @Synchronized
        fun ensureStarted(context: Context): Int {
            val current = instance
            if (current != null && current.port > 0) {
                return current.port
            }
            val server = LocalMigServer(context.applicationContext.assets)
            server.start()
            instance = server
            return server.port
        }

        @Synchronized
        fun stopInstance() {
            instance?.stop()
            instance = null
        }
    }
}
