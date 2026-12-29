package com.lostlink.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.os.Bundle;
import android.util.Patterns;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.TextView;

import org.json.JSONException;
import org.json.JSONObject;

import com.lostlink.app.AuthStore;

public class LoginActivity extends Activity {
    private EditText emailInput;
    private EditText passwordInput;
    private TextView errorMessage;
    private AuthStore authStore;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().setStatusBarColor(getColor(R.color.background));
        getWindow().setNavigationBarColor(getColor(R.color.background));
        getWindow().getDecorView().setSystemUiVisibility(
                View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
        setContentView(R.layout.activity_login);

        authStore = new AuthStore(this);
        emailInput = findViewById(R.id.emailInput);
        passwordInput = findViewById(R.id.passwordInput);
        PasswordVisibilityToggle.attach(passwordInput,
                findViewById(R.id.passwordVisibilityToggle));
        errorMessage = findViewById(R.id.loginError);
        Button loginButton = findViewById(R.id.loginButton);
        TextView registerLink = findViewById(R.id.registerLink);

        loginButton.setOnClickListener(view -> attemptLogin());
        findViewById(R.id.forgotPasswordLink).setOnClickListener(view ->
                new AlertDialog.Builder(this).setTitle(R.string.forgot_password_title)
                        .setMessage(R.string.offline_forgot_password_help)
                        .setPositiveButton(android.R.string.ok, null).show());
        registerLink.setOnClickListener(view ->
                startActivity(new Intent(this, RegisterActivity.class)));
    }

    private void attemptLogin() {
        errorMessage.setVisibility(View.GONE);
        String email = emailInput.getText().toString().trim();
        String password = passwordInput.getText().toString();

        if (!Patterns.EMAIL_ADDRESS.matcher(email).matches()) {
            showError(getString(R.string.error_email));
            emailInput.requestFocus();
            return;
        }
        if (password.isEmpty()) {
            showError(getString(R.string.error_password_required));
            passwordInput.requestFocus();
            return;
        }
        if (CloudApiClient.isConfigured()) {
            JSONObject request = new JSONObject();
            try {
                request.put("email", email);
                request.put("password", password);
            } catch (JSONException exception) {
                showError(getString(R.string.error_login_failed));
                return;
            }
            View loginButton = findViewById(R.id.loginButton);
            loginButton.setEnabled(false);
            CloudApiClient.post("/api/v1/auth/login", request, null,
                    new CloudApiClient.Callback() {
                        @Override
                        public void onSuccess(JSONObject result) {
                            loginButton.setEnabled(true);
                            try {
                                acceptCloudSession(result);
                                openDashboard();
                            } catch (JSONException | IllegalArgumentException exception) {
                                showError(getString(R.string.error_login_failed));
                            }
                        }

                        @Override
                        public void onError(String message) {
                            loginButton.setEnabled(true);
                            showError(message);
                        }
                    });
            return;
        }

        if (!authStore.login(email, password)) {
            showError(getString(R.string.error_login_failed));
            return;
        }
        openDashboard();
    }

    private void acceptCloudSession(JSONObject response) throws JSONException {
        String token = response.optString("token", "");
        JSONObject user = response.optJSONObject("user");
        if (user == null) throw new IllegalArgumentException("Cloud account response is incomplete.");
        authStore.saveCloudSession(token, user.optString("email", ""),
                user.optString("name", ""), user.optString("username", ""),
                user.optString("mobile", ""), user.optString("address", ""),
                user.optString("role", "student"));
        CloudItemSync.importExistingReports(this, authStore.getEmail(),
                authStore.getCloudToken(), new CloudItemSync.Listener() {
                    @Override
                    public void onError(String message) {
                        if (!isFinishing() && !isDestroyed()) {
                            android.widget.Toast.makeText(LoginActivity.this, message,
                                    android.widget.Toast.LENGTH_LONG).show();
                        }
                    }
                });
    }

    private void openDashboard() {
        startActivity(new Intent(this, DashboardActivity.class));
        finish();
    }

    private void showError(String message) {
        errorMessage.setText(message);
        errorMessage.setVisibility(View.VISIBLE);
    }
}
