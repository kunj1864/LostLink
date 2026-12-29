package com.lostlink.app;

import android.content.Context;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.database.sqlite.SQLiteException;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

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
        json.put("photoUri", globallyAvailableUri(item.photoUri));
        json.put("videoUri", globallyAvailableUri(item.videoUri));
        json.put("clientId", itemClientId(json));
        return json;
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

    private static String globallyAvailableUri(String value) {
        if (value == null || value.trim().isEmpty()) return "";
        Uri uri = Uri.parse(value);
        String scheme = uri.getScheme();
        return "https".equalsIgnoreCase(scheme) || "http".equalsIgnoreCase(scheme)
                ? value : "";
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
