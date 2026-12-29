package com.lostlink.app;

import android.content.ContentValues;
import android.content.Context;
import android.database.sqlite.SQLiteException;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;

import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Uploads locally queued claims, messages, feedback, and cloud notification changes. */
public final class CloudRecordSync {
    private static final ExecutorService DATABASE_EXECUTOR = Executors.newSingleThreadExecutor();
    private static final Handler MAIN_THREAD = new Handler(Looper.getMainLooper());
    private static final Set<String> IN_FLIGHT = Collections.synchronizedSet(new HashSet<>());
    private static final String[] RECORD_TYPES = {
            "claims", "messages", "feedback", "notifications"
    };

    private CloudRecordSync() {
    }

    public static void uploadPending(Context context, String email, String token, boolean isAdmin,
                                     CloudItemSync.Listener listener, Runnable onComplete) {
        if (!CloudApiClient.isConfigured() || email == null || email.trim().isEmpty()
                || token == null || token.trim().isEmpty()) {
            if (onComplete != null) MAIN_THREAD.post(onComplete);
            return;
        }
        Context appContext = context.getApplicationContext();
        syncType(appContext, email, token, isAdmin, listener, onComplete, 0);
    }

    private static void syncType(Context context, String email, String token, boolean isAdmin,
                                 CloudItemSync.Listener listener, Runnable onComplete,
                                 int typeIndex) {
        if (typeIndex >= RECORD_TYPES.length) {
            if (onComplete != null) MAIN_THREAD.post(onComplete);
            return;
        }
        String type = RECORD_TYPES[typeIndex];
        DATABASE_EXECUTOR.execute(() -> {
            ArrayList<ContentValues> records;
            try (LostLinkDatabase database = new LostLinkDatabase(context)) {
                records = database.findPendingCloudRecords(type, email, isAdmin);
            } catch (SQLiteException exception) {
                reportError(listener, "Could not read " + type + " waiting to sync.");
                syncType(context, email, token, isAdmin, listener, onComplete, typeIndex + 1);
                return;
            }
            uploadRecord(context, email, token, isAdmin, listener, onComplete,
                    typeIndex, type, records, 0);
        });
    }

    private static void uploadRecord(Context context, String email, String token, boolean isAdmin,
                                     CloudItemSync.Listener listener, Runnable onComplete,
                                     int typeIndex, String type, ArrayList<ContentValues> records,
                                     int index) {
        if (index >= records.size()) {
            syncType(context, email, token, isAdmin, listener, onComplete, typeIndex + 1);
            return;
        }
        ContentValues row = records.get(index);
        long localId = row.getAsLong("local_id");
        String flightKey = type + ":" + localId;
        if (!IN_FLIGHT.add(flightKey)) {
            uploadRecord(context, email, token, isAdmin, listener, onComplete,
                    typeIndex, type, records, index + 1);
            return;
        }

        try {
            if ("claims".equals(type)) {
                uploadClaim(context, email, token, isAdmin, listener, onComplete,
                        typeIndex, type, records, index, row, flightKey);
            } else if ("messages".equals(type)) {
                JSONObject body = new JSONObject();
                body.put("recipientEmail", value(row, "recipient_email"));
                body.put("message", value(row, "message"));
                body.put("clientId", clientId("message", row));
                String cloudItemId = cloudItemId(context, row);
                if (row.getAsLong("item_id") != null
                        && (cloudItemId == null || cloudItemId.isEmpty())) {
                    reportError(listener, "A saved message is waiting for its report to sync.");
                    IN_FLIGHT.remove(flightKey);
                    advance(context, email, token, isAdmin, listener, onComplete,
                            typeIndex, type, records, index);
                    return;
                }
                body.put("itemId", cloudItemId == null ? JSONObject.NULL : cloudItemId);
                CloudApiClient.post("/api/v1/messages", body, token, callback(
                        context, email, token, isAdmin, listener, onComplete, typeIndex,
                        type, records, index, flightKey, row, "message", null));
            } else if ("feedback".equals(type)) {
                uploadFeedback(context, email, token, isAdmin, listener, onComplete,
                        typeIndex, type, records, index, row, flightKey);
            } else {
                String cloudId = value(row, "cloud_id");
                if (cloudId == null || cloudId.isEmpty()) {
                    complete(context, email, token, isAdmin, listener, onComplete, typeIndex,
                            type, records, index, flightKey, row, null);
                    return;
                }
                if (row.getAsInteger("is_read") == 0) {
                    complete(context, email, token, isAdmin, listener, onComplete, typeIndex,
                            type, records, index, flightKey, row, value(row, "cloud_id"));
                    return;
                }
                CloudApiClient.patch("/api/v1/notifications/" + Uri.encode(cloudId) + "/read",
                        new JSONObject(), token, callback(context, email, token, isAdmin, listener,
                                onComplete, typeIndex, type, records, index, flightKey, row,
                                null, null));
            }
        } catch (JSONException exception) {
            IN_FLIGHT.remove(flightKey);
            reportError(listener, "Could not prepare " + type + " for cloud sync.");
            advance(context, email, token, isAdmin, listener, onComplete,
                    typeIndex, type, records, index);
        }
    }

