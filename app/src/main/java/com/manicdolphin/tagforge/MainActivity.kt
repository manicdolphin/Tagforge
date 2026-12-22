package com.manicdolphin.tagforge

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.net.Uri
import android.os.Bundle
import android.provider.Settings
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import org.json.JSONArray
import org.json.JSONObject
import androidx.webkit.WebViewAssetLoader

/**
 * Hosts the TagForge web UI (assets/www) in a WebView.
 *  - https://appassets.androidplatform.net/assets/...  -> bundled UI files
 *  - https://appassets.androidplatform.net/fs/...      -> local file reads (FsServer)
 *  - window.AndroidBridge                               -> file writes, renames, HTTP (NativeBridge)
 */
class MainActivity : Activity() {
    private lateinit var web: WebView
    private lateinit var loader: WebViewAssetLoader
    private var fileCallback: ValueCallback<Array<Uri>>? = null

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        web = WebView(this)
        web.setBackgroundColor(0xFF0E1013.toInt())
        setContentView(web)

        if ((applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            WebView.setWebContentsDebuggingEnabled(true)
        }

        loader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        val s = web.settings
        s.javaScriptEnabled = true
        s.domStorageEnabled = true
        s.allowFileAccess = false
        s.allowContentAccess = true
        s.mediaPlaybackRequiresUserGesture = false
        s.textZoom = 100

        web.addJavascriptInterface(NativeBridge(this, web), "AndroidBridge")

        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                val u = request.url
                if (u.host == HOST && (u.path ?: "").startsWith("/fs/")) {
                    return FsServer.handle(u, request.requestHeaders ?: emptyMap())
                }
                return loader.shouldInterceptRequest(u)
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val u = request.url
                if (u.host == HOST) return false
                openExternal(u.toString())
                return true
            }
        }

        web.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView,
                filePathCallback: ValueCallback<Array<Uri>>,
                fileChooserParams: FileChooserParams
            ): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = filePathCallback
                return try {
                    startActivityForResult(fileChooserParams.createIntent(), REQ_FILE)
                    true
                } catch (e: Exception) {
                    fileCallback = null
                    false
                }
            }
        }

        takeIntent(intent)
        web.loadUrl("https://$HOST/assets/www/index.html")
    }

    // ---- hand-off from Archive Player: open these files in the editor, then send the results back ----
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        takeIntent(intent)   // onResume follows and the page picks it up
    }

    private fun takeIntent(i: Intent?) {
        if (i == null || i.action != ACTION_EDIT) return
        val paths = i.getStringArrayListExtra("paths") ?: return
        val o = JSONObject()
        o.put("paths", JSONArray(paths.filter { it.startsWith("/") }))
        o.put("returnTo", i.getStringExtra("returnTo") ?: "")
        o.put("label", i.getStringExtra("returnLabel") ?: "")
        pendingHandoff = o
        i.action = null
    }

    fun takeHandoff(): JSONObject? { val o = pendingHandoff; pendingHandoff = null; return o }

    /** Bring the calling app back to the front with what changed. */
    fun handBack(pkg: String, changed: List<String>, from: List<String>, to: List<String>): Boolean {
        if (pkg != PLAYER_PKG) return false
        val i = Intent(PLAYER_ACTION).setClassName(PLAYER_PKG, "$PLAYER_PKG.MainActivity")
            .putStringArrayListExtra("changed", ArrayList(changed))
            .putStringArrayListExtra("from", ArrayList(from))
            .putStringArrayListExtra("to", ArrayList(to))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        return try { startActivity(i); true } catch (e: Exception) { false }
    }

    fun openExternal(url: String) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (e: Exception) {
            // no browser available
        }
    }

    fun requestAllFiles() {
        try {
            startActivity(Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, Uri.parse("package:$packageName")))
        } catch (e: Exception) {
            startActivity(Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION))
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == REQ_FILE) {
            fileCallback?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data))
            fileCallback = null
            return
        }
        @Suppress("DEPRECATION")
        super.onActivityResult(requestCode, resultCode, data)
    }

    override fun onResume() {
        super.onResume()
        if (::web.isInitialized) web.evaluateJavascript("window.App&&App.onResume&&App.onResume()", null)
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        web.evaluateJavascript("(window.App&&App.onBack())?'1':'0'") { r ->
            if (r != "\"1\"") moveTaskToBack(true)
        }
    }

    override fun onDestroy() {
        if (::web.isInitialized) web.destroy()
        super.onDestroy()
    }

    companion object {
        const val HOST = "appassets.androidplatform.net"
        const val REQ_FILE = 42
        const val ACTION_EDIT = "com.manicdolphin.tagforge.EDIT"
        const val PLAYER_PKG = "com.manicdolphin.archiveplayer"
        const val PLAYER_ACTION = "com.manicdolphin.archiveplayer.TAGS_EDITED"
        @Volatile var pendingHandoff: JSONObject? = null
    }
}
