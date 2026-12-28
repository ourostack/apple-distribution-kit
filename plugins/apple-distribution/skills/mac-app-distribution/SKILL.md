---
name: mac-app-distribution
description: Plan, build, validate, and operate macOS app distribution across direct download, DMG, update manifests, hosted download pages, Sparkle-style or custom update feeds, TestFlight, and Mac App Store submission. Use when shipping a Mac app to real users, building a download site, deciding between Developer ID and App Store channels, or making reusable release/distribution tooling for any macOS app.
---

# Mac App Distribution

Use this with `build-native-apple-app` and `sign-apple-apps`. This skill owns the product/release/distribution shape: what users download, where they download it, how updates work, what metadata and privacy answers are needed, and how direct-download and App Store lanes coexist.

## Human Boundary

Stop for the operator only for:

- Apple Developer enrollment, renewal, legal/account agreements, payment, identity verification, CAPTCHA, 2FA, or support contact.
- App Store Connect legal/privacy/export-compliance attestations when the repo cannot prove the answer.
- Product identity choices the operator has not delegated: public app name, subtitle, category, price, age rating, support URL, screenshots, and launch copy.
- DNS or hosting account changes when no authenticated CLI/API path is available.
- Destructive production changes that cannot be staged or rolled back.

When the operator delegates judgement, choose conservative defaults and keep going. Never ask the operator to switch branches or manage worktrees.

## Distribution Model

Treat each channel as a separate contract:

- **Developer ID direct download:** signed and notarized `.app`, usually shipped as a DMG for humans and a zip/archive for auto-updaters.
- **In-app updater:** stable machine-readable manifest/feed with HTTPS asset URLs, SHA-256, byte count, version/build, bundle identifier, signature/notarization state, and compatibility metadata.
- **Hosted download page:** human-facing page with the app name, one primary download action, install instructions, privacy/support links, a link to the newest release, and the release's own facts (version, date, minimum macOS, checksum), which are never typed into it: see [Hosted Download Page](#hosted-download-page).
- **Mac App Store:** sandboxed store artifact, App Store Connect app record, privacy/export/compliance answers, screenshots, app review notes, and store-owned update behavior.
- **TestFlight:** beta lane for App Store-signed builds when the app benefits from external beta feedback before review.

Do not mix responsibilities. A direct-download app may check GitHub/R2/S3 for updates. A Mac App Store build should let the store own updates and should hide or disable direct-update UI unless the product has an explicit approved reason.

## Recommended Artifact Shape

For macOS direct downloads, publish:

- `App-<version>.dmg` for users.
- `App-<version>.zip` for in-app updates if the updater expects zip extraction.
- `App-<version>.manifest.json` or equivalent feed metadata.

The manifest should preserve existing updater-compatible fields while adding richer download metadata:

```json
{
  "appName": "Example",
  "bundleIdentifier": "com.example.app",
  "version": "1.2.3",
  "build": "123",
  "gitSha": "abc123",
  "signingMode": "developer-id",
  "notarized": true,
  "minimumSystemVersion": "14.0",
  "publishedAt": "2026-01-31T16:00:00Z",
  "archive": "Example-1.2.3.zip",
  "sha256": "zip-sha",
  "bytes": 123,
  "downloads": {
    "zip": {
      "name": "Example-1.2.3.zip",
      "sha256": "zip-sha",
      "bytes": 123,
      "role": "auto-update"
    },
    "dmg": {
      "name": "Example-1.2.3.dmg",
      "sha256": "dmg-sha",
      "bytes": 456,
      "role": "interactive-install"
    }
  }
}
```

If an older app already consumes top-level `archive`/`sha256`/`bytes`, keep those fields stable until all supported versions can read the new feed.

## Direct Download Checklist

1. Build a clean release `.app`.
2. Sign with Developer ID Application, hardened runtime, and timestamp.
3. Notarize the app or final container; staple and validate.
4. Create a drag-to-Applications DMG from the signed/stapled app.
5. Create the updater archive after signing/stapling.
6. Write the manifest/feed and verify every digest/byte count.
7. Publish release assets atomically enough that users cannot fetch a manifest whose referenced artifacts are missing.
8. Verify from the public URL, not only the local repo copy.
9. Install into a temporary directory from the public path and verify bundle id, version, signature, and launch/update behavior.
10. Check that the hosted download page and one-line installer give the new version, with nobody having edited them.

