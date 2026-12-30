# LostLink — Smart Campus Lost & Found

LostLink is a native Android application written in Java with XML layouts, adapted from the supplied PHP project's workflows and UI. It includes registration/profile management, lost/found reports, search, claims, messaging, match suggestions, feedback, notifications, and local admin management.

## Project structure

```text
LostLink/
├── .gitignore
├── settings.gradle
├── build.gradle
├── gradle.properties
└── app/
    ├── build.gradle
    └── src/main/
        ├── AndroidManifest.xml
        ├── java/com/lostlink/app/
        │   ├── CloudApiClient.java
        │   ├── CloudItemSync.java
        │   ├── CloudRecordSync.java
        │   ├── CloudDataSync.java
        │   ├── AdminReviewActivity.java
        │   ├── AdminConsoleActivity.java
        │   ├── AdminUsersActivity.java
        │   ├── AdminItemsActivity.java
        │   ├── AdminClaimsActivity.java
        │   ├── FeedbackActivity.java
        │   ├── SystemMessagesActivity.java
        │   ├── HelpActivity.java
        │   ├── SplashActivity.java
        │   ├── HomeActivity.java
        │   ├── LoginActivity.java
        │   ├── RegisterActivity.java
        │   ├── DashboardActivity.java
        │   ├── ReportItemActivity.java
        │   ├── ItemsActivity.java
        │   ├── ItemDetailsActivity.java
        │   ├── ProfileActivity.java
        │   ├── ClaimsActivity.java
        │   ├── MessagesActivity.java
        │   ├── NotificationsActivity.java
        │   ├── PotentialMatchesActivity.java
        │   ├── AppNotification.java
        │   ├── AuthStore.java
        │   ├── ChatMessage.java
        │   ├── Claim.java
        │   ├── FeedbackEntry.java
        │   ├── LocalNotifier.java
        │   ├── LostItem.java
        │   ├── LostLinkDatabase.java
        │   ├── MatchFinder.java
        │   └── MatchNotifier.java
        └── res/
            ├── drawable/
            ├── layout/
            └── values/
```

## Implemented features

- SQLite stores an offline cache of `Users`, `Items`, `Claims`, `Notifications`, `Messages`, and `Feedback`. Cloud-configured installs do not seed per-device demo reports; installs without a cloud API retain the local demo experience.
- Guests see a native landing page based on the supplied PHP site's hero, artwork, feature cards, and recent reports. They can search by item name and regional location before signing in.
- Registration collects username, mobile number, address, email, and a password that meets the project's strength rules. When `LOSTLINK_API_BASE_URL` is configured, login and registration use the cloud API; without it, the existing on-device authentication remains available. Students can update their profile and change their password while signed in.
- Students can create, edit, search, filter, and delete their own reports. New or edited cloud reports remain private while pending and appear in shared browsing only after admin approval.
- Reports capture area, district, and taluka. Lost reports require ownership proof; found reports require finding evidence. A JPEG, PNG, or WEBP photo up to 2 MB is required; video remains optional.
- Only approved reports appear in public browsing and can be claimed. Report contact details require sign-in; ownership and finding evidence remain private to the owner and administrators. Owners can approve/decline claims, and either participant can mark an approved recovery resolved.
- Administrators can manage student accounts, review reports, delete inappropriate items across devices, resolve/reopen reports, decide claims with notes, read/reply to feedback, and send account messages.
- Photos and videos use Android's document picker without broad storage permission. With the cloud API configured, report media is uploaded to MongoDB GridFS (photos up to 2 MB, videos up to 10 MB) and shared through report visibility rules. Photos are cached on each device; video playback hands the clip to an installed video player.
- In the offline demo, the demo student account's reports are approved immediately. Cloud-submitted reports, including the demo account, stay pending until admin review.
- The report form provides a built-in demo photo option for PC/emulator demonstrations; it also retains the JPEG/PNG/WEBP and 2 MB validation for photos selected from the device.
- Possible matches compare approved lost/found reports by category, text, region, and a coarse grayscale image hash. This is a lightweight suggestion score, not object recognition or an automatic claim.
- Item-specific chat and in-app notifications are stored locally. Android device notifications are optional and require notification permission on Android 13+.
- About/contact, student feedback, and local account messages are available in the app. Email, dialer, map, and SMS compose actions use Android intents; LostLink does not send email/SMS directly or request call/SMS permissions.

