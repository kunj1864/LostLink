package com.lostlink.app;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.drawable.Drawable;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.database.sqlite.SQLiteException;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Pulls public cloud reports into SQLite and uploads queued local report changes. */
public final class CloudItemSync {
    public interface Listener {
        void onError(String message);
        default void onItemsUpdated() { }
    }

    private static final ExecutorService DATABASE_EXECUTOR = Executors.newSingleThreadExecutor();
    private static final ExecutorService MEDIA_EXECUTOR = Executors.newSingleThreadExecutor();
    private static final Handler MAIN_THREAD = new Handler(Looper.getMainLooper());
    private static final Set<Long> IN_FLIGHT = Collections.synchronizedSet(new HashSet<>());

    private CloudItemSync() {
    }

    public static void refresh(Context context, String token, Listener listener) {
        if (!CloudApiClient.isConfigured()) return;
        Context appContext = context.getApplicationContext();
        pullItems(appContext, token, listener);
    }

    public static void uploadPending(Context context, String email, String token, Listener listener) {
        uploadPending(context, email, token, listener, null);
    }

    public static void uploadPending(Context context, String email, String token,
                                     Listener listener, Runnable onComplete) {
        if (!CloudApiClient.isConfigured() || email == null || email.trim().isEmpty()
                || token == null || token.trim().isEmpty()) {
            if (onComplete != null) MAIN_THREAD.post(onComplete);
            return;
        }
        Context appContext = context.getApplicationContext();
        DATABASE_EXECUTOR.execute(() -> {
            ArrayList<LostItem> pending;
            try (LostLinkDatabase database = new LostLinkDatabase(appContext)) {
                pending = database.findPendingCloudItems(email);
            } catch (SQLiteException exception) {
                reportError(listener, "Could not read reports waiting to sync.");
                if (onComplete != null) MAIN_THREAD.post(onComplete);
                return;
            }
            uploadNext(appContext, token, listener, pending, 0, onComplete);
        });
    }

    public static void importExistingReports(Context context, String email, String token,
                                             Listener listener) {
        if (!CloudApiClient.isConfigured()) return;
        Context appContext = context.getApplicationContext();
        DATABASE_EXECUTOR.execute(() -> {
            try (LostLinkDatabase database = new LostLinkDatabase(appContext)) {
                database.queueLocalItemsForCloudImport(email,
                        new AuthStore(appContext).getDisplayName());
            } catch (SQLiteException exception) {
                reportError(listener, "Could not queue existing reports for cloud import.");
                return;
            }
            uploadPending(appContext, email, token, listener, () ->
                    CloudRecordSync.uploadPending(appContext, email, token,
                            new AuthStore(appContext).isAdmin(),
                            listener, null));
        });
    }

    private static void pullItems(Context context, String token, Listener listener) {
        CloudApiClient.get("/api/v1/items", token, new CloudApiClient.Callback() {
            @Override
            public void onSuccess(JSONObject result) {
                JSONArray items = result.optJSONArray("items");
                if (items == null) {
                    reportError(listener, "The cloud item response was invalid.");
                    return;
                }
                DATABASE_EXECUTOR.execute(() -> {
                    try (LostLinkDatabase database = new LostLinkDatabase(context)) {
                        for (int index = 0; index < items.length(); index++) {
                            JSONObject cloudItem = items.optJSONObject(index);
                            if (cloudItem == null) continue;
                            String cloudId = cloudItem.optString("_id", "");
                            if (cloudId.isEmpty()) continue;
                            database.upsertCloudItem(fromJson(cloudItem), cloudId);
                        }
                        JSONArray deletedItemIds = result.optJSONArray("deletedItemIds");
                        if (deletedItemIds != null) {
                            for (int index = 0; index < deletedItemIds.length(); index++) {
                                database.deleteCloudItem(deletedItemIds.optString(index, ""));
                            }
                        }
                        if (listener != null) {
                            MAIN_THREAD.post(listener::onItemsUpdated);
                        }
                    } catch (JSONException | SQLiteException exception) {
                        reportError(listener, "Could not cache cloud reports on this device.");
                    }
                });
            }

            @Override
            public void onError(String message) {
                reportError(listener, message);
            }
        });
    }

    private static void uploadNext(Context context, String token, Listener listener,
                                   ArrayList<LostItem> items, int index, Runnable onComplete) {
        if (index >= items.size()) {
            if (onComplete != null) MAIN_THREAD.post(onComplete);
            return;
        }
        LostItem item = items.get(index);
        if (!IN_FLIGHT.add(item.id)) {
            uploadNext(context, token, listener, items, index + 1, onComplete);
            return;
        }

        JSONObject body;
        try {
            body = toJson(item);
        } catch (JSONException exception) {
            IN_FLIGHT.remove(item.id);
            reportError(listener, "Could not prepare a report for cloud sync.");
            uploadNext(context, token, listener, items, index + 1, onComplete);
            return;
        }

        Runnable mediaFailed = () -> {
            IN_FLIGHT.remove(item.id);
            uploadNext(context, token, listener, items, index + 1, onComplete);
        };
        uploadMediaField(context, item.photoUri, "photoUri", token, body, listener, () ->
                uploadMediaField(context, item.videoUri, "videoUri", token, body, listener, () -> {
                    try {
                        body.put("clientId", itemClientId(body));
                    } catch (JSONException exception) {
                        reportError(listener, "Could not prepare a report for cloud sync.");
                        mediaFailed.run();
                        return;
                    }
                    sendItem(context, token, listener, items, index, onComplete, item, body);
                }, mediaFailed), mediaFailed);
    }

