package com.manicdolphin.tagforge

import android.media.MediaScannerConnection
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.WebView
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

/**
 * JS -> native calls. Every call is async: AndroidBridge.invoke(id, method, argsJson)
 * runs on a worker thread and answers with Native._done(id, resultJson) on the UI thread.
 */
class NativeBridge(private val act: MainActivity, private val web: WebView) {
    private val pool = Executors.newFixedThreadPool(3)
    private val main = Handler(Looper.getMainLooper())
    private val undoDir = File(act.filesDir, "undo")
    private val seq = AtomicInteger(0)

    @JavascriptInterface
    fun invoke(id: String, method: String, args: String) {
        pool.execute {
            val res = JSONObject()
            try {
                val r = dispatch(method, JSONObject(args))
                res.put("ok", true)
                res.put("r", r ?: JSONObject.NULL)
            } catch (e: Throwable) {
                res.put("ok", false)
                res.put("err", e.message ?: e.toString())
            }
            val js = "window.Native&&Native._done(" + JSONObject.quote(id) + "," + JSONObject.quote(res.toString()) + ")"
            main.post { web.evaluateJavascript(js, null) }
        }
    }

    private fun dispatch(m: String, a: JSONObject): Any? = when (m) {
        "hasAccess" -> Environment.isExternalStorageManager()
        "requestAccess" -> {
            main.post { act.requestAllFiles() }
            true
        }
        "roots" -> roots()
        "listAudio" -> listAudio(File(a.getString("path")), a.optBoolean("recursive", true), a.optBoolean("skipHidden", true))
        "sourceTags" -> sourceTags(File(a.getString("path")))
        "convert" -> {
            val out = File(a.getString("out"))
            var last = 0L
            val r = Converter.convert(File(a.getString("path")), out, b64(a.optString("tag", "")), a.optInt("quality", 0)) { frac ->
                val now = System.currentTimeMillis()
                if (now - last > 200) { last = now; main.post { web.evaluateJavascript("window.Conv&&Conv._progress($frac)", null) } }
            }
            mediaScan(out.absolutePath)
            JSONObject().put("out", out.absolutePath).put("size", r.bytes).put("mtime", out.lastModified()).put("seconds", r.seconds).put("rate", r.sampleRate)
        }
        "cancelConvert" -> { Converter.cancelled = true; true }
        "lameVersion" -> Lame.version()
        "takeHandoff" -> act.takeHandoff() ?: JSONObject.NULL
        "handBack" -> {
            fun list(k: String): List<String> { val ar = a.optJSONArray(k) ?: return emptyList(); return (0 until ar.length()).map { ar.getString(it) } }
            main.post { act.handBack(a.getString("to"), list("changed"), list("renFrom"), list("renTo")) }
            true
        }
        "listDir" -> listDir(File(a.getString("path")))
        "scan" -> scan(File(a.getString("path")), a.optBoolean("skipHidden", true))
        "exists" -> {
            val arr = a.getJSONArray("paths")
            val out = JSONArray()
            for (i in 0 until arr.length()) out.put(File(arr.getString(i)).exists())
            out
        }
        "writeTag" -> {
            val batch = a.optString("batch", "")
            val backup = if (batch.isNotEmpty()) {
                File(File(undoDir, safe(batch)), "${System.currentTimeMillis()}-${seq.incrementAndGet()}.bin")
            } else null
            val v1s = a.optString("v1", "")
            val r = Id3Io.writeTag(
                File(a.getString("path")), b64(a.getString("tag")), a.optString("v1mode", "keep"),
                if (v1s.isEmpty()) null else b64(v1s), backup
            )
            mediaScan(a.getString("path"))
            r
        }
        "restoreTag" -> {
            val r = Id3Io.restore(File(a.getString("path")), File(a.getString("backup")))
            mediaScan(a.getString("path"))
            r
        }
        "move" -> {
            val r = move(File(a.getString("from")), File(a.getString("to")), a.optBoolean("copy"), a.optBoolean("overwrite"))
            mediaScan(a.getString("from"), a.getString("to"))
            r
        }
        "delete" -> {
            val f = File(a.getString("path"))
            if (!f.isFile) throw IOException("Not a file")
            if (!f.delete()) throw IOException("Could not delete ${f.name}")
            mediaScan(f.absolutePath)
            true
        }
        "renameDir" -> renameDir(File(a.getString("from")), File(a.getString("to")))
        "rmdirIfEmpty" -> rmdirs(File(a.getString("path")), a.optString("stopAt", ""))
        "mkdirs" -> {
            val d = File(a.getString("path"))
            if (!d.isDirectory && !d.mkdirs()) throw IOException("Could not create folder")
            true
        }
        "writeFile" -> {
            val f = File(a.getString("path"))
            f.parentFile?.mkdirs()
            FileOutputStream(f).use { it.write(b64(a.getString("b64"))) }
            true
        }
        "http" -> http(a.getString("url"), a.optJSONObject("headers"), a.optBoolean("binary"))
        "openUrl" -> {
            val url = a.getString("url")
            main.post { act.openExternal(url) }
            true
        }
        "purgeBackups" -> purge(a.optJSONArray("keep"))
        else -> throw IllegalArgumentException("Unknown method $m")
    }

