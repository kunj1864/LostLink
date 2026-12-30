package com.lostlink.app;

import android.content.Context;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.widget.ImageView;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Loads shared cloud media into the device cache while preserving local offline media URIs. */
public final class CloudMediaClient {
    private static final long MAX_IMAGE_BYTES = 2L * 1024L * 1024L;
    private static final ExecutorService EXECUTOR = Executors.newFixedThreadPool(2);
    private static final Handler MAIN_THREAD = new Handler(Looper.getMainLooper());

    private CloudMediaClient() {
    }

    public static void loadImage(Context context, ImageView image, String value,
                                 int placeholder, String token) {
        image.setImageResource(placeholder);
        image.setTag(value);
        if (value == null || value.trim().isEmpty()) return;

        String url = resolveUrl(value);
        if (url == null) {
            try {
                image.setImageURI(Uri.parse(value));
            } catch (SecurityException | IllegalArgumentException exception) {
                image.setImageResource(placeholder);
            }
            return;
        }

        Context appContext = context.getApplicationContext();
        EXECUTOR.execute(() -> {
            try {
                File cached = cachedFile(appContext, url);
                if (!cached.isFile()) download(url, token, cached);
                MAIN_THREAD.post(() -> {
                    if (url.equals(resolveUrl(String.valueOf(image.getTag())))) {
                        image.setImageURI(Uri.fromFile(cached));
                    }
                });
            } catch (IOException exception) {
                MAIN_THREAD.post(() -> {
                    if (url.equals(resolveUrl(String.valueOf(image.getTag())))) {
                        image.setImageResource(placeholder);
                    }
                });
            }
        });
    }

    public static String resolveUrl(String value) {
        if (value == null || value.trim().isEmpty()) return null;
        if (value.startsWith("/api/v1/media/")) {
            String base = BuildConfig.API_BASE_URL == null ? "" : BuildConfig.API_BASE_URL.trim();
            if (base.isEmpty()) return null;
            return base.replaceAll("/+$", "") + value;
        }
        Uri uri = Uri.parse(value);
        String scheme = uri.getScheme();
        return "http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme)
                ? value : null;
    }

    public static boolean isCloudMediaUri(String value) {
        String url = resolveUrl(value);
        String base = BuildConfig.API_BASE_URL == null ? "" : BuildConfig.API_BASE_URL.trim();
        return url != null && !base.isEmpty()
                && url.startsWith(base.replaceAll("/+$", "") + "/api/v1/media/");
    }

    private static File cachedFile(Context context, String url) throws IOException {
        File directory = new File(context.getCacheDir(), "cloud-media");
        if (!directory.isDirectory() && !directory.mkdirs()) {
            throw new IOException("Could not create the cloud media cache.");
        }
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256")
                    .digest(url.getBytes(StandardCharsets.UTF_8));
            StringBuilder name = new StringBuilder();
            for (byte value : digest) {
                name.append(String.format(Locale.ROOT, "%02x", value & 0xff));
            }
            return new File(directory, name + ".image");
        } catch (NoSuchAlgorithmException exception) {
            throw new IllegalStateException("SHA-256 is unavailable.", exception);
        }
    }

    private static void download(String url, String token, File target) throws IOException {
        HttpURLConnection connection = null;
        File partial = new File(target.getPath() + ".part");
        try {
            connection = (HttpURLConnection) new URL(url).openConnection();
            connection.setConnectTimeout(10000);
            connection.setReadTimeout(20000);
            connection.setRequestProperty("Accept", "image/jpeg,image/png,image/webp");
            if (token != null && !token.trim().isEmpty()) {
                connection.setRequestProperty("Authorization", "Bearer " + token);
            }
            int status = connection.getResponseCode();
            if (status < 200 || status >= 300) {
                throw new IOException("Cloud image request failed (" + status + ").");
            }
            long length = connection.getContentLength();
            if (length > MAX_IMAGE_BYTES) throw new IOException("Cloud image is too large.");
            try (InputStream input = connection.getInputStream();
                 FileOutputStream output = new FileOutputStream(partial)) {
                byte[] buffer = new byte[8192];
                long total = 0;
                int count;
                while ((count = input.read(buffer)) != -1) {
                    total += count;
                    if (total > MAX_IMAGE_BYTES) throw new IOException("Cloud image is too large.");
                    output.write(buffer, 0, count);
                }
            }
            if (!partial.renameTo(target)) {
                throw new IOException("Could not save the cloud image.");
            }
        } finally {
            if (connection != null) connection.disconnect();
            if (partial.exists()) partial.delete();
        }
    }
}
