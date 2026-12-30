package com.lostlink.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import android.widget.Button;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import com.lostlink.app.AuthStore;
import com.lostlink.app.LostItem;
import com.lostlink.app.LostLinkDatabase;
import com.lostlink.app.MatchNotifier;

import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayList;

public final class AdminItemsActivity extends Activity {
    private AuthStore authStore;
    private LostLinkDatabase database;
    private LinearLayout list;
    private TextView emptyMessage;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_admin_list);
        configureSystemBars();
        authStore = new AuthStore(this);
        if (!authStore.isAdmin()) {
            Toast.makeText(this, R.string.admin_access_denied, Toast.LENGTH_LONG).show();
            finish();
            return;
        }
        if (CloudApiClient.isConfigured() && authStore.getCloudToken().isEmpty()) {
            Toast.makeText(this, R.string.cloud_admin_login_required, Toast.LENGTH_LONG).show();
            finish();
            return;
        }
        database = new LostLinkDatabase(this);
        ((TextView) findViewById(R.id.adminListTitle)).setText(R.string.admin_items_title);
        ((TextView) findViewById(R.id.adminListEmpty)).setText(R.string.admin_items_empty);
        list = findViewById(R.id.adminListContent);
        emptyMessage = findViewById(R.id.adminListEmpty);
        findViewById(R.id.adminListBackButton).setOnClickListener(view -> finish());
        refreshItems();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (database != null) {
            refreshItems();
            if (CloudApiClient.isConfigured()) {
                CloudDataSync.refresh(this, authStore, this::refreshItems);
            }
        }
    }

    private void refreshItems() {
        ArrayList<LostItem> items = database.findItems(null, null, null, null, true);
        list.removeAllViews();
        for (LostItem item : items) {
            View card = getLayoutInflater().inflate(R.layout.row_admin_review, list, false);
            ((TextView) card.findViewById(R.id.reviewItemName)).setText(item.name);
            ((TextView) card.findViewById(R.id.reviewItemMeta)).setText(
                    getString(R.string.admin_item_meta, item.type, item.location, item.status,
                            item.reviewStatus));
            ((TextView) card.findViewById(R.id.reviewItemReporter)).setText(
                    getString(R.string.details_reporter, item.reporterName));
            ((TextView) card.findViewById(R.id.reviewItemDescription)).setText(item.description);
            TextView evidence = card.findViewById(R.id.reviewItemEvidence);
            String evidenceText = "LOST".equals(item.type) ? item.ownershipProof : item.findingEvidence;
            if (evidenceText != null && !evidenceText.trim().isEmpty()) {
                evidence.setText(getString(R.string.admin_report_evidence, evidenceText));
                evidence.setVisibility(View.VISIBLE);
            }
            ImageView photo = card.findViewById(R.id.reviewItemPhoto);
            CloudMediaClient.loadImage(this, photo, item.photoUri, R.drawable.ic_lostlink,
                    authStore.getCloudToken());
            Button approve = card.findViewById(R.id.adminApproveButton);
            Button reject = card.findViewById(R.id.adminRejectButton);
            if ("Pending".equals(item.reviewStatus)) {
                approve.setText(R.string.admin_approve);
                reject.setText(R.string.admin_reject);
                approve.setVisibility(View.VISIBLE);
                reject.setVisibility(View.VISIBLE);
                approve.setOnClickListener(view -> review(item, "Approved"));
                reject.setOnClickListener(view -> review(item, "Rejected"));
            } else if ("Approved".equals(item.reviewStatus)) {
                approve.setText("Resolved".equals(item.status)
                        ? R.string.admin_reopen_item : R.string.admin_resolve_item);
                reject.setText(R.string.admin_delete_item);
                approve.setVisibility(View.VISIBLE);
                reject.setVisibility(View.VISIBLE);
                approve.setOnClickListener(view -> updateStatus(item,
                        "Resolved".equals(item.status) ? "Pending" : "Resolved"));
                reject.setOnClickListener(view -> confirmDelete(item));
            } else {
                approve.setVisibility(View.GONE);
                reject.setText(R.string.admin_delete_item);
                reject.setVisibility(View.VISIBLE);
                reject.setOnClickListener(view -> confirmDelete(item));
            }
            card.setOnClickListener(view -> {
                Intent intent = new Intent(this, ItemDetailsActivity.class);
                intent.putExtra("item_id", item.id);
                startActivity(intent);
            });
            list.addView(card);
        }
        emptyMessage.setVisibility(items.isEmpty() ? View.VISIBLE : View.GONE);
    }

    private void review(LostItem item, String status) {
        if (CloudApiClient.isConfigured()) {
            patchCloudItem(item, "/review", "reviewStatus", status, () -> {
                if (!database.applyCloudReviewStatus(item.id, status)) {
                    Toast.makeText(this, R.string.admin_item_update_failed, Toast.LENGTH_LONG).show();
                    CloudDataSync.refresh(this, authStore, this::refreshItems);
                    return;
                }
                if ("Approved".equals(status)) notifyMatches(item);
                Toast.makeText(this, R.string.admin_review_saved, Toast.LENGTH_SHORT).show();
                refreshItems();
            });
            return;
        }
        if (!database.updateReviewStatus(item.id, status)) {
            Toast.makeText(this, R.string.admin_review_failed, Toast.LENGTH_LONG).show();
            refreshItems();
            return;
        }
        if ("Approved".equals(status)) notifyMatches(item);
        Toast.makeText(this, R.string.admin_review_saved, Toast.LENGTH_SHORT).show();
        refreshItems();
    }

    private void updateStatus(LostItem item, String status) {
        if (CloudApiClient.isConfigured()) {
            patchCloudItem(item, "/status", "status", status, () -> {
                if (!database.updateItemStatusAsAdmin(item.id, status)) {
                    Toast.makeText(this, R.string.admin_item_update_failed, Toast.LENGTH_LONG).show();
                    CloudDataSync.refresh(this, authStore, this::refreshItems);
                    return;
                }
                Toast.makeText(this, R.string.admin_item_status_saved, Toast.LENGTH_SHORT).show();
                refreshItems();
            });
            return;
        }
        if (!database.updateItemStatusAsAdmin(item.id, status)) {
            Toast.makeText(this, R.string.admin_item_update_failed, Toast.LENGTH_LONG).show();
            return;
        }
        Toast.makeText(this, R.string.admin_item_status_saved, Toast.LENGTH_SHORT).show();
        refreshItems();
    }

    private void confirmDelete(LostItem item) {
        new AlertDialog.Builder(this).setTitle(R.string.admin_delete_item_title)
                .setMessage(getString(R.string.admin_delete_item_confirm, item.name))
                .setNegativeButton(android.R.string.cancel, null)
                .setPositiveButton(R.string.admin_delete_item, (dialog, which) -> {
                    if (CloudApiClient.isConfigured()) {
                        String cloudId = database.getCloudItemId(item.id);
                        if (cloudId == null || cloudId.isEmpty()) {
                            Toast.makeText(this, R.string.cloud_item_not_synced, Toast.LENGTH_LONG).show();
                            return;
                        }
                        CloudApiClient.delete("/api/v1/admin/items/" + Uri.encode(cloudId),
                                authStore.getCloudToken(), new CloudApiClient.Callback() {
                                    @Override
                                    public void onSuccess(JSONObject result) {
                                        removeLocalItem(item);
                                    }

                                    @Override
                                    public void onError(String message) {
                                        Toast.makeText(AdminItemsActivity.this, message,
                                                Toast.LENGTH_LONG).show();
                                    }
                                });
                    } else {
                        removeLocalItem(item);
                    }
                }).show();
    }

    private void removeLocalItem(LostItem item) {
        if (!database.deleteItemAsAdmin(item.id)) {
            Toast.makeText(this, R.string.admin_item_update_failed, Toast.LENGTH_LONG).show();
            return;
        }
        Toast.makeText(this, R.string.report_deleted, Toast.LENGTH_SHORT).show();
        refreshItems();
    }

    private void patchCloudItem(LostItem item, String suffix, String field, String value,
                                Runnable onSuccess) {
        String cloudId = database.getCloudItemId(item.id);
        if (cloudId == null || cloudId.isEmpty()) {
            Toast.makeText(this, R.string.cloud_item_not_synced, Toast.LENGTH_LONG).show();
            return;
        }
        JSONObject body = new JSONObject();
        try {
            body.put(field, value);
        } catch (JSONException exception) {
            Toast.makeText(this, R.string.admin_item_update_failed, Toast.LENGTH_LONG).show();
            return;
        }
        CloudApiClient.patch("/api/v1/admin/items/" + Uri.encode(cloudId) + suffix,
                body, authStore.getCloudToken(), new CloudApiClient.Callback() {
                    @Override
                    public void onSuccess(JSONObject result) {
                        onSuccess.run();
                    }

                    @Override
                    public void onError(String message) {
                        Toast.makeText(AdminItemsActivity.this, message, Toast.LENGTH_LONG).show();
                    }
                });
    }

    private void notifyMatches(LostItem item) {
        LostItem approvedItem = database.getItem(item.id);
        if (approvedItem != null) MatchNotifier.notifyMatches(this, database, approvedItem);
    }

    private void configureSystemBars() {
        getWindow().setStatusBarColor(getColor(R.color.home_background));
        getWindow().setNavigationBarColor(getColor(R.color.home_background));
        getWindow().getDecorView().setSystemUiVisibility(
                View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
    }

    @Override
    protected void onDestroy() {
        if (database != null) database.close();
        super.onDestroy();
    }
}
