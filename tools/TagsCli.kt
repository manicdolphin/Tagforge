// Desktop helper for dev-server.js: prints SourceTags as JSON (same shape as the app's "sourceTags" bridge call).
import com.manicdolphin.tagforge.SourceTags
import java.io.File
fun q(s: String) = "\"" + s.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "\\n").replace("\r", "\\r") + "\""
fun main(a: Array<String>) {
    val t = SourceTags.read(File(a[0]))
    val enc = java.util.Base64.getEncoder()
    println("{\"pairs\":[" + t.pairs.joinToString(",") { "[" + q(it.first) + "," + q(it.second) + "]" } + "],\"pics\":[" +
        t.pics.joinToString(",") { "{\"type\":${it.type},\"mime\":${q(it.mime)},\"desc\":${q(it.desc)},\"data\":\"${enc.encodeToString(it.data)}\"}" } + "]}")
}