## Demo accounts

- Student: `student@lostlink.edu` / `lostlink123`
- Admin: `admin@lostlink.edu` / `adminlink123`

Without an API URL, registration creates a local student account and the demo admin is seeded automatically. Local demo roles are hard-coded and suitable only for testing on one device. With the API configured, the app stores the returned bearer token in private app preferences; cloud authentication failures (including HTTP 401) are shown and never fall back to local authentication.

## Cloud account and report API

The Android client uses `BuildConfig.API_BASE_URL`, sourced from the Gradle property
`LOSTLINK_API_BASE_URL`. Set it in a local, untracked `gradle.properties` file or pass it to
Gradle, for example:

```powershell
.\gradlew.bat -PLOSTLINK_API_BASE_URL=https://your-deployed-api.example :app:assembleDebug
```

Use the deployed HTTPS service URL; a local emulator needs a URL reachable from that emulator.
The backend must be deployed and reachable before cloud authentication or reports can be tested.
The app calls the authenticated `/api/v1/sync` snapshot plus the profile, item, claim, message,
feedback, and notification routes. SQLite remains the offline cache. Local reports are queued for
upload; the authenticated account's pending claims, sent messages, feedback, feedback replies,
and read-state changes are sent through the API and reconciled with server IDs only after success.
Server-created notifications are pulled to every signed-in device. The backend supports admin
claim/report APIs; administrative roles are assigned only to addresses in Render's
`ADMIN_EMAILS` allowlist at registration.

Existing local-only reports on a device are imported under the currently signed-in cloud account,
including reports previously stored under other local identities; newly imported reports await
admin review. The import uses an idempotency key so the same report present on both devices is not
created twice. Deploy the updated backend before installing an Android build that sends these keys.
Claims and sent messages remain tied to their original account and are not reassigned; other owners
must register and sync as themselves. A queued message cannot sync until its recipient has a cloud
account. Local-only notifications are not re-uploaded because the server recreates notifications
for cloud actions. Admin-only workflows that have no server route remain device-local.

Local `content://` and app-resource media URIs are uploaded before a cloud report is created or
updated. Media is stored in MongoDB GridFS and can be fetched only when attached to an approved
report, or by the owner/administrator while a report is pending. A cloud report's existing media
reference is retained when an edit does not provide a replacement.
Cross-device operation still requires deploying the backend, setting its Atlas URI and admin
allowlist privately in Render, building Android with that HTTPS URL, and signing in on two devices.
No Render deployment or two-device sync test has been completed from this workspace.

## Build and run

Open this folder in Android Studio and allow Gradle sync. Use Android SDK Platform 35 and Android Build Tools 35.0.0, then run the `app` configuration on an emulator or device.

For a Windows PowerShell debug build using Android Studio's bundled Java runtime:

```powershell
$env:JAVA_HOME = "$env:ProgramFiles\Android\Android Studio\jbr"
$env:Path = "$env:JAVA_HOME\bin;$env:Path"
.\gradlew.bat :app:assembleDebug
```

The debug APK is written to `app\build\outputs\apk\debug\app-debug.apk`. The wrapper is included; internet may be required to download Gradle or the Android Gradle Plugin on first use.

The debug build works with the installed Android Studio JBR. With Android Gradle Plugin 8.7.3, the optional `lintDebug` task currently fails under this machine's JBR 25.0.3 (`25.0.3` lint-worker error); use a JDK 17 Gradle runtime or update the Android Gradle Plugin/lint toolchain to run lint.

## Suggested workflow check

1. Register a student and edit the profile; test a signed-in password change.
2. Submit lost and found reports with their required evidence and photo. Confirm pending reports are private until an admin approves them.
3. Sign in as the admin to review the reports, then verify approved reports can be claimed and contacted.
4. Create a claim and test both owner and admin claim decisions, including an admin note.
5. Test match suggestions, item chat, feedback submission/reply, admin/student messages, account management, and About/contact actions.

## Prototype limitations

When no API URL is configured, app data remains on one device. With the API configured, account
authentication, lost/found reports, claims, messages, feedback, profile/password updates, report
review, and cloud notifications use the backend while SQLite retains the offline cache. Existing
inbound local messages and records created under other local identities cannot be migrated as the
current user. Admin account management, item deletion, media uploads, OTP email, and server
password recovery are not implemented. No API credentials or secret values are included in the
Android app.