    private static void uploadClaim(Context context, String email, String token, boolean isAdmin,
                                    CloudItemSync.Listener listener, Runnable onComplete,
                                    int typeIndex, String type, ArrayList<ContentValues> records,
                                    int index, ContentValues row, String flightKey)
            throws JSONException {
        String cloudId = value(row, "cloud_id");
        JSONObject body = new JSONObject();
        if (cloudId == null || cloudId.isEmpty()) {
            String itemCloudId = cloudItemId(context, row);
            if (itemCloudId == null || itemCloudId.isEmpty()) {
                reportError(listener, "A saved claim is waiting for its report to sync.");
                IN_FLIGHT.remove(flightKey);
                uploadRecord(context, email, token, isAdmin, listener, onComplete,
                        typeIndex, type, records, index + 1);
                return;
            }
            body.put("itemId", itemCloudId);
            body.put("message", value(row, "message"));
            body.put("clientId", clientId("claim", row));
            CloudApiClient.post("/api/v1/claims", body, token,
                    callback(context, email, token, isAdmin, listener, onComplete, typeIndex,
                            type, records, index, flightKey, row, "claim", null));
            return;
        }

        body.put("status", value(row, "status"));
        String path = "/api/v1/claims/" + Uri.encode(cloudId) + "/status";
        if (isAdmin) {
            body.put("adminNote", value(row, "admin_note") == null
                    ? "" : value(row, "admin_note"));
            path = "/api/v1/admin/claims/" + Uri.encode(cloudId);
        }
        CloudApiClient.patch(path, body, token, callback(context, email, token, isAdmin, listener,
                onComplete, typeIndex, type, records, index, flightKey, row, "claim", null));
    }

    private static void uploadFeedback(Context context, String email, String token,
                                       boolean isAdmin, CloudItemSync.Listener listener,
                                       Runnable onComplete,
                                       int typeIndex, String type, ArrayList<ContentValues> records,
                                       int index, ContentValues row, String flightKey)
            throws JSONException {
        String cloudId = value(row, "cloud_id");
        String reply = isAdmin ? value(row, "admin_reply") : null;
        if (cloudId != null && !cloudId.isEmpty()) {
            if (isAdmin && reply != null && !reply.trim().isEmpty()) {
                JSONObject body = new JSONObject();
                body.put("adminReply", reply);
                CloudApiClient.patch("/api/v1/feedback/" + Uri.encode(cloudId) + "/reply",
                        body, token, callback(context, email, token, isAdmin, listener, onComplete,
                                typeIndex, type, records, index, flightKey, row, "feedback", null));
            } else {
                complete(context, email, token, isAdmin, listener, onComplete, typeIndex, type,
                        records, index, flightKey, row, cloudId);
            }
            return;
        }

        JSONObject body = new JSONObject();
        body.put("name", value(row, "name"));
        body.put("email", value(row, "email"));
        body.put("message", value(row, "message"));
        body.put("clientId", clientId("feedback", row));
        CloudApiClient.post("/api/v1/feedback", body, token,
                callback(context, email, token, isAdmin, listener, onComplete, typeIndex, type,
                        records, index, flightKey, row, "feedback", reply));
    }

