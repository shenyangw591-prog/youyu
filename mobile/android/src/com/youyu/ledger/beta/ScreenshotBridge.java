package com.youyu.ledger.beta;

import android.app.Activity;
import android.content.ClipData;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.AtomicFile;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.widget.Toast;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import javax.net.ssl.HttpsURLConnection;

public final class ScreenshotBridge {
    static final String SHARE_PATH = "/__shared_screenshots/";
    private static final String PROVIDER = "https://api.deepseek.com/chat/completions";
    private static final String KEY_ALIAS = "youyu-screenshots-api-key-v1";
    private static final int MAX_SHARES = 8;
    private static final int MAX_IMAGE_BYTES = 24 * 1024 * 1024;
    private static final int MAX_DATA_URL = 8 * 1024 * 1024;
    private final Activity activity;
    private final WebView web;
    private final Runnable picker;
    private final AtomicFile protectedKey;
    private final Map<String, Uri> shared = new LinkedHashMap<>();
    private final ExecutorService requests = Executors.newFixedThreadPool(2);
    private volatile boolean busy;
    private volatile boolean closed;

    ScreenshotBridge(Activity activity, WebView web, Runnable picker) {
        this.activity = activity;
        this.web = web;
        this.picker = picker;
        protectedKey = new AtomicFile(new File(activity.getFilesDir(), "screenshots-api-key.enc"));
    }

