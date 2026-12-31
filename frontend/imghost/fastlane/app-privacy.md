# App Privacy answers for App Store Connect

The App Privacy label is set by hand in App Store Connect (App Privacy). No repository file holds it. This file holds recommended answers for the product analytics the apps send to `POST /v1/events`. The owner confirms them in App Store Connect after this file merges (tracked on #70). Nothing here means the live label has been changed. Check the answers against the code before submitting, because the code can change.

The App Store description (`metadata/en-US/description.txt`) and the privacy policy (`landing/privacy.html`) already mention usage statistics. They were not changed.

## What is collected

- **Events:** an allow-listed set of product events (launches, tab selected, onboarding steps, auth, paywall, purchase, restore, upload, export). The list is `EVENT_NAMES` in `backend/img-host/src/app-analytics.ts` (line 24), mirrored by the `AppAnalyticsEventName` cases in `Shared/Analytics/AppAnalytics.swift` (lines 293-320).
- **Properties:** coarse, validated values only (app and build version, platform, tier and subscription status, product ID, upload source, file type group, file size bucket, error category, HTTP status). The list is `PROPERTY_KEYS` in the same file (line 55). The backend rejects any other key.
- **Not sent:** email, filenames, URLs, file paths, user-entered text, IP addresses, device names or media (client contract in `Shared/Analytics/AppAnalytics.swift`, lines 3-10).

## The install ID

- **Created:** `AppAnalyticsInstallIDStore.installID()` (`Shared/Analytics/AppAnalytics.swift`, lines 833-866; the `UUID()` call is at line 858) makes a random `UUID().uuidString` the first time it is needed. It is not derived from the IDFV, IDFA, Apple ID or any account value.
- **Stored:** in `UserDefaults` under `app.analytics.install_id.v1`. The app group defaults (`Config.sharedDefaults`) get a copy, so the app and its share extension use the same ID. It is deleted with the app and is not in the Keychain. It does not survive a reinstall.
- **Sent:** in the body of `CloudflareAppAnalyticsTransport.send` (`AppAnalytics.swift`, `send` at lines 800-815; `installId` set at line 807; headers at lines 803-804) as `installId`. The only headers are `Content-Type` and `Accept`. The request has no `Authorization` header, no account token and no user ID.
- **Stored on the backend:** `app_analytics_events.install_id` (`backend/img-host/migrations/0015_app_analytics_events.sql`). The backend validates it as a UUID (`INSTALL_ID_RE`, `backend/img-host/src/app-analytics.ts` line 154). The insert (line 202) writes only the event ID, install ID, event name, the allow-listed property columns and `payload_json`, which is the event name plus the same properties (line 256). It stores no IP address, user agent, email or account field, and the table has no such column (migration lines 5-30). The route (`backend/img-host/src/index.ts`, line 1418) calls `handleAppAnalyticsIngest` without reading any user or session. `received_at` is a server timestamp. The only check on the request is an optional bearer token (`authorize`, line 371) that the app does not send. Nothing joins `app_analytics_events` to accounts: it is named only in `app-analytics.ts` and the two migrations.
- **Linked to an account?** Not by the code. The `auth_*`, `purchase_*` and `subscription_status_checked` events record outcomes only, with no user ID or email. Cloudflare sees the connection IP in transit, but the Worker does not read or store it for this route. The same D1 database holds events and accounts, so someone with database access could correlate them by timing. The code does not, and the install ID is never sent with an account request.

## Recommended answers (owner confirms in App Store Connect)

| Question | Recommendation | Reason |
| --- | --- | --- |
| Data type | **Usage Data > Product Interaction** | Launches, tab and paywall taps, uploads and exports are interactions with the app. |
| Purpose | **Analytics** | Used to understand onboarding, paywall and upload funnels. Not used for advertising or personalization. |
| Linked to the user's identity? | **No** | No user ID, email or token is sent with events, the backend stores no IP, user agent or account field, and nothing joins the table to accounts. |
| Used for tracking? | **No** | The ID is not shared with other companies or combined with third-party data for ads or ad measurement. |
| Declare the install ID as an identifier? | **No separate Device ID entry** | Apple's Device ID means a device-level ID such as the IDFV or advertising ID. This ID is app-generated, random, resets on reinstall, and is covered by the Product Interaction entry as not linked. Adding Identifiers > Device ID (Analytics, not linked, no tracking) instead would also be accurate if the owner prefers to be conservative. |

Recommendation: do not add a separate Diagnostics entry. `errorCategory`, `errorReason` and `httpStatus` (upload failure reasons) are coarse product events, not crash or performance data, so Product Interaction covers them. The owner confirms this in App Store Connect after the merge.

## Not covered by this document

- Existing entries (Purchase History, Email Address, Photos or Videos, User ID) stay as they are.
- `imghost/Ads/AdManager.swift` can start Google AdMob when the SDK is added. The `.pbxproj` does not reference `GoogleMobileAds` today, so no ad SDK ships. If it is added, the label also needs Advertising Data and Device ID entries, and tracking answers change.
- `AppAnalytics.defaultEnabled` is `true` in Release and off in Debug unless `APP_ANALYTICS_ENABLED=1`. There is no in-app opt-out.
- `landing/privacy.html` line 270 still says "no personal tracking". That fits the answers above. Any change to that legal page needs the owner's approval.
