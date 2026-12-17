package local.reader.app;

import android.app.Activity;
import android.content.ContentValues;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.MediaStore;
import android.util.Log;
import android.view.Window;
import android.webkit.ConsoleMessage;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;

/**
 * Thin platform wrapper for the shared reader build (apps/lab, built with
 * `vite build --base ./`). Everything a reader needs is inside the APK:
 *
 * - The page is served from https://appassets.androidplatform.net/app/ by
 *   shouldInterceptRequest, from assets/web. Every other request is refused,
 *   so the reader cannot reach the network and imported documents cannot pull
 *   in remote resources. The fixed https origin is a secure context
 *   (crypto.subtle) and keeps localStorage and IndexedDB across restarts.
 * - <input type=file> opens the Android document picker.
 * - Downloads made with <a download href=blob:...> (configuration and session
 *   exports) are passed to {@link Bridge#save} and written to Downloads.
 *
 * Nothing here changes the reading engine; platform facts are exposed only as
 * diagnostics on window.ReaderPlatform.
 */
public class MainActivity extends Activity {
    static final String TAG = "ReaderApp";
    static final String HOST = "appassets.androidplatform.net";
    static final String PREFIX = "/app/";
    static final String START = "https://" + HOST + PREFIX + "index.html";
    static final int PICK = 41;

    private WebView web;
    private ValueCallback<Uri[]> pending;

    private static final Map<String, String> MIME = new HashMap<>();
    static {
        MIME.put("html", "text/html"); MIME.put("htm", "text/html"); MIME.put("xhtml", "application/xhtml+xml");
        MIME.put("js", "text/javascript"); MIME.put("mjs", "text/javascript"); MIME.put("css", "text/css");
        MIME.put("json", "application/json"); MIME.put("txt", "text/plain"); MIME.put("xml", "application/xml");
        MIME.put("svg", "image/svg+xml"); MIME.put("png", "image/png"); MIME.put("jpg", "image/jpeg");
        MIME.put("ico", "image/x-icon"); MIME.put("woff2", "font/woff2"); MIME.put("webmanifest", "application/manifest+json");
    }

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        requestWindowFeature(Window.FEATURE_NO_TITLE);
        // Debug builds can be inspected from the computer (chrome://inspect or the
        // project's tools/device scripts) over USB; see docs/deployment.
        WebView.setWebContentsDebuggingEnabled(BuildConfigFlags.DEBUGGABLE(this));
        web = new WebView(this);
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setMediaPlaybackRequiresUserGesture(true);
        s.setTextZoom(100);