    synchronized void acceptShare(Intent intent) {
        if (intent == null || intent.getType() == null || !intent.getType().startsWith("image/")) return;
        Set<Uri> images = new LinkedHashSet<>();
        if (Intent.ACTION_SEND.equals(intent.getAction())) {
            Uri uri = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (uri != null) images.add(uri);
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction())) {
            java.util.ArrayList<Uri> uris = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (uris != null) images.addAll(uris);
        } else return;
        acceptImages(intent, images);
    }

    synchronized void acceptSelection(Intent data) {
        if (data == null) return;
        Set<Uri> images = new LinkedHashSet<>();
        if (data.getData() != null) images.add(data.getData());
        acceptImages(data, images);
    }

    private void acceptImages(Intent data, Set<Uri> images) {
        ClipData clips = data.getClipData();
        if (clips != null) for (int i = 0; i < clips.getItemCount(); i++) images.add(clips.getItemAt(i).getUri());
        for (Uri image : images) {
            if (shared.size() >= MAX_SHARES) break;
            if (image != null && "content".equals(image.getScheme()) && !shared.containsValue(image)) shared.put(UUID.randomUUID().toString(), image);
        }
        if (images.size() > MAX_SHARES) announce("一次最多接收 8 张截图");
        if (!shared.isEmpty()) web.evaluateJavascript("window.YouyuScreenshotsAvailable?.()", null);
    }

    @JavascriptInterface public void openPicker() { activity.runOnUiThread(picker); }

    @JavascriptInterface public synchronized String takeShared() {
        JSONArray files = new JSONArray();
        for (Map.Entry<String, Uri> item : shared.entrySet()) {
            String name = "分享截图";
            String mime = "";
            try {
                Uri uri = item.getValue();
                mime = activity.getContentResolver().getType(uri);
                try (Cursor cursor = activity.getContentResolver().query(uri, new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE}, null, null, null)) {
                    if (cursor != null && cursor.moveToFirst()) {
                        if (cursor.getString(0) != null) name = cursor.getString(0);
                        if (!cursor.isNull(1) && cursor.getLong(1) > MAX_IMAGE_BYTES) mime = "";
                    }
                }
            } catch (Exception ignored) { /* The WebView reports files that cannot be opened. */ }
            try { files.put(new JSONObject().put("id", item.getKey()).put("name", name).put("mime", mime == null ? "" : mime)); }
            catch (Exception ignored) { }
        }
        return files.toString();
    }

    @JavascriptInterface public synchronized boolean hasShared() { return !shared.isEmpty(); }

    @JavascriptInterface public synchronized void releaseShared(String ids) {
        try {
            JSONArray parsed = new JSONArray(ids);
            for (int i = 0; i < parsed.length(); i++) shared.remove(parsed.getString(i));
        } catch (Exception ignored) { }
    }

    WebResourceResponse sharedImage(String id) {
        Uri uri;
        synchronized (this) { uri = shared.get(id); }
        if (uri == null) return null;
        try (InputStream input = activity.getContentResolver().openInputStream(uri)) {
            byte[] image = readLimited(input, MAX_IMAGE_BYTES);
            String mime = imageMime(image);
            if (mime == null) return null;
            return new WebResourceResponse(mime, null, new ByteArrayInputStream(image));
        } catch (Exception ignored) { return null; }
    }

    private static String imageMime(byte[] bytes) {
        if (bytes.length < 12) return null;
        if ((bytes[0] & 0xff) == 0xff && (bytes[1] & 0xff) == 0xd8 && (bytes[2] & 0xff) == 0xff) return "image/jpeg";
        if ((bytes[0] & 0xff) == 0x89 && bytes[1] == 'P' && bytes[2] == 'N' && bytes[3] == 'G') return "image/png";
        if (bytes[0] == 'R' && bytes[1] == 'I' && bytes[2] == 'F' && bytes[3] == 'F' && bytes[8] == 'W' && bytes[9] == 'E' && bytes[10] == 'B' && bytes[11] == 'P') return "image/webp";
        return null;
    }

    boolean isBusy() { return busy; }
    @JavascriptInterface public void setBusy(boolean value) { busy = value; }
    @JavascriptInterface public void announce(String message) {
        if (message != null && message.length() < 100) activity.runOnUiThread(() -> Toast.makeText(activity, message, Toast.LENGTH_SHORT).show());
    }

    private SecretKey encryptionKey() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (store.containsAlias(KEY_ALIAS)) return (SecretKey) store.getKey(KEY_ALIAS, null);
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setKeySize(256).build());
        return generator.generateKey();
    }

    @JavascriptInterface public synchronized String saveKey(String value) {
        String key = value == null ? "" : value.trim();
        if (!key.matches("sk-[A-Za-z0-9_-]{16,120}")) return "请输入有效的 DeepSeek API Key";
        FileOutputStream output = null;
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, encryptionKey());
            JSONObject payload = new JSONObject()
                .put("iv", Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP))
                .put("ciphertext", Base64.encodeToString(cipher.doFinal(key.getBytes(StandardCharsets.UTF_8)), Base64.NO_WRAP));
            output = protectedKey.startWrite();
            output.write(payload.toString().getBytes(StandardCharsets.UTF_8));
            protectedKey.finishWrite(output);
            return "";
        } catch (Exception ignored) {
            if (output != null) protectedKey.failWrite(output);
            return "无法保存识别 Key，请稍后重试";
        }
    }

    private synchronized String readKey() throws Exception {
        if (protectedKey.getBaseFile().exists()) {
            JSONObject payload = new JSONObject(new String(protectedKey.readFully(), StandardCharsets.UTF_8));
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, encryptionKey(), new GCMParameterSpec(128, Base64.decode(payload.getString("iv"), Base64.NO_WRAP)));
            return new String(cipher.doFinal(Base64.decode(payload.getString("ciphertext"), Base64.NO_WRAP)), StandardCharsets.UTF_8);
        }
        int personal = activity.getResources().getIdentifier("youyu_capture_key", "raw", activity.getPackageName());
        if (personal == 0) return "";
        try (InputStream input = activity.getResources().openRawResource(personal)) {
            String bundled = new String(readLimited(input, 200), StandardCharsets.UTF_8).trim();
            return saveKey(bundled).isEmpty() ? bundled : "";
        }
    }

    @JavascriptInterface public boolean isConfigured() {
        try { return !readKey().isEmpty(); } catch (Exception ignored) { return false; }
    }

    @JavascriptInterface public void recognize(String id, String prompt, String dataUrl, boolean thinking) {
        if (closed || id == null || !id.matches("[a-f0-9-]{36}")) return;
        if (prompt == null || prompt.length() > 6000 || dataUrl == null || dataUrl.length() > MAX_DATA_URL || !dataUrl.startsWith("data:image/jpeg;base64,")) {
            reply(id, "error", "截图太大或格式不受支持", true);
            return;
        }
        requests.execute(() -> recognizeRequest(id, prompt, dataUrl, thinking));
    }

    private void recognizeRequest(String id, String prompt, String dataUrl, boolean thinking) {
        HttpsURLConnection connection = null;
        boolean mayHaveSubmitted = false;
        try {
            String key = readKey();
            if (key.isEmpty()) { reply(id, "error", "请先设置 DeepSeek API Key", true); return; }
            connection = (HttpsURLConnection) new URL(PROVIDER).openConnection();
            connection.setConnectTimeout(12000);
            connection.setReadTimeout(65000);
            connection.setInstanceFollowRedirects(false);
            connection.setRequestMethod("POST");
            connection.setDoOutput(true);
            connection.setRequestProperty("Authorization", "Bearer " + key);
            connection.setRequestProperty("Content-Type", "application/json");
            JSONArray parts = new JSONArray()
                .put(new JSONObject().put("type", "text").put("text", prompt))
                .put(new JSONObject().put("type", "image_url").put("image_url", new JSONObject().put("url", dataUrl).put("detail", "high")));
            JSONObject request = new JSONObject().put("model", "deepseek-flash").put("max_tokens", thinking ? 7200 : 4800)
                .put("thinking", new JSONObject().put("type", thinking ? "enabled" : "disabled"))
                .put("response_format", new JSONObject().put("type", "json_object"))
                .put("messages", new JSONArray().put(new JSONObject().put("role", "user").put("content", parts)));
            if (thinking) request.put("reasoning_effort", "low");
            byte[] content = request.toString().getBytes(StandardCharsets.UTF_8);
            connection.setFixedLengthStreamingMode(content.length);
            try (OutputStream output = connection.getOutputStream()) { mayHaveSubmitted = true; output.write(content); }
            int status = connection.getResponseCode();
            if (status != 200) {
                boolean refused = status == 400 || status == 401 || status == 402 || status == 403 || status == 413 || status == 422 || status == 429;
                reply(id, "error", serviceError(status), refused);
                return;
            }
            try (InputStream input = connection.getInputStream()) {
                JSONObject response = new JSONObject(new String(readLimited(input, 512 * 1024), StandardCharsets.UTF_8));
                JSONObject choice = response.getJSONArray("choices").getJSONObject(0);
                String text = choice.getJSONObject("message").optString("content", "").trim();
                if (!"stop".equals(choice.optString("finish_reason")) || text.isEmpty()) reply(id, "error", "服务已返回，但识别结果不完整。这部分截图不会自动重发。", false);
                else reply(id, "text", text, false);
            }
        } catch (Exception ignored) {
            reply(id, "error", mayHaveSubmitted ? "识别请求已发出，但结果未知。这部分截图不会自动重发。" : "识别服务暂时无法连接，请检查网络后重试", !mayHaveSubmitted);
        }
        finally { if (connection != null) connection.disconnect(); }
    }

    private static String serviceError(int status) {
        if (status == 401 || status == 403) return "识别 Key 不可用，请在导入记录里更新 Key";
        if (status == 402) return "DeepSeek 余额不足，充值后可重试";
        if (status == 429) return "识别服务繁忙，请稍后重试";
        return "识别服务暂时无法处理这张截图（" + status + "）";
    }

    private void reply(String id, String field, String value, boolean rejected) {
        if (closed) return;
        try {
            String payload = new JSONObject().put(field, value).put("rejected", rejected).toString().replace("\u2028", "\\u2028").replace("\u2029", "\\u2029");
            activity.runOnUiThread(() -> {
                if (!closed) web.evaluateJavascript("window.YouyuScreenshotResult?.(" + JSONObject.quote(id) + "," + payload + ")", null);
            });
        } catch (Exception ignored) { }
    }

    private static byte[] readLimited(InputStream input, int limit) throws Exception {
        if (input == null) throw new IllegalStateException();
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        int count;
        while ((count = input.read(buffer)) != -1) {
            if (bytes.size() + count > limit) throw new IllegalStateException();
            bytes.write(buffer, 0, count);
        }
        return bytes.toByteArray();
    }

    void close() { closed = true; requests.shutdownNow(); }
}
