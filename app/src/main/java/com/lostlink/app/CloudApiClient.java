package com.lostlink.app;

import android.os.Handler;
import android.os.Looper;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class CloudApiClient {
    public interface Callback {
        void onSuccess(JSONObject result);
        void onError(String message);
    }

    private static final ExecutorService EXECUTOR = Executors.newFixedThreadPool(2);
    private static final Handler MAIN_THREAD = new Handler(Looper.getMainLooper());

    private CloudApiClient() {
    }

    public static void post(String path, JSONObject body, String token, Callback callback) {
        request("POST", path, body, token, callback);
    }

    public static void put(String path, JSONObject body, String token, Callback callback) {
        request("PUT", path, body, token, callback);
    }

    public static void patch(String path, JSONObject body, String token, Callback callback) {
        request("PATCH", path, body, token, callback);
    }

    public static void delete(String path, String token, Callback callback) {
        request("DELETE", path, null, token, callback);
    }

    public static void get(String path, String token, Callback callback) {
        request("GET", path, null, token, callback);
    }

    public static void uploadMedia(byte[] content, String contentType, String token,
                                   Callback callback) {
        request("POST", "/api/v1/media", null, content, contentType, token, callback);
    }

    public static boolean isConfigured() {
        return BuildConfig.API_BASE_URL != null && !BuildConfig.API_BASE_URL.trim().isEmpty();
    }

    private static void request(String method, String path, JSONObject body, String token,
                                Callback callback) {
        request(method, path, body, null, null, token, callback);
    }

    private static void request(String method, String path, JSONObject body, byte[] rawBody,
                                String rawContentType, String token, Callback callback) {
        EXECUTOR.execute(() -> {
            HttpURLConnection connection = null;
            try {
                String baseUrl = BuildConfig.API_BASE_URL.trim();
                if (baseUrl.isEmpty()) {
                    throw new IOException("Cloud API URL is not configured.");
                }
                URL url = new URL(baseUrl.replaceAll("/+$", "") + path);
                if (!"https".equalsIgnoreCase(url.getProtocol())) {
                    throw new IOException("Cloud API must use HTTPS.");
                }
                connection = (HttpURLConnection) url.openConnection();
                connection.setRequestMethod(method);
                connection.setConnectTimeout(10000);
                connection.setReadTimeout(15000);
                connection.setRequestProperty("Accept", "application/json");
                if (token != null && !token.trim().isEmpty()) {
                    connection.setRequestProperty("Authorization", "Bearer " + token);
                }
                if (body != null || rawBody != null) {
                    connection.setDoOutput(true);
                    byte[] bytes;
                    if (body != null) {
                        connection.setRequestProperty("Content-Type",
                                "application/json; charset=utf-8");
                        bytes = body.toString().getBytes(StandardCharsets.UTF_8);
                    } else {
                        connection.setRequestProperty("Content-Type", rawContentType);
                        bytes = rawBody;
                    }
                    connection.setFixedLengthStreamingMode(bytes.length);
                    try (OutputStream output = connection.getOutputStream()) {
                        output.write(bytes);
                    }
                }

                int status = connection.getResponseCode();
                InputStream stream = status >= 200 && status < 300
                        ? connection.getInputStream() : connection.getErrorStream();
                String responseText = readResponse(stream);
                JSONObject result = responseText.isEmpty()
                        ? new JSONObject() : new JSONObject(responseText);
                if (status < 200 || status >= 300) {
                    String message = result.optString("error", "Cloud request failed (" + status + ").");
                    MAIN_THREAD.post(() -> callback.onError(message));
                    return;
                }
                MAIN_THREAD.post(() -> callback.onSuccess(result));
            } catch (IOException | JSONException exception) {
                String message = exception instanceof IOException
                        ? exception.getMessage() : "Cloud response was invalid.";
                MAIN_THREAD.post(() -> callback.onError(
                        message == null ? "Cloud request failed." : message));
            } finally {
                if (connection != null) connection.disconnect();
            }
        });
    }

    private static String readResponse(InputStream stream) throws IOException {
        if (stream == null) return "";
        StringBuilder response = new StringBuilder();
        try (BufferedReader reader = new BufferedReader(
                new InputStreamReader(stream, StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) response.append(line);
        }
        return response.toString();
    }
}