    private static void sendItem(Context context, String token, Listener listener,
                                 ArrayList<LostItem> items, int index, Runnable onComplete,
                                 LostItem item, JSONObject body) {
        CloudApiClient.Callback callback = new CloudApiClient.Callback() {
            @Override
            public void onSuccess(JSONObject result) {
                JSONObject cloudItem = result.optJSONObject("item");
                String cloudId = cloudItem == null ? "" : cloudItem.optString("_id", "");
                if (cloudId.isEmpty()) {
                    IN_FLIGHT.remove(item.id);
                    reportError(listener, "The cloud did not return a report identifier.");
                    uploadNext(context, token, listener, items, index + 1, onComplete);
                    return;
                }
                String status = cloudItem.optString("status", item.status);
                String reviewStatus = cloudItem.optString("reviewStatus", item.reviewStatus);
                DATABASE_EXECUTOR.execute(() -> {
                    try (LostLinkDatabase database = new LostLinkDatabase(context)) {
                        database.markItemCloudSynced(item.id, cloudId, status, reviewStatus);
                        if (listener != null) {
                            MAIN_THREAD.post(listener::onItemsUpdated);
                        }
                    } catch (SQLiteException exception) {
                        reportError(listener, "The report uploaded, but its local sync status could not be saved.");
                    } finally {
                        IN_FLIGHT.remove(item.id);
                    }
                    uploadNext(context, token, listener, items, index + 1, onComplete);
                });
            }

            @Override
            public void onError(String message) {
                IN_FLIGHT.remove(item.id);
                reportError(listener, message);
                uploadNext(context, token, listener, items, index + 1, onComplete);
            }
        };

        if (item.cloudId == null || item.cloudId.trim().isEmpty()) {
            CloudApiClient.post("/api/v1/items", body, token, callback);
        } else {
            CloudApiClient.put("/api/v1/items/" + Uri.encode(item.cloudId), body, token, callback);
        }
    }

    private static JSONObject toJson(LostItem item) throws JSONException {
        JSONObject json = new JSONObject();
        json.put("type", item.type);
        json.put("name", item.name);
        json.put("category", item.category);
        json.put("description", item.description);
        json.put("reportDate", item.reportDate);
        json.put("location", item.location);
        json.put("area", item.area);
        json.put("district", item.district);
        json.put("taluka", item.taluka);
        json.put("ownershipProof", item.ownershipProof);
        json.put("findingEvidence", item.findingEvidence);
        json.put("contactPhone", item.contactPhone);
        json.put("photoUri", "");
        json.put("videoUri", "");
        return json;
    }

    private static void uploadMediaField(Context context, String uriValue, String field,
                                         String token, JSONObject body, Listener listener,
                                         Runnable onReady, Runnable onError) {
        if (uriValue == null || uriValue.trim().isEmpty()) {
            onReady.run();
            return;
        }
        if (isCloudMediaUri(uriValue)) {
            try {
                body.put(field, uriValue);
                onReady.run();
            } catch (JSONException exception) {
                reportError(listener, "Could not prepare report media for cloud sync.");
                onError.run();
            }
            return;
        }

        MEDIA_EXECUTOR.execute(() -> {
            MediaPayload payload;
            try {
                payload = readMedia(context, uriValue);
            } catch (IOException | IllegalArgumentException exception) {
                reportError(listener, exception.getMessage() == null
                        ? "Could not read the selected report media." : exception.getMessage());
                onError.run();
                return;
            }
            CloudApiClient.uploadMedia(payload.content, payload.contentType, token,
                    new CloudApiClient.Callback() {
                        @Override
                        public void onSuccess(JSONObject result) {
                            JSONObject media = result.optJSONObject("media");
                            String mediaUri = media == null ? "" : media.optString("uri", "");
                            if (mediaUri.isEmpty()) {
                                reportError(listener, "Cloud storage did not return a media URL.");
                                onError.run();
                                return;
                            }
                            try {
                                body.put(field, mediaUri);
                                onReady.run();
                            } catch (JSONException exception) {
                                reportError(listener, "Could not prepare report media for cloud sync.");
                                onError.run();
                            }
                        }

                        @Override
                        public void onError(String message) {
                            reportError(listener, message);
                            onError.run();
                        }
                    });
        });
    }

    private static final class MediaPayload {
        final byte[] content;
        final String contentType;