    /** Tell Android's media index about changed/moved files so other music apps see the new tags and names. */
    private val CONVERTIBLE = Regex(".*\\.(flac|m4a|mp4|m4b|aac)$", RegexOption.IGNORE_CASE)

    /** FLAC / M4A files under a folder: [[path, size, mtime], ...] */
    private fun listAudio(root: File, recursive: Boolean, skipHidden: Boolean): JSONArray {
        val out = JSONArray()
        val stack = ArrayDeque<File>()
        stack.addLast(root)
        while (stack.isNotEmpty()) {
            val d = stack.removeLast()
            val list = d.listFiles() ?: continue
            for (f in list.sortedBy { it.name.lowercase() }) {
                if (skipHidden && f.name.startsWith(".")) continue
                if (f.isDirectory) { if (recursive) stack.addLast(f) }
                else if (CONVERTIBLE.matches(f.name)) out.put(JSONArray().put(f.absolutePath).put(f.length()).put(f.lastModified()))
            }
        }
        return out
    }

    private fun sourceTags(f: File): JSONObject {
        val t = SourceTags.read(f)
        val pairs = JSONArray(); t.pairs.forEach { pairs.put(JSONArray().put(it.first).put(it.second)) }
        val pics = JSONArray()
        t.pics.forEach { pics.put(JSONObject().put("type", it.type).put("mime", it.mime).put("desc", it.desc).put("data", Base64.encodeToString(it.data, Base64.NO_WRAP))) }
        return JSONObject().put("pairs", pairs).put("pics", pics)
    }

    private fun mediaScan(vararg paths: String) {
        try {
            MediaScannerConnection.scanFile(act, arrayOf(*paths), null, null)
        } catch (e: Exception) {
            // best effort
        }
    }

    private fun b64(s: String): ByteArray = Base64.decode(s, Base64.DEFAULT)
    private fun safe(s: String) = s.replace(Regex("[^A-Za-z0-9_-]"), "_")

    private fun roots(): JSONArray {
        val out = JSONArray()
        val primary = Environment.getExternalStorageDirectory().absolutePath
        out.put(JSONObject().put("name", "Phone").put("path", primary))
        for (d in act.getExternalFilesDirs(null)) {
            if (d == null) continue
            val p = d.absolutePath
            val i = p.indexOf("/Android/")
            if (i <= 0) continue
            val root = p.substring(0, i)
            if (root == primary) continue
            out.put(JSONObject().put("name", "SD card").put("path", root))
        }
        return out
    }

    private fun listDir(d: File): JSONObject {
        val list = d.listFiles() ?: throw IOException("Cannot open ${d.absolutePath}")
        val dirs = JSONArray()
        val images = JSONArray()
        var mp3 = 0
        for (f in list) {
            if (f.isDirectory) dirs.put(f.name)
            else if (f.name.endsWith(".mp3", ignoreCase = true)) mp3++
            else if (f.name.substringAfterLast('.', "").lowercase() in IMAGES) images.put(f.name)
        }
        return JSONObject().put("dirs", dirs).put("mp3", mp3).put("images", images)
    }

    private fun scan(root: File, skipHidden: Boolean): JSONArray {
        val out = JSONArray()
        val stack = ArrayDeque<File>()
        stack.addLast(root)
        val androidDir = File(Environment.getExternalStorageDirectory(), "Android").absolutePath
        while (stack.isNotEmpty()) {
            val d = stack.removeLast()
            val list = d.listFiles() ?: continue
            for (f in list) {
                val n = f.name
                if (skipHidden && n.startsWith(".")) continue
                if (f.isDirectory) {
                    if (f.absolutePath != androidDir) stack.addLast(f)
                } else if (n.endsWith(".mp3", ignoreCase = true)) {
                    out.put(JSONArray().put(f.absolutePath).put(f.length()).put(f.lastModified()))
                }
            }
        }
        return out
    }