    private static CloudApiClient.Callback callback(Context context,
                                                    String email, String token,
                                                    boolean isAdmin,
                                                    CloudItemSync.Listener listener,
                                                    Runnable onComplete, int typeIndex,
                                                    String type, ArrayList<ContentValues> records,
                                                    int index, String flightKey, ContentValues row,
                                                    String responseKey, String followupReply) {
        return new CloudApiClient.Callback() {
            @Override
            public void onSuccess(JSONObject result) {
                JSONObject record = responseKey == null ? null : result.optJSONObject(responseKey);
                String cloudId = record == null ? value(row, "cloud_id")
                        : record.optString("_id", "");
                if (cloudId == null || cloudId.isEmpty()) {
                    IN_FLIGHT.remove(flightKey);
                    reportError(listener, "Cloud sync did not return a record identifier.");
                    advance(context, email, token, isAdmin, listener, onComplete,
                            typeIndex, type, records, index);
                    return;
                }
                if (followupReply != null && !followupReply.trim().isEmpty()) {
                    JSONObject body = new JSONObject();
                    try {
                        body.put("adminReply", followupReply);
                    } catch (JSONException exception) {
                        IN_FLIGHT.remove(flightKey);
                        reportError(listener, "Could not prepare the feedback reply for sync.");
                        advance(context, email, token, isAdmin, listener, onComplete,
                                typeIndex, type, records, index);
                        return;
                    }
                    CloudApiClient.patch("/api/v1/feedback/" + Uri.encode(cloudId) + "/reply",
                            body, token, new CloudApiClient.Callback() {
                                @Override
                                public void onSuccess(JSONObject updated) {
                                    complete(context, email, token, isAdmin, listener, onComplete,
                                            typeIndex, type, records, index, flightKey, row, cloudId);
                                }
                                @Override
                                public void onError(String message) {
                                    IN_FLIGHT.remove(flightKey);
                                    reportError(listener, message);
                                    advance(context, email, token, isAdmin, listener, onComplete,
                                            typeIndex, type, records, index);
                                }
                            });
                    return;
                }
                complete(context, email, token, isAdmin, listener, onComplete, typeIndex,
                        type, records, index, flightKey, row, cloudId);
            }

            @Override
            public void onError(String message) {
                IN_FLIGHT.remove(flightKey);
                reportError(listener, message);
                advance(context, email, token, isAdmin, listener, onComplete,
                        typeIndex, type, records, index);
            }
        };
    }

    private static void complete(Context context, String email, String token, boolean isAdmin,
                                 CloudItemSync.Listener listener,
                                 Runnable onComplete, int typeIndex, String type,
                                 ArrayList<ContentValues> records, int index, String flightKey,
                                 ContentValues row, String cloudId) {
        DATABASE_EXECUTOR.execute(() -> {
            try (LostLinkDatabase database = new LostLinkDatabase(context)) {
                database.markCloudRecordSynced(type, row.getAsLong("local_id"), cloudId);
            } catch (SQLiteException exception) {
                reportError(listener, "Cloud saved the record, but this device could not save its sync status.");
            } finally {
                IN_FLIGHT.remove(flightKey);
            }
            advance(context, email, token, isAdmin, listener, onComplete,
                    typeIndex, type, records, index);
        });
    }
    private static void advance(Context context, String email, String token, boolean isAdmin,
                                CloudItemSync.Listener listener,
                                Runnable onComplete, int typeIndex, String type,
                                ArrayList<ContentValues> records, int index) {
        uploadRecord(context, email, token, isAdmin, listener, onComplete,
                typeIndex, type, records, index + 1);
    }

    private static String cloudItemId(Context context, ContentValues row) {
        Long itemId = row.getAsLong("item_id");
        if (itemId == null) return null;
        try (LostLinkDatabase database = new LostLinkDatabase(context)) {
            return database.getCloudItemId(itemId);
        } catch (SQLiteException exception) {
            return null;
        }
    }

    private static String value(ContentValues row, String key) {
        Object value = row.get(key);
        return value == null ? null : String.valueOf(value);
    }

    private static String clientId(String type, ContentValues row) {
        return type + "_" + value(row, "local_id") + "_" + value(row, "created_at");
    }

    private static void reportError(CloudItemSync.Listener listener, String message) {
        if (listener == null) return;
        MAIN_THREAD.post(() -> listener.onError(
                message == null || message.trim().isEmpty() ? "Cloud sync failed." : message));
    }

}