## Hosted Download Page

Prefer a small static site or static app route over a repo README as the primary user surface. It should include:

- The product name as the first-viewport signal.
- One obvious primary macOS download button.
- Plain install copy: open DMG, drag app to Applications, launch.
- Whether it runs on Apple silicon, Intel or both, and the release's own facts, its minimum macOS among them, filled in as below.
- Privacy, support, release notes and source links, and a link to the newest release.
- A machine-readable JSON endpoint for agents/installers when useful.

### Never type what a release changes

Version, release date, minimum macOS, checksum, file size and any link with a version in it are wrong from the next release on if they're typed into the page. Get them there one of these ways, the first that fits:

1. **The release step writes them.** The step that publishes the release fills the page from its manifest and deploys it. Keep placeholders in the page's source, and add the step to the release workflow in the same change: a script someone has to remember to run is typing with an extra step.
2. **The page reads them when it's opened**, from a manifest on its own site that the release step replaces, or from `https://api.github.com/repos/<owner>/<repo>/releases/latest`. A page can't read a GitHub release's files directly, because GitHub doesn't let other sites' scripts fetch them. GitHub's answer has the version, the date and each file's size and SHA-256 (`digest`), but no minimum macOS: take that from a manifest on the page's own site, or leave it out. Until the read finishes, or if it fails, show no version and keep the download link working.
3. **Leave them out**, and link to the newest release: `https://github.com/<owner>/<repo>/releases/latest`.

The download button follows the same rule. Point it at the newest release's page, or publish a copy of the DMG under a name with no version in it, so `https://github.com/<owner>/<repo>/releases/latest/download/<App>.dmg` always gives the newest.