    /** Renames a folder (album folder) in place; everything inside goes with it. */
    private fun renameDir(from: File, to: File): Boolean {
        if (!from.isDirectory) throw IOException("Folder not found: ${from.name}")
        val caseOnly = from.absolutePath != to.absolutePath && from.absolutePath.equals(to.absolutePath, ignoreCase = true)
        if (to.exists() && !caseOnly) throw IOException("A folder called “${to.name}” is already there")
        to.parentFile?.let { if (!it.isDirectory && !it.mkdirs()) throw IOException("Could not create ${it.absolutePath}") }
        if (caseOnly) {
            val tmp = File(from.parentFile, from.name + ".tfcase")
            if (!from.renameTo(tmp)) throw IOException("Rename failed")
            if (!tmp.renameTo(to)) { tmp.renameTo(from); throw IOException("Rename failed") }
        } else if (!from.renameTo(to)) throw IOException("Could not rename “${from.name}”")
        // tell the media library: old paths are gone, new ones exist
        val news = to.walkTopDown().filter { it.isFile }.map { it.absolutePath }.toList()
        val olds = news.map { from.absolutePath + it.substring(to.absolutePath.length) }
        if (news.isNotEmpty()) mediaScan(*(news + olds).toTypedArray())
        return true
    }

    private fun move(from: File, to: File, copy: Boolean, overwrite: Boolean): JSONObject {
        if (!from.isFile) throw IOException("Source file not found")
        val caseOnly = from.absolutePath != to.absolutePath && from.absolutePath.equals(to.absolutePath, ignoreCase = true)
        if (to.exists() && !overwrite && !caseOnly) throw IOException("Target already exists")
        val parent = to.parentFile
        if (parent != null && !parent.isDirectory && !parent.mkdirs()) throw IOException("Could not create folder ${parent.absolutePath}")
        when {
            copy -> copyFile(from, to)
            caseOnly -> {
                val tmp = File(from.parentFile, from.name + ".tfcase")
                if (!from.renameTo(tmp)) throw IOException("Rename failed")
                if (!tmp.renameTo(to)) {
                    tmp.renameTo(from)
                    throw IOException("Rename failed")
                }
            }
            else -> {
                if (overwrite && to.exists() && !to.delete()) throw IOException("Could not replace existing file")
                if (!from.renameTo(to)) {
                    copyFile(from, to)
                    if (!from.delete()) throw IOException("Copied, but could not remove the original")
                }
            }
        }
        return JSONObject().put("size", to.length()).put("mtime", to.lastModified())
    }

    private fun copyFile(from: File, to: File) {
        FileInputStream(from).use { i -> FileOutputStream(to).use { o -> i.copyTo(o, 1 shl 20) } }
        if (to.length() != from.length()) {
            to.delete()
            throw IOException("Copy failed")
        }
    }

    private fun rmdirs(start: File, stopAt: String): Int {
        var d: File? = start
        var n = 0
        while (d != null && stopAt.isNotEmpty() && d.absolutePath != stopAt && d.absolutePath.startsWith("$stopAt/")) {
            val kids = d.list() ?: break
            if (kids.isNotEmpty() || !d.delete()) break
            n++
            d = d.parentFile
        }
        return n
    }

    private fun http(url: String, headers: JSONObject?, binary: Boolean): JSONObject {
        val conn = URL(url).openConnection() as HttpURLConnection
        try {
            conn.connectTimeout = 15000
            conn.readTimeout = 30000
            conn.instanceFollowRedirects = true
            conn.setRequestProperty("User-Agent", UA)
            if (headers != null) {
                val keys = headers.keys()
                while (keys.hasNext()) {
                    val k = keys.next()
                    conn.setRequestProperty(k, headers.getString(k))
                }
            }
            val code = conn.responseCode
            val stream = if (code >= 400) conn.errorStream else conn.inputStream
            val bytes = stream?.use { it.readBytes() } ?: ByteArray(0)
            val out = JSONObject().put("status", code)
            if (binary) {
                out.put("b64", Base64.encodeToString(bytes, Base64.NO_WRAP)).put("type", conn.contentType ?: "")
            } else {
                out.put("body", String(bytes, Charsets.UTF_8))
            }
            return out
        } finally {
            conn.disconnect()
        }
    }

    private fun purge(keep: JSONArray?): Boolean {
        val k = HashSet<String>()
        if (keep != null) for (i in 0 until keep.length()) k.add(safe(keep.getString(i)))
        undoDir.listFiles()?.forEach { if (it.name !in k) it.deleteRecursively() }
        return true
    }

    companion object {
        const val UA = "TagForge/1.5 ( https://github.com/manicdolphin/Tagforge )"
        val IMAGES = setOf("jpg", "jpeg", "png", "webp")
    }
}
