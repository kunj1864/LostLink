package com.lostlink.app;

import android.content.Context;
import android.database.sqlite.SQLiteException;
import android.os.Handler;
import android.os.Looper;
import android.app.Activity;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Downloads the authenticated account's shared records into the SQLite cache. */
public final class CloudDataSync {
    private static final ExecutorService DATABASE_EXECUTOR = Executors.newSingleThreadExecutor();
    private static final Handler MAIN_THREAD = new Handler(Looper.getMainLooper());

    private CloudDataSync() {
    }

    public static void refresh(Context context, String email, String token,
                               CloudItemSync.Listener listener) {
        if (!CloudApiClient.isConfigured() || token == null || token.trim().isEmpty()) return;
        Context appContext = context.getApplicationContext();
        CloudApiClient.get("/api/v1/sync", token, new CloudApiClient.Callback() {
            @Override
            public void onSuccess(JSONObject result) {
                DATABASE_EXECUTOR.execute(() -> {
                    try (LostLinkDatabase database = new LostLinkDatabase(appContext)) {
                        JSONObject cloudUser = result.optJSONObject("user");
                        if (cloudUser != null) {
                            database.saveUserProfile(email,
                                    cloudUser.optString("name", ""),
                                    cloudUser.optString("mobile", ""),
                                    cloudUser.optString("address", ""),
                                    cloudUser.optString("username", ""));
                        }
                        JSONArray cloudItems = result.optJSONArray("items");
                        if (cloudItems != null) {
                            for (int i = 0; i < cloudItems.length(); i++) {
                                JSONObject item = cloudItems.optJSONObject(i);
                                if (item != null) {
                                    database.upsertCloudItem(CloudItemSync.fromJson(item),
                                            item.optString("_id", ""));
                                }
                            }
                        }
                        JSONArray deletedItemIds = result.optJSONArray("deletedItemIds");
                        if (deletedItemIds != null) {
                            for (int i = 0; i < deletedItemIds.length(); i++) {
                                database.deleteCloudItem(deletedItemIds.optString(i, ""));
                            }
                        }
                        syncClaims(database, result.optJSONArray("claims"));
                        syncMessages(database, result.optJSONArray("messages"));
                        syncNotifications(database, result.optJSONArray("notifications"));
                        syncFeedback(database, result.optJSONArray("feedback"));
                        AuthStore authStore = new AuthStore(appContext);
                        database.queueLocalItemsForCloudImport(email,
                                cloudUser == null ? authStore.getDisplayName()
                                        : cloudUser.optString("name", authStore.getDisplayName()));
                        boolean isAdmin = authStore.isAdmin();
                        database.queueExistingRecordsForCloudSync(email, isAdmin);
                        MAIN_THREAD.post(() -> {
                            if (listener != null) listener.onItemsUpdated();
                            CloudItemSync.uploadPending(appContext, email, token, listener, () ->
                                    CloudRecordSync.uploadPending(appContext, email, token,
                                            isAdmin, listener, null));
                        });
                    } catch (JSONException | SQLiteException exception) {
                        reportError(listener, "Could not cache cloud data on this device.");
                    }
                });
            }

            @Override
            public void onError(String message) {
                reportError(listener, message);
            }
        });
    }

    public static void refresh(Activity activity, AuthStore authStore, Runnable onUpdated) {
        refresh(activity, authStore.getEmail(), authStore.getCloudToken(),
                new CloudItemSync.Listener() {
                    @Override
                    public void onError(String message) {
                        if (!activity.isFinishing() && !activity.isDestroyed()) {
                            Toast.makeText(activity, message, Toast.LENGTH_LONG).show();
                        }
                    }

                    @Override
                    public void onItemsUpdated() {
                        if (!activity.isFinishing() && !activity.isDestroyed()
                                && onUpdated != null) {
                            onUpdated.run();
                        }
                    }
                });
    }

    private static void syncClaims(LostLinkDatabase database, JSONArray records)
            throws JSONException {
        if (records == null) return;
        for (int i = 0; i < records.length(); i++) {
            JSONObject row = records.optJSONObject(i);
            if (row == null) continue;
            database.upsertCloudClaim(row.optString("_id", ""),
                    row.optString("itemId", ""), row.optString("claimantEmail", ""),
                    row.optString("message", ""), nullableString(row, "adminNote"),
                    row.optString("status", "Pending"), timestamp(row, "createdAt"));
        }
    }

    private static void syncMessages(LostLinkDatabase database, JSONArray records)
            throws JSONException {
        if (records == null) return;
        for (int i = 0; i < records.length(); i++) {
            JSONObject row = records.optJSONObject(i);
            if (row == null) continue;
            database.upsertCloudMessage(row.optString("_id", ""),
                    nullableString(row, "itemId"), row.optString("senderEmail", ""),
                    row.optString("recipientEmail", ""), row.optString("message", ""),
                    timestamp(row, "createdAt"));
        }
    }

    private static void syncNotifications(LostLinkDatabase database, JSONArray records)
            throws JSONException {
        if (records == null) return;
        for (int i = 0; i < records.length(); i++) {
            JSONObject row = records.optJSONObject(i);
            if (row == null) continue;
            database.upsertCloudNotification(row.optString("_id", ""),
                    row.optString("userEmail", ""), row.optString("title", ""),
                    row.optString("message", ""), nullableString(row, "itemId"),
                    row.optBoolean("isRead", false), timestamp(row, "createdAt"));
        }
    }

    private static void syncFeedback(LostLinkDatabase database, JSONArray records)
            throws JSONException {
        if (records == null) return;
        for (int i = 0; i < records.length(); i++) {
            JSONObject row = records.optJSONObject(i);
            if (row == null) continue;
            database.upsertCloudFeedback(row.optString("_id", ""),
                    row.optString("userEmail", ""), row.optString("name", ""),
                    row.optString("email", ""), row.optString("message", ""),
                    nullableString(row, "adminReply"), timestamp(row, "createdAt"));
        }
    }

    private static String nullableString(JSONObject row, String key) {
        if (row.isNull(key)) return null;
        String value = row.optString(key, "");
        return "null".equals(value) ? null : value;
    }

    private static long timestamp(JSONObject row, String key) throws JSONException {
        Object value = row.opt(key);
        if (value instanceof Number) return ((Number) value).longValue();
        if (value instanceof String) {
            String text = (String) value;
            try {
                return Long.parseLong(text);
            } catch (NumberFormatException ignored) {
                String[] formats = {
                        "yyyy-MM-dd'T'HH:mm:ss.SSS'Z'",
                        "yyyy-MM-dd'T'HH:mm:ss'Z'",
                        "yyyy-MM-dd'T'HH:mm:ss.SSSXXX",
                        "yyyy-MM-dd'T'HH:mm:ssXXX",
                        "yyyy-MM-dd"
                };
                for (String pattern : formats) {
                    SimpleDateFormat format = new SimpleDateFormat(pattern, Locale.ROOT);
                    format.setTimeZone(TimeZone.getTimeZone("UTC"));
                    try {
                        Date parsed = format.parse(text);
                        if (parsed != null) return parsed.getTime();
                    } catch (java.text.ParseException parseException) {
                        continue;
                    }
                }
                return 0L;
            }
        }
        return 0L;
    }

    private static void reportError(CloudItemSync.Listener listener, String message) {
        if (listener == null) return;
        String safeMessage = message == null || message.trim().isEmpty()
                ? "Cloud sync failed." : message;
        MAIN_THREAD.post(() -> listener.onError(safeMessage));
    }
}