Prove it on your own machine before you ship the page, publishing and deploying nothing. Give it a made-up newer release (a changed copy of the manifest, or a changed copy of GitHub's answer) and see that the page shows it with no edit. Then search the page's source for a version, a date, a macOS number and a checksum: there should be none.

If GitHub Releases hosts the binary, just link to it. For full self-hosting, mirror release assets to R2/S3/object storage and keep digest verification in the manifest.

## App Store Checklist

Before implementation or upload, complete this reusable intake. Treat it as a product contract, not a clerical form:

- Public app name.
- Subtitle.
- Bundle ID for every platform.
- SKU.
- Primary language.
- Category and optional secondary category.
- Price and availability territories.
- Support URL, marketing URL, and privacy policy URL.
- Copyright holder string.
- Minimum OS and supported devices.
- Age rating answers.
- Export-compliance answer, with code evidence when possible.
- App privacy answers, with code evidence for analytics, diagnostics, accounts, purchases, user content, location, contacts, health, finance, identifiers, and crash reporting.
- Review notes, demo account, and test fixture data if review cannot exercise the app unauthenticated.
- Screenshot matrix and source of truth for current screenshots.
- App icon and in-app product name verification.
- Direct-download/update policy for App Store builds.
- Telemetry policy for App Store builds, including opt-out behavior and privacy copy.
- Version/build number to upload.

Do not copy answers between apps because they "feel similar." Re-run the intake and inspect the code. A document editor with optional product analytics, a cooking/social app with accounts and recipe content, and an internal utility all have different privacy/review shapes.

Before upload:

- App Store Connect app record exists.
- Bundle ID matches the packaged app.
- App category/subtitle/price/support URL are chosen.
- Privacy answers match runtime behavior, including analytics/diagnostics telemetry if present.
- Export-compliance answer is supported by code inspection.
- Store build uses an App Store distribution channel or equivalent flag.
- Store build hides direct-update checks when the store owns updates.
- Store build is sandboxed and has only necessary entitlements.
- Store package is signed with the correct Apple Distribution / Mac App Store installer identities.
- Screenshots are current and pass visual QA.

After upload:

- Validate or upload with Xcode, Transporter, repo-supported command-line tooling, or the App Store Connect API.
- Wait for processing.
- Confirm the build appears under the app record.
- Attach metadata/screenshots, complete privacy/export/compliance, add review notes, and submit for review.
- Record any review blockers in the owning task/backlog.

## App Store Sequence

Use this order for each app:

1. Verify Apple Developer Program membership, App Store Connect access, and paid-app agreements/tax/banking state if the app is not free.
2. Register or confirm the bundle ID in Certificates, Identifiers & Profiles. Turn on each capability it needs with `apple-distribution-kit signing enable-capability`.
3. Create the App Store Connect app record before upload. The app record must match bundle ID, SKU, platform, and public name.
4. Create/import App Store signing materials: `Apple Distribution`, `3rd Party Mac Developer Installer`, and provisioning profile if needed.
5. Add App Store Connect API credentials for automation, or app-specific password credentials for a local/manual lane when scripts support it.
6. Build the App Store channel locally and inspect `Info.plist`, entitlements, sandbox, version/build, telemetry behavior, and direct-update suppression.
7. Validate the upload package against App Store Connect.
8. Upload the package and wait until App Store Connect finishes processing it.
9. Attach the processed build to the version.
10. Finish metadata, screenshots, privacy, age rating, export compliance, review notes, and submit for review.
11. Record every rejection or review question in the owning backlog, then update the reusable playbook if the issue can recur across apps.

## App-Specific Starting Points

Use these as seeds only; still verify in the repo and App Store Connect before final submission.

Canonical bundle identifiers:

- Ouro-owned apps should use the `bot.ouro.<product>` family, not GitHub-org-shaped bundle IDs.
- Current Ouro targets: `bot.ouro.md` for Ouro MD and `bot.ouro.workbench` for Ouro Workbench.
- Spoonjoy is not an Ouro app; its canonical family is `app.spoonjoy`.
- If an existing shipped app still has an older bundle ID, treat migration/update continuity as a release-engineering problem to solve explicitly. Do not keep stale IDs in new App Store records just because an old direct-download build used them.

Ouro MD:

- Public name: `Ouro MD`.
- Subtitle: `The Markdown App`.
- Bundle ID: `bot.ouro.md`.
- SKU: `bot-ouro-md-macos`.
- Platform: macOS.
- Likely category: Developer Tools.
- Support/marketing URL: `https://ouro.bot/apps/ouro-md/`.
- Store build should disable direct-download update checks and use store-owned updates.
- Privacy hinges on whether the packaged build embeds PostHog/product telemetry. If it does, disclose product-interaction analytics and diagnostics without document contents, file names, or raw paths.

Ouro Workbench:

- Public name: `Ouro Workbench`.
- Bundle ID seed: `bot.ouro.workbench`.
- Keep shared shell behavior in the shell repo, but keep app-specific App Store metadata in the Workbench repo.

Spoonjoy:

- Do not reuse Ouro names, bundle IDs, SKUs, categories, URLs, privacy answers, or telemetry assumptions.
- Bundle ID family seed: `app.spoonjoy`.
- Inspect native targets and server/backend config for bundle IDs, Sign in with Apple audiences, accounts/auth, recipe/cookbook/shopping data, uploads, notifications, analytics, diagnostics, and any social/user-generated content behavior.
- Expect a demo/review account unless the app has a complete unauthenticated review path.
- Expect category, age rating, and privacy answers to need product judgement after code inspection; likely candidates should be recorded as options, not silently chosen.
- If reusable signing/distribution scripts are copied from Ouro repos, rename environment variables and docs so non-Ouro apps do not inherit `OURO_` naming outside explicitly Ouro-owned repos.

## Privacy And Telemetry

Do not guess privacy answers. Inspect code and release scripts.

Common conservative mapping:

- Content-free product analytics means App Store privacy should disclose analytics/diagnostics data as appropriate.
- No document contents, file names, folder paths, clipboard, or raw errors should be sent unless the privacy disclosure explicitly says so.
- Telemetry-off store builds can answer less, but only if the package script proves telemetry is disabled.
- Direct-download privacy docs and App Store privacy answers should not contradict each other unless the builds genuinely differ.

## Validation

Before claiming completion:

- Run repo tests relevant to release/update/install behavior.
- Run package/readiness selftests.
- Build direct-download artifacts and verify the manifest locally.
- Verify public release assets once published.
- Smoke install from the hosted download route or one-line installer.
- Build the App Store distribution mode and inspect `Info.plist` / entitlements.
- Validate or upload the App Store package if credentials and app record are available.
- Use a fresh reviewer gate for the final channel split: no direct-updater leakage into App Store, no stale privacy copy, no missing hosted-download fallback.