        MediaPayload(byte[] content, String contentType) {
            this.content = content;
            this.contentType = contentType;
        }
    }

    private static MediaPayload readMedia(Context context, String value) throws IOException {
        Uri uri = Uri.parse(value);
        if ("android.resource".equalsIgnoreCase(uri.getScheme())) {
            String type = uri.getPathSegments().size() > 0 ? uri.getPathSegments().get(0) : "";
            String name = uri.getPathSegments().size() > 1 ? uri.getPathSegments().get(1) : "";
            int resourceId = context.getResources().getIdentifier(
                    name, type, context.getPackageName());
            Drawable drawable = resourceId == 0 ? null : context.getDrawable(resourceId);
            if (drawable == null) throw new IOException("Could not read the selected demo photo.");
            Bitmap bitmap = Bitmap.createBitmap(512, 512, Bitmap.Config.ARGB_8888);
            Canvas canvas = new Canvas(bitmap);
            drawable.setBounds(0, 0, canvas.getWidth(), canvas.getHeight());
            drawable.draw(canvas);
            ByteArrayOutputStream output = new ByteArrayOutputStream();
            bitmap.compress(Bitmap.CompressFormat.PNG, 100, output);
            bitmap.recycle();
            return new MediaPayload(output.toByteArray(), "image/png");
        }

        String contentType = context.getContentResolver().getType(uri);
        if (contentType == null) contentType = inferContentType(uri);
        boolean image = "image/jpeg".equals(contentType) || "image/png".equals(contentType)
                || "image/webp".equals(contentType);
        boolean video = contentType != null && contentType.startsWith("video/");
        if (!image && !video) {
            throw new IOException("Choose a JPG, PNG, WEBP photo or a video file.");
        }
        int limit = image ? 2 * 1024 * 1024 : 10 * 1024 * 1024;
        try (InputStream input = context.getContentResolver().openInputStream(uri);
             ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            if (input == null) throw new IOException("Could not open the selected media file.");
            byte[] buffer = new byte[8192];
            int total = 0;
            int count;
            while ((count = input.read(buffer)) != -1) {
                total += count;
                if (total > limit) {
                    throw new IOException(image
                            ? "Images must be 2 MB or smaller."
                            : "Videos must be 10 MB or smaller.");
                }
                output.write(buffer, 0, count);
            }
            return new MediaPayload(output.toByteArray(), contentType);
        }
    }

    private static String inferContentType(Uri uri) {
        String path = uri.toString().toLowerCase(java.util.Locale.ROOT);
        if (path.endsWith(".jpg") || path.endsWith(".jpeg")) return "image/jpeg";
        if (path.endsWith(".png")) return "image/png";
        if (path.endsWith(".webp")) return "image/webp";
        if (path.endsWith(".mp4")) return "video/mp4";
        if (path.endsWith(".webm")) return "video/webm";
        if (path.endsWith(".mov")) return "video/quicktime";
        return null;
    }

    private static String itemClientId(JSONObject item) throws JSONException {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256")
                    .digest(item.toString().getBytes(StandardCharsets.UTF_8));
            StringBuilder id = new StringBuilder("item_");
            for (byte value : digest) {
                id.append(String.format(java.util.Locale.ROOT, "%02x", value & 0xff));
            }
            return id.toString();
        } catch (NoSuchAlgorithmException exception) {
            throw new IllegalStateException("SHA-256 is unavailable.", exception);
        }
    }

    private static boolean isCloudMediaUri(String value) {
        if (value.startsWith("/api/v1/media/")) return true;
        Uri uri = Uri.parse(value);
        String scheme = uri.getScheme();
        return "https".equalsIgnoreCase(scheme) || "http".equalsIgnoreCase(scheme);
    }

    static LostItem fromJson(JSONObject json) throws JSONException {
        String status = readString(json, "status", "Pending");
        String reviewStatus = readString(json, "reviewStatus", "Pending");
        return new LostItem(0L,
                readString(json, "type", "FOUND"),
                readString(json, "name", ""),
                readString(json, "category", ""),
                readString(json, "description", ""),
                readString(json, "reportDate", ""),
                readString(json, "location", ""),
                readString(json, "area", ""),
                readString(json, "district", ""),
                readString(json, "taluka", ""),
                readString(json, "ownershipProof", ""),
                readString(json, "findingEvidence", ""),
                readString(json, "contactPhone", ""),
                readString(json, "photoUri", ""),
                readString(json, "videoUri", ""),
                readString(json, "reporterEmail", ""),
                readString(json, "reporterName", ""),
                status, reviewStatus, readString(json, "_id", ""), "synced");
    }

    private static String readString(JSONObject json, String key, String fallback)
            throws JSONException {
        return json.isNull(key) ? fallback : json.getString(key);
    }

    private static void reportError(Listener listener, String message) {
        if (listener == null) return;
        String safeMessage = message == null || message.trim().isEmpty()
                ? "Cloud sync failed." : message;
        MAIN_THREAD.post(() -> listener.onError(safeMessage));
    }
}
