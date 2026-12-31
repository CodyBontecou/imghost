# App Privacy answers for App Store Connect

The App Privacy label is set by hand in App Store Connect (App Privacy). No repository file holds it. These answers describe the product analytics the apps send to `POST /v1/events`. Check them against the code before you submit, because the code can change.

The App Store description (`metadata/en-US/description.txt`) and the privacy policy (`landing/privacy.html`) already mention usage statistics. They were not changed.

## What is collected

- **Events:** an allow-listed set of product events (launches, tab selected, onboarding steps, auth, paywall, purchase, restore, upload, export). The list is `EVENT_NAMES` in `backend/img-host/src/app-analytics.ts`.
- **Properties:** coarse, validated values only (app and build version, platform, tier and subscription status, product ID, upload source, file type group, file size bucket, error category, HTTP status). The list is `PROPERTY_KEYS` in the same file. The backend rejects any other key.
- **Not sent:** email, filenames, URLs, file paths, user-entered text, IP addresses, device names or media (client contract in `Shared/Analytics/AppAnalytics.swift`, lines 3-9).

## The install ID

- **Created:** `AppAnalyticsInstallIDStore.installID()` (`Shared/Analytics/AppAnalytics.swift`, around line 833) makes a random `UUID().uuidString` the first time it is needed. It is not derived from the IDFV, IDFA, Apple ID or any account value.
- **Stored:** in `UserDefaults` under `app.analytics.install_id.v1`. The app group defaults (`Config.sharedDefaults`) get a copy, so the app and its share extension use the same ID. It is deleted with the app and is not in the Keychain. It does not survive a reinstall.
- **Sent:** in the body of `CloudflareAppAnalyticsTransport.send` (`AppAnalytics.swift`, around line 795-810) as `installId`. The request has no `Authorization` header, no account token and no user ID.
- **Stored on the backend:** `app_analytics_events.install_id` (`backend/img-host/migrations/0015_app_analytics_events.sql`), written by `handleAppAnalyticsIngest` in `backend/img-host/src/app-analytics.ts`. The backend validates it as a UUID and never reads user or session data on this route (`backend/img-host/src/index.ts`, route `POST /v1/events`). No other source file reads `app_analytics_events` and no join to `users` exists.
- **Linked to an account?** Not by the code. Two things limit that. The `auth_*`, `purchase_*` and `subscription_status` events record outcomes only, with no user ID or email. The worker's own database holds both the events and the accounts, so someone with database access could correlate them by timing. The code does not do it.

## Suggested answers

| Question | Answer | Why |
| --- | --- | --- |
| Data type | **Usage Data > Product Interaction** | Launches, tab and paywall taps, uploads and exports are interactions with the app. |
| Purpose | **Analytics** | Used to understand onboarding, paywall and upload funnels. Not used for advertising or personalization. |
| Linked to the user's identity? | **No** | No user ID, email or token is sent with the events, and the backend does not join them to an account. |
| Used for tracking? | **No** | The ID is not shared with data brokers or other companies. It is not combined with third-party data for advertising or ad measurement. |
| Declare an identifier (Device ID)? | **Owner's call. Safest reading: not required for Product Interaction as "not linked", but it is a per-install persistent ID.** | Apple's "Device ID" means a device-level ID such as the IDFV or an advertising ID. This ID is app-generated, resets on reinstall, and is not a device or user ID. If you want to be conservative, declare **Identifiers > Device ID**, purpose Analytics, not linked, not used for tracking. |

Also declare **Diagnostics** only if you treat `errorCategory`, `errorReason` and `httpStatus` (upload failure reasons) as diagnostics. They are coarse product events, so Product Interaction covers them.

## Not covered by this document

- Existing entries (Purchase History, Email Address, Photos or Videos, User ID) stay as they are.
- `imghost/Ads/AdManager.swift` can start Google AdMob when the SDK is added. The `.pbxproj` does not reference `GoogleMobileAds` today, so no ad SDK ships. If it is added, the label also needs Advertising Data and Device ID entries, and tracking answers change.
- `AppAnalytics.defaultEnabled` is `true` in Release and off in Debug unless `APP_ANALYTICS_ENABLED=1`. There is no in-app opt-out.
- `landing/privacy.html` line 270 still says "no personal tracking". That fits the answers above. Any change to that legal page needs the owner's approval.