        web.addJavascriptInterface(new Bridge(), "ReaderPlatform");
        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
                return serve(req.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                // Stay inside the bundled reader; never open other pages in the app.
                return !HOST.equals(req.getUrl().getHost());
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                view.evaluateJavascript(DOWNLOAD_SHIM, null);
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(ConsoleMessage m) {
                Log.i(TAG, "console." + m.messageLevel().name().toLowerCase() + " " + m.sourceId() + ":" + m.lineNumber() + " " + m.message());
                return true;
            }

            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (pending != null) pending.onReceiveValue(null);
                pending = callback;
                chooseFile(params.getAcceptTypes());
                return true;
            }
        });

        Log.i(TAG, "start " + START + " device=" + Build.MANUFACTURER + "/" + Build.BRAND + "/" + Build.MODEL + " sdk=" + Build.VERSION.SDK_INT
                + " webview=" + webViewVersion());
        if (state != null) web.restoreState(state);
        else web.loadUrl(START);
    }

    private WebResourceResponse serve(Uri url) {
        String path = url.getPath();
        if (!HOST.equals(url.getHost()) || path == null || !path.startsWith(PREFIX) || path.contains("..")) {
            Log.w(TAG, "refused " + url);
            return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", null, new ByteArrayInputStream(new byte[0]));
        }
        String rel = path.substring(PREFIX.length());
        if (rel.isEmpty()) rel = "index.html";
        try {
            if (rel.equals("reader-compat.js")) {
                return new WebResourceResponse("text/javascript", "utf-8", 200, "OK", noCache(), getAssets().open("compat/reader-compat.js"));
            }
            if (rel.equals("index.html")) {
                // Load the wrapper's compatibility stand-ins before the shared build's scripts.
                String html = new String(readAll(getAssets().open("web/index.html")), StandardCharsets.UTF_8)
                        .replaceFirst("<head>", "<head>\n    <script src=\"./reader-compat.js\"></script>");
                return new WebResourceResponse("text/html", "utf-8", 200, "OK", noCache(), new ByteArrayInputStream(html.getBytes(StandardCharsets.UTF_8)));
            }
            InputStream in = getAssets().open("web/" + Uri.decode(rel));
            int dot = rel.lastIndexOf('.');
            String mime = dot < 0 ? null : MIME.get(rel.substring(dot + 1).toLowerCase());
            if (mime == null) mime = "application/octet-stream";
            return new WebResourceResponse(mime, mime.startsWith("text/") || mime.contains("json") || mime.contains("xml") ? "utf-8" : null,
                    200, "OK", noCache(), in);
        } catch (IOException e) {
            Log.w(TAG, "missing " + rel);
            return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", null, new ByteArrayInputStream(new byte[0]));
        }
    }

    private static Map<String, String> noCache() {
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-cache");
        return headers;
    }

    private static byte[] readAll(InputStream in) throws IOException {
        // InputStream.readAllBytes() exists only from Android 13; the app supports Android 11.
        try (InputStream src = in) {
            java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
            byte[] buf = new byte[16384];
            for (int n; (n = src.read(buf)) > 0; ) out.write(buf, 0, n);
            return out.toByteArray();
        }
    }

    /**
     * The system document picker lists nothing on some e-ink tablets (observed
     * 2026-12-16), so the wrapper first offers the files in its own Books folder
     * (Android/data/<application id>/files/Books, reachable from a computer over
     * USB), filtered by the input's accepted extensions, then the system picker.
     */
    private void chooseFile(String[] accept) {
        java.io.File dir = getExternalFilesDir("Books");
        if (dir != null && !dir.exists()) dir.mkdirs();
        java.util.List<java.io.File> files = new java.util.ArrayList<>();
        java.io.File[] all = dir == null ? null : dir.listFiles();
        if (all != null) for (java.io.File f : all) if (f.isFile() && accepted(f.getName(), accept)) files.add(f);
        files.sort((a, b) -> a.getName().compareToIgnoreCase(b.getName()));
        String[] items = new String[files.size() + 1];
        for (int i = 0; i < files.size(); i++) items[i] = files.get(i).getName();
        items[files.size()] = "Other location (system picker)…";
        new android.app.AlertDialog.Builder(this)
                .setTitle(files.isEmpty() ? "No files in Reader's Books folder" : "Books folder")
                .setItems(items, (d, which) -> {
                    if (which < files.size()) deliver(new Uri[]{Uri.fromFile(files.get(which))});
                    else systemPicker();
                })
                .setOnCancelListener(d -> deliver(null))
                .show();
        Log.i(TAG, "chooser: " + files.size() + " file(s) in " + dir);
    }

    private static boolean accepted(String name, String[] accept) {
        if (accept == null || accept.length == 0) return true;
        String lower = name.toLowerCase();
        boolean any = false;
        for (String a : accept) for (String part : a.split(",")) {
            String t = part.trim().toLowerCase();
            if (t.isEmpty()) continue;
            any = true;
            if (t.startsWith(".") && lower.endsWith(t)) return true;
            if (t.equals("text/plain") && lower.endsWith(".txt")) return true;
            if (t.equals("text/html") && (lower.endsWith(".html") || lower.endsWith(".htm"))) return true;
            if (t.equals("application/json") && lower.endsWith(".json")) return true;
            if (t.equals("*/*")) return true;
        }
        return !any;
    }

    private void systemPicker() {
        Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        i.addCategory(Intent.CATEGORY_OPENABLE);
        i.setType("*/*");
        try {
            startActivityForResult(i, PICK);
        } catch (Exception e) {
            deliver(null);
        }
    }

    private void deliver(Uri[] uris) {
        if (pending != null) pending.onReceiveValue(uris);
        pending = null;
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        if (request == PICK && pending != null) {
            Uri[] uris = result == RESULT_OK && data != null && data.getData() != null ? new Uri[]{data.getData()} : null;
            pending.onReceiveValue(uris);
            pending = null;
            return;
        }
        super.onActivityResult(request, result, data);
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        web.saveState(out);
    }

    @Override
    public void onBackPressed() {
        if (web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    private String webViewVersion() {
        android.content.pm.PackageInfo p = WebView.getCurrentWebViewPackage();
        return p == null ? "unknown" : p.packageName + " " + p.versionName;
    }

    /** Diagnostics and file saving for the page; no reading behaviour. */
    final class Bridge {
        @JavascriptInterface
        public String info() {
            return "{\"platform\":\"android\",\"manufacturer\":" + q(Build.MANUFACTURER) + ",\"brand\":" + q(Build.BRAND)
                    + ",\"model\":" + q(Build.MODEL) + ",\"sdk\":" + Build.VERSION.SDK_INT + ",\"webview\":" + q(webViewVersion())
                    + ",\"app\":" + q(BuildConfigFlags.versionName(MainActivity.this)) + "}";
        }

        @JavascriptInterface
        public boolean save(String name, String mime, String text) {
            String safe = name == null ? "export.txt" : name.replaceAll("[\\\\/:*?\"<>|]", "_");
            try {
                ContentValues v = new ContentValues();
                v.put(MediaStore.MediaColumns.DISPLAY_NAME, safe);
                v.put(MediaStore.MediaColumns.MIME_TYPE, mime == null || mime.isEmpty() ? "application/octet-stream" : mime);
                v.put(MediaStore.MediaColumns.RELATIVE_PATH, "Download/Reader");
                Uri uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
                if (uri == null) throw new IOException("MediaStore refused " + safe);
                try (OutputStream out = getContentResolver().openOutputStream(uri)) {
                    out.write(text.getBytes(StandardCharsets.UTF_8));
                }
                Log.i(TAG, "saved Download/Reader/" + safe + " (" + text.length() + " chars)");
                runOnUiThread(() -> Toast.makeText(MainActivity.this, "Saved to Download/Reader/" + safe, Toast.LENGTH_SHORT).show());
                return true;
            } catch (Exception e) {
                Log.e(TAG, "save failed " + safe, e);
                runOnUiThread(() -> Toast.makeText(MainActivity.this, "Could not save " + safe + ": " + e.getMessage(), Toast.LENGTH_LONG).show());
                return false;
            }
        }
    }

    private static String q(String s) {
        if (s == null) return "null";
        return "\"" + s.replace("\\", "\\\\").replace("\"", "\\\"") + "\"";
    }

    /**
     * The shared build saves files with a temporary <a download href="blob:...">.
     * The WebView has no download manager, so this shim reads the blob and hands
     * its text to the native bridge. It is installed by the wrapper only.
     */
    // The page's Content-Security-Policy does not allow fetch(blob:), so the shim
    // remembers each Blob given to URL.createObjectURL and reads it directly.
    static final String DOWNLOAD_SHIM = "(function(){if(window.__readerDownloadShim)return;window.__readerDownloadShim=true;"
            + "var blobs=new Map(),create=URL.createObjectURL,revoke=URL.revokeObjectURL;"
            + "URL.createObjectURL=function(o){var u=create.call(URL,o);if(o instanceof Blob)blobs.set(u,o);return u;};"
            + "URL.revokeObjectURL=function(u){blobs.delete(u);return revoke.call(URL,u);};"
            + "var click=HTMLAnchorElement.prototype.click;"
            + "HTMLAnchorElement.prototype.click=function(){"
            + "if(this.hasAttribute('download')&&blobs.has(this.href)){var n=this.download||'export.txt',b=blobs.get(this.href);"
            + "b.text().then(function(t){ReaderPlatform.save(n,b.type||'application/octet-stream',t);})"
            + ".catch(function(e){console.error('download shim: '+e);});return;}"
            + "return click.apply(this,arguments);};})();";
}
