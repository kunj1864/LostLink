package com.lostlink.app;

import android.text.InputType;
import android.widget.EditText;
import android.widget.ImageButton;

public final class PasswordVisibilityToggle {
    private PasswordVisibilityToggle() {
    }

    public static void attach(EditText input, ImageButton toggle) {
        toggle.setTag(Boolean.FALSE);
        toggle.setContentDescription(toggle.getContext().getString(R.string.show_password));
        toggle.setOnClickListener(view -> {
            boolean visible = !Boolean.TRUE.equals(toggle.getTag());
            int selection = input.getSelectionStart();
            input.setInputType(InputType.TYPE_CLASS_TEXT | (visible
                    ? InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD
                    : InputType.TYPE_TEXT_VARIATION_PASSWORD));
            if (selection >= 0) {
                input.setSelection(Math.min(selection, input.length()));
            }
            toggle.setImageResource(visible
                    ? R.drawable.ic_visibility : R.drawable.ic_visibility_off);
            toggle.setContentDescription(toggle.getContext().getString(
                    visible ? R.string.hide_password : R.string.show_password));
            toggle.setTag(visible);
        });
    }
}
