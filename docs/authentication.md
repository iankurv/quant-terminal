# Google sign-in and separate user workspaces

Quant Terminal defaults to Google sign-in. Without Google OAuth credentials, the app displays a setup screen and keeps private APIs locked. No account becomes an administrator merely by signing in first.

## Set up Google sign-in

1. Open [Google Cloud Console](https://console.cloud.google.com/) and select or create a project. In **Google Auth Platform**, complete **Branding** with the app name and support email. Choose **External** under **Audience** for personal Google accounts. If the app is in **Testing**, add `iankurv@gmail.com` and any other intended testers under **Test users**. See Google's [consent configuration guide](https://developers.google.com/workspace/guides/configure-oauth-consent).
2. Under **Clients**, create an OAuth client with application type **Web application**. Add this exact **Authorized redirect URI**:

   ```text
   http://localhost:3777/api/auth/callback
   ```

   Use `localhost` consistently: `127.0.0.1`, another port, or a trailing slash creates a different redirect URI. Google requires the registered redirect to match. See [Google's web-server OAuth setup](https://developers.google.com/identity/protocols/oauth2/web-server).
3. Copy the client ID and client secret into the local `.env` file in the Quant Terminal folder:

   ```dotenv
   QT_AUTH_MODE=google
   QT_APP_ORIGIN=http://localhost:3777
   GOOGLE_CLIENT_ID=your-web-client-id.apps.googleusercontent.com
   GOOGLE_CLIENT_SECRET=your-client-secret
   QT_ADMIN_EMAILS=iankurv@gmail.com
   QT_OWNER_EMAIL=iankurv@gmail.com
   ```

   Keep this file on your computer; do not paste the secret into chat or commit it. `.env`, `data/`, and key files are ignored by Git. Multiple administrator emails can be comma separated. Changes take effect after restarting the server.
4. Restart Quant Terminal, open `http://localhost:3777/`, and choose **Sign in with Google**. If Google refuses the embedded browser, open the same URL in your normal browser. Sign in as `iankurv@gmail.com` to use the administrator dashboard.

The app requests only `openid email profile`. It does not request Drive, Gmail, trading-account access, or offline refresh tokens. A local OAuth client does not publish the terminal on the internet: each person's browser must be able to reach the computer running it.

For a hosted installation, set `QT_APP_ORIGIN` to its exact HTTPS origin and register that origin's `/api/auth/callback` URI with Google. HTTP is accepted only for loopback development origins. The app does not construct OAuth redirects from incoming Host or forwarded headers.

For an invite-only deployment, set `QT_ALLOWED_EMAILS` to the comma-separated list of verified addresses, including the administrator. Unlisted users cannot sign in or use an existing session while excluded. Clear the list to let any verified Google account register. If you use the provided systemd service, also set `QT_OPEN_REGISTRATION=1`. Restart after changes. `QT_ADMIN_EMAILS` still determines administrator access.

## Accounts, access, and storage

Google's stable account subject identifies a user, even when their email changes. Only a verified email in `QT_ADMIN_EMAILS` grants administrator access. Administrators can list users, disable or reactivate an account, and revoke its sessions. An administrator cannot disable their own account. Disabling an account revokes all its sessions; reactivation requires signing in again.

Private chart setups, watchlists, favorites, drawings, alerts, imports, strategies, and paper accounts live in separate user storage. Existing local data is copied into the designated owner's workspace when the verified signed-in email matches `QT_OWNER_EMAIL`; other accounts start independently. Keep backups of the entire `data/` folder.

All accounts receive their own starting copies of the owner's published market watchlists and stock lists. Existing accounts receive the defaults once while retaining personal lists and favorites. Only list names, symbols and matching display names are shared; the owner's favorites, layouts, indicator code and other private data are not copied to other users. Users can create and edit their own lists without changing anyone else's. See [watchlist defaults](watchlists.md).

`data/auth.json` stores user records and SHA-256 hashes of random session tokens. Raw session tokens, Google ID/access tokens, and the client secret are not stored in it. Session cookies expire after seven days, use `HttpOnly` and `SameSite=Lax`, and add `Secure` on HTTPS. Logging out revokes that browser's session; an administrator can revoke all sessions for an account.

The authorization code flow uses PKCE, one-use state and nonce, and a matching browser cookie with a ten-minute lifetime. Restarting the server during sign-in expires that attempt; start sign-in again. Google's RSA signature, issuer, audience, issue/expiry times, nonce, subject, and verified email are checked before creating a session. Validation follows [Google's OpenID Connect guidance](https://developers.google.com/identity/openid-connect/openid-connect).

Uploaded custom indicator scripts are syntax checked by the server and run and semantically validated only in that user's browser. Server-side custom-indicator backtests are unavailable in Google mode. Built-in indicators remain available to the server's backtester.

## Sharing indicators

Administrators can open **Account → Administration → Indicator sharing**, choose any registered account as the source, select one of its saved indicators, and choose another active account as the recipient. This includes indicators created by administrators: their own account is selected initially and labeled **Your account (Administrator)**. Save a new indicator in the editor before sharing it; choose **Refresh sharing** if it was saved after opening this screen. Sharing sends a snapshot of the saved code. Pending shares survive restarts; source edits and deletion do not change a shared snapshot.

The recipient opens **Account → Shared indicators**, selects **Review source**, and reads the source before choosing **Add a copy** under a name of their own. Only accept code from an author you trust: an accepted indicator runs in your browser with access to your workspace. Merely receiving or previewing a share does not execute it. An existing filename is never overwritten; choose a different name if one is already in use. Reload the chart after adding the copy, then use it from the indicator editor.

Administrators can withdraw pending shares, and recipients can decline them. Accepted copies belong to the recipient: later withdrawal or changes to the original do not remove or update them. Sharing does not grant access to either account's other indicators, layouts, or personal data. It requires Google user accounts and is unavailable in single-user local mode. Include the per-user `indicator-shares/` folders when backing up `data/`.

## Authenticated API requests

First read `GET /api/auth/session` with the session cookie. For subsequent private API requests, set `x-qt-user` to that response's `user.id`. Every private write, including logout and administrator actions, requires this header alongside `x-qt: 1` and the same-origin session cookie. A mismatched account ID is rejected on reads as well. This prevents an older tab from saving into another person's workspace after the browser's shared cookie changes.

Custom module URLs and event streams use `?account=<user.id>` to bind their request to the account that opened the chart. The account ID never grants access on its own; it must match the authenticated cookie. On an account-change error, reload and read the session again before resuming work.

## Local development and troubleshooting

`QT_AUTH_MODE=local` is an explicit authentication bypass for the original single-user terminal and automated tests. Use Google mode when multiple people share one server. Missing credentials never silently enable the bypass.

- **Setup screen:** set both `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, then restart.
- **redirect_uri_mismatch:** check that `QT_APP_ORIGIN` and the exact callback above match the Google client's registered redirect. Use the configured app URL and port.
- **Sign-in expired:** retry from the app, especially after restarting the server or leaving the Google page open for more than ten minutes.
- **Access blocked in testing:** review Audience/Test users and Google account restrictions in Cloud Console.
- **Administrator tools absent:** sign in with an email explicitly listed in `QT_ADMIN_EMAILS`; first sign-in order has no effect.
- **Invalid auth.json:** preserve the file and restore its backup. The app fails closed instead of silently replacing registered accounts.

Focused offline verification: `node --test test/auth.test.js`. These tests use generated RSA keys and mocked Google responses; a real Google sign-in still requires your configured OAuth client.
