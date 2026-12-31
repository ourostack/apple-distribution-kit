# Apple distribution kit manual

Everything the [README](../README.md) leaves out: the full manifest contract, each lane, App Review, CI signing and the Apple Developer commands.

## Exit codes

Every command exits with one of these codes. They are Ouro AX's base table (0, 1 and 2 mean the same in every Ouro AX tool), then this tool's own, numbered from 3.

| Code | Name | Meaning |
| --- | --- | --- |
| 0 | `ok` | Success. |
| 1 | `error` | An error; the message says what to do. |
| 2 | `usage` | A missing or wrong argument; nothing was done. |
| 3 | `invalid` | The manifest or a value is invalid; the message says what to fix. |
| 4 | `no-input` | A file or login the command needs is missing or failed. |
| 5 | `unavailable` | Apple or a local tool did not answer; retry later. |

Version 0.2.0 changed the codes from sysexits (64 usage, 65 invalid, 66 no-input, 69 unavailable). A caller that only tests for a non-zero exit is unaffected. A `--json` error is `{ "error": { "code", "exit", "thing", "problem", "fix", "message" } }`, with no `ok` field. Results that report a state, such as an uncertain developer result, keep their `ok` field.

## Manifest Contract

Apps declare distribution intent in `distribution/apple-distribution.json`.
The kit currently supports:

- `developer-id` for signed/notarized direct-download macOS apps.
- `app-store` for macOS App Store review preparation.
- `testflight` for iOS TestFlight upload and beta publishing.

TestFlight channels are explicit about beta groups, tester notes, beta app
metadata, and external beta review contact details:

```json
{
  "id": "ios-testflight",
  "platform": "ios",
  "distribution": "testflight",
  "bundleId": "app.example",
  "buildCommand": "yarn build && yarn cap sync",
  "packageCommand": "xcodebuild -workspace ios/App/App.xcworkspace -scheme App -configuration Release archive",
  "store": {
    "version": "1.0",
    "copyright": "Copyright 2026 Example",
    "category": "FOOD_AND_DRINK",
    "privacy": {
      "policyUrl": "https://example.app/privacy",
      "collectsData": true
    },
    "exportCompliance": {
      "usesEncryption": true,
      "exempt": true
    }
  },
  "testflight": {
    "groups": [
      { "name": "Example Internal", "type": "internal", "feedbackEnabled": true },
      {
        "name": "Example Friends",
        "type": "external",
        "publicLinkEnabled": true,
        "publicLinkLimitEnabled": true,
        "publicLinkLimit": 100,
        "feedbackEnabled": true
      }
    ],
    "build": {
      "whatsNew": "Try the first beta flow.",
      "autoNotifyEnabled": false,
      "notifyTesters": false
    },
    "betaApp": {
      "description": "A short beta-facing app description.",
      "feedbackEmail": "beta@example.app",
      "marketingUrl": "https://example.app"
    },
    "betaReview": {
      "contactFirstName": "Jane",
      "contactLastName": "Appleseed",
      "contactPhone": "+12065550100",
      "contactEmail": "jane@example.com",
      "demoAccountRequired": false,
      "notes": "No login required for this beta build."
    }
  }
}
```

## TestFlight Lane

Validate and inspect the lane before touching Apple:

```bash
apple-distribution-kit manifest validate --manifest distribution/apple-distribution.json
apple-distribution-kit testflight plan --channel ios-testflight --manifest distribution/apple-distribution.json --json
```

Upload the processed IPA with App Store Connect API auth:

```bash
apple-distribution-kit xcode run \
  --kind altool-upload \
  --mode apply \
  --package-path build/MyApp.ipa \
  --platform ios \
  --api-key "$APP_STORE_CONNECT_KEY_ID" \
  --api-issuer "$APP_STORE_CONNECT_ISSUER_ID" \
  --p8-file-path "$APP_STORE_CONNECT_KEY_PATH" \
  --provider-public-id "$APPLE_PROVIDER_PUBLIC_ID" \
  --json
```

Before it sends an `.ipa`, the kit reads the main app's signature. It stops when
the app's profile allows push but the signature lacks `aps-environment`. Pass
`--entitlements MyApp/MyApp.entitlements` to check everything that file asks for.
An archive made with `CODE_SIGNING_ALLOWED=NO` loses its entitlements, and the
export signs without them and says nothing.

An iPhone upload needs [Ouro Feel](https://github.com/ourostack/ouro-ui-apple/blob/main/docs/ouro-feel/README.md)
to have passed on the exact commit in the checkout. Run the upload from the app's checkout, with `gh` able to read the
repository's checks and runs (`GH_TOKEN`, with `checks: read` and `actions: read` in Actions). The simplest way is a job
in the workflow that uploads, which the upload `needs`:

```yaml
feel:
  needs: pick
  uses: ourostack/ouro-ui-apple/.github/workflows/feel-phones.yml@main
  with:
    app-ref: ${{ needs.pick.outputs.sha }}
    phones: '["iPhone Duo"]'
    runner: xcode-27
    # name, project, scheme and only-testing as in the app's own Feel workflow
```

A workflow can upload while Ouro Feel still runs, so it waits for a Mac once: `--feel-later` sends an iPhone build
without asking, and still refuses files changed after the checkout. The build is then with Apple, and the workflow must
give it to nobody until Ouro Feel has passed on that commit. "Every green change reaches testers" works this way.

Given `app-ref`, each job's name ends in the commit it tested, so a run for another commit never counts, and neither
does the pull request's: merging makes a new commit. The upload stops with `feel_not_run`, sending nothing, when the
Duo's job is missing or any phone's job failed. Each phone goes by its newest result on the commit, so a phone that failed
and then passed in a later run is fine; the log still names the failure, since it can be one that comes and goes. It also stops, naming the files, when a file that is in git changed
after the checkout: what would be sent isn't the commit Ouro Feel ran on.

The upload passes altool `--wait`, so it returns only once App Store Connect has
processed the build, which can take an hour. A caller that polls processing
itself (for example with `asc get --path /v1/builds`) passes `--no-wait`, and the
upload returns once the package is delivered. altool can log `UPLOAD SUCCEEDED`
with a `Delivery UUID` and still exit non-zero while it waits, so judge the
build by its App Store Connect `processingState`, not by the exit code alone.

Use authenticated `asc get` calls to find the App Store Connect IDs needed for
publishing:

```bash
apple-distribution-kit asc get \
  --path /v1/apps \
  --query 'filter[bundleId]=app.example' \
  --query 'limit=1' \
  --json

apple-distribution-kit asc get \
  --path /v1/builds \
  --query "filter[app]=$ASC_APP_ID" \
  --query 'filter[preReleaseVersion.platform]=IOS' \
  --query 'filter[processingState]=VALID' \
  --query 'sort=-uploadedDate' \
  --json

apple-distribution-kit asc get --path "/v1/apps/$ASC_APP_ID/betaGroups" --json
apple-distribution-kit asc get --path "/v1/apps/$ASC_APP_ID/betaAppReviewDetail" --json
```

After App Store Connect reports a `VALID` build, dry-run the beta publishing
requests. Pass existing group IDs with `--group-id name=id`; groups omitted here
are created and attached to the build by the generated requests.

```bash
apple-distribution-kit testflight publish \
  --mode dry-run \
  --manifest distribution/apple-distribution.json \
  --channel ios-testflight \
  --app-id "$ASC_APP_ID" \
  --build-id "$ASC_BUILD_ID" \
  --build-beta-detail-id "$ASC_BUILD_BETA_DETAIL_ID" \
  --beta-app-review-detail-id "$ASC_BETA_APP_REVIEW_DETAIL_ID" \
  --group-id "Example Internal=$ASC_INTERNAL_GROUP_ID" \
  --artifact artifacts/testflight-publish-plan.json \
  --json
```

Apply the same request set only after the dry run looks right:

```bash
apple-distribution-kit testflight publish \
  --mode apply \
  --manifest distribution/apple-distribution.json \
  --channel ios-testflight \
  --app-id "$ASC_APP_ID" \
  --build-id "$ASC_BUILD_ID" \
  --build-beta-detail-id "$ASC_BUILD_BETA_DETAIL_ID" \
  --beta-app-review-detail-id "$ASC_BETA_APP_REVIEW_DETAIL_ID" \
  --group-id "Example Internal=$ASC_INTERNAL_GROUP_ID" \
  --json
```

The TestFlight request builder covers the App Store Connect resources exposed by
Apple's OpenAPI spec: beta groups, beta build localizations, build beta details,
beta app review details/submissions, and build beta notifications.

### Add a tester

```bash
apple-distribution-kit testflight add-tester \
  --bundle-id app.example --email riley@example.com --group "Example Internal" --dry-run
```

`--dry-run` reads the app and the group from Apple, says what would change and changes nothing. Run it again without
`--dry-run` to add them and send Apple's invitation. A new app shows in their TestFlight only after they accept that
email, so the result has `ready: false` until Apple shows they accepted or installed it. Run it again to check, which
sends the invitation again if they haven't. A wrong group name is refused with the names the
app has. Only users of the App Store Connect account can join an internal group. An external group takes people from outside it.

## Every green change reaches testers

Set this up with an iPhone or iPad app's first build, so nobody ever has to send one by hand. Every change to the app that passes its checks on main goes to its internal TestFlight testers by itself, with the version and build number worked out, and a commit is never sent twice.

It needs no `apple-distribution.json` and no script of the app's own. These come first, or its runs fail:

1. The app has its record in App Store Connect, with an internal TestFlight group that has its testers. Make the group without automatic distribution. With it, Apple gives every build to the group at once, before Ouro Feel has passed, so the workflow sends nothing while the app has such a group.
2. The app has an icon, and its `Info.plist` has `ITSAppUsesNonExemptEncryption`.
3. The app's target has `DEVELOPMENT_TEAM` and `MARKETING_VERSION`. The `Info.plist` of the app and of each extension has `$(MARKETING_VERSION)` as `CFBundleShortVersionString` and `$(CURRENT_PROJECT_VERSION)` as `CFBundleVersion`. XcodeGen writes `1.0` and `1` unless `project.yml` says so under `info: properties:`, and then Apple would refuse the second build.
4. The app's UI tests have an [Ouro Feel](https://github.com/ourostack/ouro-ui-apple/blob/main/docs/ouro-feel/README.md) test.
5. The app's own checks run on every push to main, in a workflow file such as `ci.yml`.
6. The repository has the App Store Connect key as three secrets: `APP_STORE_CONNECT_API_KEY_ID`, `APP_STORE_CONNECT_API_ISSUER_ID` and `APP_STORE_CONNECT_API_KEY_BASE64`. It can also use the `xcode-27` Mac, or names another Mac with Xcode 27.1 or newer as `runner`.

Then add `.github/workflows/testflight.yml`. Under `workflows:` goes the `name:` of the checks' workflow, and under `checks:` its file:

```yaml
name: TestFlight
on:
  workflow_run: { workflows: [CI], types: [completed], branches: [main] }
  schedule: [{ cron: "41 * * * *" }] # In case a finished run started nothing, and for one more try after a failure
  workflow_dispatch:
permissions: { contents: write, actions: read, checks: read, statuses: write }
concurrency: { group: testflight, cancel-in-progress: false }
jobs:
  testflight:
    uses: ourostack/apple-distribution-kit/.github/workflows/testflight.yml@main
    with:
      name: Example
      bundle-id: app.example
      project: Example.xcodeproj
      scheme: Example
      feel-tests: ExampleUITests/FeelUITests # a test target and class
      app: Example ExampleWidget project.yml # every folder and file the app is built from: a change in one left out sends nothing
      checks: ci.yml
      prepare: xcodegen generate # leave this out when the project is in git
    secrets:
      key-id: ${{ secrets.APP_STORE_CONNECT_API_KEY_ID }}
      issuer-id: ${{ secrets.APP_STORE_CONNECT_API_ISSUER_ID }}
      key-base64: ${{ secrets.APP_STORE_CONNECT_API_KEY_BASE64 }}
```

- **Which commit goes out:** main's newest that passed every workflow in `checks`, when something in `app` changed since the last build. The Ouro Feel tests then run on that exact commit, on a folded iPhone Duo, while another Mac builds it and sends it to Apple. Testers get the build only once they have passed. When they fail, the build stays with Apple, nobody is given it, it never goes to the App Store by itself, and the next build takes the next number.
- **Signing** needs no certificate or profile of yours: Apple signs with the team's cloud-managed certificate. The app's entitlements go along, and so do its extensions' own. The run fails if signing made a certificate.
- **Testers** get no notification for each build. TestFlight shows them the newest, and What to Test says what's new in it: see "Tell testers what's new", below.
- **A failure** is tried once more within the hour, and then waits for the next change to the app. Running the workflow by hand tries it again.
- **What each run came to** is on the commit it tried, as the status "TestFlight": the build testers have, what failed, or that no Mac came for the tests or the build. A run with nothing to send has a notice, "Nothing to do", that says why.
- **To hold builds on purpose**, put the reason in `distribution/testflight-held.txt`. Delete the file to go on.
- **To try a change to signing** in a pull request, call the workflow with `send: false`. It signs that commit as a release does and sends nothing. The app needs its App Store Connect record for that too.
- **What's out:** a commit whose build testers have carries the tag `testflight/<build>` and the status "Build <build> is on TestFlight". The next section sends those builds to the App Store.

A Mac app, or an app in a workspace, isn't covered yet: write its workflow with the commands in "TestFlight Lane".

### Tell testers what's new

Each pull request that changes something a person can see adds one file to `whats-new/`, named after the change, such as `whats-new/bigger-play-button.md`. It holds one line: what's new, then where to find it.

```
Play/Pause is bigger, so it's easier to hit without looking. It's under the trackpad.
```

The workflow writes What to Test from these files, in the app's main language, so nobody writes one for a build. Notes added since the last build testers got come first, under "New in this build:". Up to three older ones from the last two weeks follow under "Also new lately:", for a tester who missed a build. When every new note says `Nothing to see.`, it says "Nothing new to try in this build." When there is no new note at all, it says "This build came without notes." and the run warns you.

- Write for somebody who only uses the app, in the words on the screen, in 200 characters or fewer. TestFlight shows Markdown and links as typed, so leave them out.
- If nobody could notice the change, the line is `Nothing to see.` Testers never see that one.
- Add a new file each time. Editing an old one doesn't make it new again.
- `distribution/what-to-test.txt` can hold what is worth trying in every build. It goes below the notes, so don't say what changed there.
- Without a `whats-new/` folder, testers get only `distribution/what-to-test.txt`, the same for every build, and the run warns you.

A forgotten note leaves testers to find the change themselves, so have the app's checks ask for it on each pull request. Name what people see under `app`, and leave out files such as `project.yml`:

```yaml
  whats-new:
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
        with: { fetch-depth: 2 }
      - uses: ourostack/apple-distribution-kit/testflight@main
        with: { app: Example ExampleWidget }
```

## Every green build reaches the App Store

Once Apple has approved a version of an app, each TestFlight build of main goes to App Review by itself and goes live on approval. A version that waits for review or is in review is left alone, because taking it back sends it to the end of Apple's queue. The next run after it goes live sends the newest build.

Each run also puts the newest build that may go public into the app's internal TestFlight groups, if no internal tester has it yet and the app has such a group. It sends no notification, and the run says which build it gave them. If it can't, the run says why as a warning and the release goes on. An iPhone upload usually does this itself; a Mac upload doesn't, so without this a Mac build could go public with nobody able to try it first. It happens while an earlier version is still with App Review.

The workflow in "Every green change reaches testers" does the first two. An app with a TestFlight workflow of its own needs all three:

1. **It publishes only green commits of main, and tags each one** `testflight/<build number>`, or another prefix you give as `build-tags`. Only builds with such a tag on main can go public.
2. **It takes the version number from the kit**, where it already builds the kit and writes its key config, and passes the number to `xcodebuild` as `MARKETING_VERSION`. Apple closes a number once it is approved, so a project that keeps its own stops after one release. While a version is with App Review, new builds already get the number after it:

   ```sh
   version="$(node "$APPLE_DISTRIBUTION_KIT_BIN" store next-version --bundle-id app.example --project "$version" --config "$APPLE_DISTRIBUTION_KIT_CONFIG")"
   ```
3. **You know its `name:`**, for `workflows:` below.

Then add `.github/workflows/app-store.yml`. It can be there from the start: it sends nothing until Apple has approved a first version, but it needs the app's record and the key.

```yaml
name: App Store
on:
  workflow_run: { workflows: [TestFlight], types: [completed] }
  schedule: [{ cron: "23 * * * *" }]
  workflow_dispatch:
permissions: { contents: read, issues: write, pull-requests: read, statuses: read }
concurrency: { group: app-store, cancel-in-progress: false }
jobs:
  release:
    runs-on: ubuntu-latest
    # environment: <the one that holds the key, if any>
    steps:
      - uses: actions/checkout@v5
        with: { fetch-depth: 0 }
      - uses: ourostack/apple-distribution-kit/app-store@main
        with:
          bundle-id: app.example
          key-id: ${{ secrets.APP_STORE_CONNECT_API_KEY_ID }}
          issuer-id: ${{ secrets.APP_STORE_CONNECT_API_ISSUER_ID }}
          key-base64: ${{ secrets.APP_STORE_CONNECT_API_KEY_BASE64 }}
```

Every input is described in [`app-store/action.yml`](../app-store/action.yml), such as `platforms` for a Mac app.

- **A rejection** opens an `app-review` issue in the app's repository and holds App Store releases until it closes. Closed by a pull request ("Fixes #12"), it sends the first build that contains that pull request. Closed by hand, it sends the newest build, which suits a listing fix or a reply to Apple. TestFlight carries on throughout.
- **A review that takes much longer than normal** opens one `long-review` issue in the app's repository, so an agent hears about it once. It says how long it has been, which build waits behind it, and how to read whether Apple has written, which the API doesn't say. It holds nothing and the version keeps its place. It closes by itself when the review is over, and closing it sooner doesn't bring it back. Much longer is three times what the app's last three approved reviews normally took, but never under 2 days or over 3. Apple gives no end date for a review, so the next submission shows the longest it can have taken.
- **Anything else Apple refuses**, such as a missing screenshot, opens a "stuck" issue with Apple's reason. The action retries every hour and closes the issue when it works.
- **What's New** comes from the listing file, `distribution/app-store.json`, when `version.versionString` there is the version being sent, so old notes never repeat. The action reads that file from the commit of the build it sends, so notes merged with a later fix wait for the build that has it. A correction to the notes alone needs a new build too, except in answer to a rejection, which uses the file on main. A listing your workflow makes is in no commit, and is used as it is. Each language's own `localizations.<language>.whatsNew` is written for that language, over what the version had, so a newer build brings its own notes. A language without its own keeps what someone wrote in App Store Connect, or else gets `version.whatsNew`. A language left with nothing gets "Fixes and improvements.", and the run warns and names it. A character App Store Connect refuses, such as 💪, is taken out of the notes, and the run says which.
- **The description and the age rating** go with every build too, from the same listing file as What's New and only where they differ from App Store Connect: `version.description` for the app's main language, and `ageRating`, Apple's answers by their API names. They describe the app, not one version, so they are sent even when `version.versionString` is older. Before, they went out only when someone sent them by hand while a version was open, which this action leaves no time for. Correct them in the listing file: an edit made in App Store Connect is replaced by the next build. Leave either out and the kit leaves it alone. Apple's App Privacy answers have no API; see the next point.
- **The rest of the listing, screenshots included**, goes with every build when the app sets `whole-listing: true`: see [below](#the-whole-listing-screenshots-included).
- **App Privacy**: an update that collects data the app's answers don't cover is kept back, and the "stuck" issue names each type. The action compares every `.xcprivacy` file in the build's commit with the answers on the app's public page in the US App Store. So declare new data in `PrivacyInfo.xcprivacy` in the pull request that starts collecting it, then add the answers in App Store Connect and publish: [Apple takes them at any time, without an app update](https://developer.apple.com/app-store/app-privacy-details/). The build goes out within the hour. Until a first version is live there is no public page to compare with, so nothing is kept back: if Apple rejects that version, its issue lists what the newest build declares, for you to check and publish before you close it.
- **A build that isn't fit for the public yet** stays on TestFlight while it has no `build-tags` tag, and with no tagged build at all nothing is sent. An app whose builds need a check that CI can't do uses a prefix of its own, such as `app-store/`, and tags a build once it has passed.
- **Phased release**: `"phasedRelease": true` under `version` releases each update over 7 days, as Apple offers.
- **A version approved for manual release** is released: an app that adds this file releases automatically.
- **A serious fault in a waiting build**: `store release --replace-waiting --builds <build>` takes the version back and sends that build. Its wait for review starts again, so the action never does this.
- **The first submission** is the app team's: `store release --first`. If Apple rejects it, that is handled like any other rejection.
- **Answers App Review wants in its notes**: `store release --rejection-handled --builds <build> --review-notes answers.txt` replaces the notes and sends the build again. Apple copies the notes to each later version, so send them once.

### The whole listing, screenshots included

With `whole-listing: true`, a change merged to the listing file reaches the App Store with the next build, like the code does. Only what differs from App Store Connect is sent, so pictures are uploaded only when they changed.

```yaml
          whole-listing: true
          screenshots: distribution/app-store/screenshots
```

```json
{
  "version": { "copyright": "2026 Example" },
  "categories": { "primary": "BOOKS", "secondary": "EDUCATION" },
  "contentRightsDeclaration": "DOES_NOT_USE_THIRD_PARTY_CONTENT",
  "review": { "contactEmail": "help@app.example", "demoAccountRequired": false, "notes": "..." },
  "localizations": { "en-US": { "name": "Example", "subtitle": "...", "privacyPolicyUrl": "https://...", "description": "...", "keywords": "...", "promotionalText": "...", "supportUrl": "https://...", "marketingUrl": "https://..." } },
  "screenshots": { "iphone-69": { "displayType": "APP_IPHONE_67", "sizes": [[1320, 2868]] } }
}
```

- **A field the file leaves out, or sets to null, is left alone.** So to take back a field you added, set it to the old words instead of deleting it. Price and countries are never touched, and neither are creative assets, such as the product page header.
- **Each folder in `screenshots`** holds one set's PNGs for the app's main language, in the order of their names. A set whose folder is missing or empty keeps Apple's pictures, and the run warns and names it. The listing file comes from the build's own commit; the pictures come from the folder you pass, so make them from that commit if they can differ.
- **Before anything is changed**, the kit refuses pictures Apple would: a file that isn't a PNG, a size that isn't in `sizes`, transparency, more than 10, or the same picture twice.
- **If the listing can't be applied, the version is not sent.** The "stuck" issue says why at once, and the action tries again every hour. Apple locks a version's page when it is sent, so sending anyway would put a page that is old, or half changed, in front of people until the version after. For an urgent fix that a listing change is holding up, undo that change on main: the fix goes with the next build. Two things still hold it: Apple not taking pictures at all while a set is half replaced, and a half-sent set that the listing no longer has pictures for. For the second, delete the set in App Store Connect or put it back in the listing.
- **A new language** has to be added once in App Store Connect. Until then the version is held, and the issue says so.
- **Platforms share the name, subtitle, privacy link, categories and age rating.** Apple locks those while either platform's version is with App Review, so a change to one waits until both are out. An app on iPhone and Mac should run the action once for each platform, each with its own listing file, and give the shared fields in one of them only.
- **App Review details** can carry `contactPhone`, `demoAccountName` and `demoAccountPassword`. Don't commit those: add them to a copy of the file in the workflow. The run names the fields it changed and never their values, and takes the values out of any error. Apple doesn't show the demo password again, so it is sent with every version.

To see what would change without sending anything, run the action with `preview: true`, or `store preview-listing --bundle-id app.example --listing <file> --screenshots <dir>`. It compares the listing with the version a new one starts from.

### What stops a first submission

Apple names these only when you submit (Poopalz, 2026-12-22), so settle them first:

- **A price.** A new app already has a price schedule with no price in it. `GET /v1/appPriceSchedules/<id>/manualPrices` must list one, even for a free app.
- **App Compliance, in App Store Connect on the web:** the regulated medical device declaration (Health & Fitness and Medical apps), and for mainland China the Security Assessment and AI-generated content declarations.
- **Answers for App Review.** Apple sent Poopalz 1.0 back for these on 2026-12-23 (guideline 2.1, "Information Needed - New App Submission"), and any new app can get the same request. Have them ready before you submit:
  1. A recording from a real iPhone, iPad or Mac on the latest system, starting with the app opening. It shows the usual path and, where the app has them, sign-up, sign-in, account deletion, reporting and blocking, and anything paid. A simulator recording is not what Apple asks for.
  2. What the app is for and who it is for.
  3. How to reach its main features, with a demo sign-in or sample files if they need one.
  4. The outside services it relies on, such as sign-in, payments, data or AI.
  5. What differs by region, or that nothing does.
  6. Papers for a regulated field or for someone else's protected material.
  7. What In-App Purchase sells, if anything.

  Put 2 to 7 in a text file, written from what the submitted build really does, and pass it as `store release --first --review-notes answers.txt`.

## App Review: watching and reading rejections

While any version is with App Review, check its state at the start of every session and after every long wait, not only CI. Apple announces a rejection by email and in App Store Connect, so a rejection can sit unseen for hours: Spoonjoy's iOS 1.0 rejection went unnoticed for about eleven hours while agents watched CI.

```sh
apple-distribution-kit review status --bundle-id app.example [--platform IOS|MAC_OS] [--json]
```

`review status` needs only the API key. It lists every App Store version and review submission, and warns when no countries are chosen for the app (`hasAvailability: false`). Apple still approves such an app and calls it `READY_FOR_SALE`, but its App Store page is a 404: Ouro MD 0.9.113 was approved that way in December 2026. In code, `readReviewStatus(client, { bundleId })` returns the same data, and `reviewTransition(previous, current, label)` decides what a state change should announce, for a scheduled watch that comments on an issue or sends an alert.

| State | Meaning | Next step |
| --- | --- | --- |
| `WAITING_FOR_REVIEW`, `IN_REVIEW` | With App Review | Keep watching |
| `REJECTED`, `METADATA_REJECTED`, `INVALID_BINARY` (review submission `UNRESOLVED_ISSUES`) | Rejected | Read the reason, fix, resubmit |
| `PENDING_DEVELOPER_RELEASE` | Approved, release type `MANUAL` | Release it |
| `PENDING_APPLE_RELEASE`, `PROCESSING_FOR_APP_STORE` | Approved, Apple is releasing it | Keep watching |
| `READY_FOR_SALE`, `READY_FOR_DISTRIBUTION` | Live, unless `hasAvailability` is false | Choose countries if it is false, then stop watching |

### Reading App Review's reason

The reason text lives in Resolution Center, and only a signed-in Apple ID web session can read it:

| Route | With the API key |
| --- | --- |
| `https://api.appstoreconnect.apple.com/v1/resolutionCenterThreads`, `/v1/apps/{id}/resolutionCenterThreads` | HTTP 404, not part of the public API |
| `https://appstoreconnect.apple.com/iris/v1/...resolutionCenterThreads` | HTTP 401, needs a web session |

Both results come from [spoonjoy-apple run 40384846591](https://github.com/spoonjoy/spoonjoy-apple/actions/runs/40384846591). The iris paths are unofficial; they were observed in [App-Store-Connect-CLI #775](https://github.com/rudrankriyam/App-Store-Connect-CLI/issues/775) and may change.

`readReviewMessages(get, { appId, submissionId })` reads the threads, messages (converted from HTML to text) and rejection reasons. `get` is your own authenticated GET against `https://appstoreconnect.apple.com`. The kit never takes the session itself. When the session is missing, the result carries a `requiresHuman` asking the operator to sign in. Follow the steps below first, because agents with their own account sign in themselves.

To get a session, pick the browser first. If the operator has given agents their own App Store Connect account, use the agents' own browser profile. Otherwise borrow the operator's signed-in browser. Then:

1. Start Playwright MCP in extension mode against that browser profile, which needs the Playwright Extension. It reads the connection token from the profile; never print it, and redact it from the connect page's address in any output.
2. Run navigation and actions in one MCP session. Each new session opens a new connect page.
3. Open `https://appstoreconnect.apple.com/apps`. If it lands on `/login`, nobody is signed in, or the session has expired. In the agents' profile, sign in with the agents' account, using a tool that fills in the password without showing it to you. If there is no such account or tool, or Apple asks for something you can't do, ask the operator to sign in. Never type a password yourself, and never ask for one.
4. From that page, call `fetch(path, { credentials: "include" })` for `/iris/v1/resolutionCenterThreads?filter[reviewSubmission]=<submission id>`, then `/iris/v1/resolutionCenterThreads/<thread id>/resolutionCenterMessages?include=fromActor,rejections`, and pass that as `get`.

Never write session cookies or the extension token to git, logs, issue or PR text, or notes.

Apple also emails the account holder "There's an issue with your <app> (<platform>) submission." from `no_reply@email.apple.com`. The email signals a rejection but carries no reason.

## Pre-submission: Guideline 4.8 login services

Run this before every App Store submission of an app that has a sign-in screen. Apple rejected Spoonjoy for Mac 1.0 (build 2) on 2026-11-02 under Guideline 4.8:

> The app uses a third-party login service, but does not appear to offer as an equivalent login option another login service with all of the following features: limits data collection to the user's name and email address; allows users to keep their email address private; does not collect interactions with the app for advertising purposes without consent ... Note that Sign in with Apple is a login service that meets all the requirements specified in guideline 4.8.

The app did offer Sign in with Apple, with the entitlement, but its button came last, below the email form and the "Continue with Google" and "Continue with GitHub" buttons. The rule: an app that offers a third-party login must offer Sign in with Apple too, and App Review expects it first or at least as prominent.

```sh
apple-distribution-kit review login-services [--root <dir>] [--json]
```

It reads every `.swift` and `.entitlements` file under `--root` (default: the working directory), skipping `.build`, `DerivedData`, `node_modules`, `Pods`, `Carthage`, `SourcePackages`, `.swiftpm`, `vendor`, `.git` and test code (`Tests/`, folders ending in `Tests`, files ending in `Tests.swift` or containing `UITests`). Comments are ignored. If the app offers a third-party login (a "Continue with Google"-style button title, or the Google, Facebook, Firebase, Supabase or Amplify sign-in SDKs, or an Auth0 social connection; the list is `THIRD_PARTY_LOGIN_MARKERS` in `src/login-services.ts`), it fails when:

- no Sign in with Apple appears in code (`SignInWithAppleButton`, `ASAuthorizationAppleIDButton` or `ASAuthorizationAppleIDProvider`);
- no `.entitlements` file grants `com.apple.developer.applesignin` (a file without it, next to one with it, gets a note: fine for an extension, not for an app target);
- in a file that has both, the Sign in with Apple button is placed after the first third-party sign-in control (a button title, an SDK button, or a generic OAuth provider loop or sign-in call). A button inside a helper view (`var appleButton: some View`) or a view struct in the same file (`AppleRow()`) counts where it is used.

With no third-party login, 4.8 does not apply and it passes. An Auth0 or MSAL import alone does not count, since 4.8 exempts an app's own and enterprise account systems. It exits 1 on any finding, so it can gate CI. `checkLoginServices(files)` is the same check as a pure function. Order is judged from source order within one file; buttons in different files are not compared, and the pass line says so. The comment scanner does not understand `"""` multiline or `#"…"#` raw strings, so comment markers inside them can hide code.

In an app's CI, before the App Store upload step (the kit has no npm package yet, so build it from source):

```yaml
- name: Guideline 4.8 login services
  run: |
    git clone --depth 1 https://github.com/ourostack/apple-distribution-kit "$RUNNER_TEMP/adk"
    (cd "$RUNNER_TEMP/adk" && npm ci && npm run build)
    node "$RUNNER_TEMP/adk/dist/cli.js" review login-services --root .
```

Where the kit is installed (`npm link`, or `npx apple-distribution-kit` once it is published), run `apple-distribution-kit review login-services --root .`.

If App Review rejects under 4.8 while Sign in with Apple is already there, replying in Resolution Center that the app offers it is allowed, but the fix that sticks is putting its button first.

Check these by hand before submitting; the command only notes them:

- [ ] Guideline 5.1.1(v): an app that creates accounts lets people delete their account from inside the app. The command notes where it found account creation and deletion in code.
- [ ] App Review notes carry working demo credentials (or a demo mode) for any sign-in the reviewer needs.


## Pre-submission: every screenshot is different

Spoonjoy's iPhone Duo listing once showed two pictures twice: each at the inner screen's size, and again at the outer's. `store release` and the `app-store` action read the pictures of the version they are about to send, and stop before sending when a set shows one twice. The action's "App Store release is stuck" issue then names the pair; replace or remove one of the two, and the next run sends the version.

To find a repeat before it is uploaded, run the same check on a folder of PNGs, one folder for each set:

```sh
apple-distribution-kit review screenshots --root distribution/app-store/screenshots
```

In a workflow, after the step that makes the pictures, `uses: ourostack/apple-distribution-kit/screenshots@main` with `root`.

It exits 1 on a repeat. Size, shape and a slightly different layout don't hide one; how alike is too alike is `SAME_PICTURE` in `src/screenshots.ts`.

## CI Signing

Ephemeral CI runners start with an empty keychain. If `xcodebuild -allowProvisioningUpdates` runs there with an App
Store Connect API key, Xcode creates a new "Created via API" development certificate on every run, Apple emails the
team for each one, and the provisioning fetch inside Xcode becomes a failure point ("The network connection was lost",
then "No profiles for ..."). The `signing` commands replace that with one long-lived Apple Distribution certificate
stored as CI secrets. A normal run creates no certificate and `xcodebuild` makes no Apple network calls.

### Secrets

| Secret | Contents |
| --- | --- |
| `APPLE_DISTRIBUTION_CERTIFICATE_P12_BASE64` | Base64 of the p12 holding the Apple Distribution certificate and its private key |
| `APPLE_DISTRIBUTION_CERTIFICATE_PASSWORD` | The p12 password |
| `APP_STORE_CONNECT_API_KEY_ID`, `APP_STORE_CONNECT_API_ISSUER_ID`, `APP_STORE_CONNECT_API_KEY_BASE64` | The App Store Connect API key, written to the kit config file as in the TestFlight lane |

One Apple Distribution certificate signs every iOS and macOS App Store build for the team, so store it once as
organization secrets where the organization allows it, and as repository secrets in repositories outside that
organization. Apple allows only a few distribution certificates per team, so reuse this one rather than creating one per
app.

### Create the certificate (once a year)

Run this on a trusted machine with the App Store Connect key config. It creates the certificate through the API, packs a
p12 with a random password and truncates the private key, CSR and intermediate files. It prints the certificate ID and
expiry, never a secret.

```bash
out="$(mktemp -d)"
apple-distribution-kit signing create-certificate --out-dir "$out"
gh secret set APPLE_DISTRIBUTION_CERTIFICATE_P12_BASE64 --org <org> --visibility all < "$out/certificate.p12.base64"
gh secret set APPLE_DISTRIBUTION_CERTIFICATE_PASSWORD --org <org> --visibility all < "$out/certificate.password"
: > "$out/certificate.p12.base64"; : > "$out/certificate.password"
```

Use `--repo <owner/name>` instead of `--org` for a repository outside the organization. To renew, create a new
certificate and replace both secrets; the next run creates fresh profiles for it automatically.

### Turn on a capability for an app

```bash
apple-distribution-kit signing enable-capability \
  --bundle-id app.example --capability PUSH_NOTIFICATIONS --dry-run
```

`--dry-run` reads the app from Apple, says what would change and changes nothing. Run it again without `--dry-run` to
turn the capability on. One that is on already is left alone. `signing enable-capability --help` lists the names Apple
uses; Sign in with Apple is `APPLE_ID_AUTH`.

Turning one on makes the app's existing provisioning profiles invalid. `signing profiles` makes new ones. App groups,
iCloud containers and merchant ids are then chosen in Xcode or on developer.apple.com, and the command says so. Sign in
with Apple is turned on with the app as its own primary, Data Protection as complete protection, and iCloud with
CloudKit support.

### Use it in a workflow

```yaml
- name: Record existing certificates (before anything can create one)
  run: node "$APPLE_DISTRIBUTION_KIT_BIN" signing snapshot-certificates --out "$RUNNER_TEMP/adk-signing/certificates-before.json"

- name: Import long-lived signing identity
  env:
    APPLE_DISTRIBUTION_CERTIFICATE_P12_BASE64: ${{ secrets.APPLE_DISTRIBUTION_CERTIFICATE_P12_BASE64 }}
    APPLE_DISTRIBUTION_CERTIFICATE_PASSWORD: ${{ secrets.APPLE_DISTRIBUTION_CERTIFICATE_PASSWORD }}
  run: |
    node "$APPLE_DISTRIBUTION_KIT_BIN" signing import \
      --keychain "$RUNNER_TEMP/adk-signing.keychain-db" \
      --state "$RUNNER_TEMP/adk-signing/state.json"

- name: Install App Store provisioning profiles
  run: |
    node "$APPLE_DISTRIBUTION_KIT_BIN" signing profiles \
      --state "$RUNNER_TEMP/adk-signing/state.json" \
      --team-id "$TEAM_ID" \
      --bundle-id app.example \
      --bundle-id app.example.widget \
      --xcconfig "$RUNNER_TEMP/adk-signing/signing.xcconfig" \
      --export-options "$RUNNER_TEMP/adk-signing/ExportOptions.plist" \
      --export-options-base distribution/ExportOptions.testflight.plist

- name: Archive and export
  run: |
    xcodebuild -project App.xcodeproj -scheme App -configuration Release \
      -destination generic/platform=iOS -archivePath build/App.xcarchive \
      -xcconfig "$RUNNER_TEMP/adk-signing/signing.xcconfig" archive
    xcodebuild -exportArchive -archivePath build/App.xcarchive -exportPath build/export \
      -exportOptionsPlist "$RUNNER_TEMP/adk-signing/ExportOptions.plist"

- name: Revoke API-created development certificates (safety net)
  if: always()
  run: node "$APPLE_DISTRIBUTION_KIT_BIN" signing revoke-api-certificates --best-effort --baseline "$RUNNER_TEMP/adk-signing/certificates-before.json"

- name: Delete signing keychain
  if: always()
  run: node "$APPLE_DISTRIBUTION_KIT_BIN" signing delete-keychain --keychain "$RUNNER_TEMP/adk-signing.keychain-db"
```

What each command does:

- `signing import` creates a temporary keychain with a random password, imports the p12 from the two environment
  variables (rename them with `--p12-base64-env` and `--password-env`), adds the keychain to the search list and writes
  the identity's SHA-1, serial and expiry to the state file.
- `signing profiles` finds the certificate by serial, then for each `--bundle-id` reuses the active profile named
  `ADK CI <bundle id> <certificate id>` or creates it (deleting an invalid or expiring one with that name first). It
  installs the profiles where Xcode looks for them, writes an xcconfig that switches every target to manual signing
  and picks each target's profile by bundle identifier, and writes manual export options over `--export-options-base`.
  List every signed target's bundle identifier, including app extensions. The default profile type is `IOS_APP_STORE`.
- Every GET and DELETE to App Store Connect is retried on network loss or a retryable status, 4 attempts in total by
  default with backoff from 2 seconds (`--retries <n>` changes the attempt count). Creating a certificate or profile is
  never retried, so a lost response cannot create a duplicate.
- `signing snapshot-certificates` writes the id of every certificate on the account to `--out`. Run it before any
  step that could create a certificate.
- `signing revoke-api-certificates` is the safety net. It revokes only development certificates named "Created via
  API" whose id is not in the `--baseline` file, so it removes only what this run created. It never touches a
  certificate that existed before the run, even one with the same name (another repository's long-lived CI development
  certificate is also named "Created via API"), and never touches distribution, Developer ID, Mac or personal
  certificates. It refuses to run without `--baseline`; with `--best-effort` a missing baseline revokes nothing. It says
  `Nothing to revoke` on a normal run. `--dry-run` lists what it would revoke.
- `signing delete-keychain` removes the temporary keychain and its search-list entry.

Do not pass `-allowProvisioningUpdates` or API key arguments to `xcodebuild` with this setup; nothing in the archive or
export needs Apple's servers.
## Apple Developer inspection and guarded keys

The separate `developer` command family uses an explicitly enrolled Apple Developer
web session, **not** App Store Connect JWT credentials. Inspection stays read-only;
separate private plan/apply/reconcile commands support scoped Sign in with Apple
and push key creation, revocation and one-time download. A separately guarded lane configures
existing Services IDs as documented below; Services ID creation/deletion, arbitrary
PATCH and agreement acceptance remain excluded.
Existing ASC and signing commands are unchanged. Node 22 or newer is required.
This Developer credential-store milestone supports **macOS and Linux only**.
Windows and other platforms fail closed with `unsupported_platform` before
reading stdin/files, enrolling/loading credentials, refreshing the store or
extracting credential headers. No Windows ACL credential-store adapter exists.

```sh
# Create a private destination directory (not inside a source checkout).
mkdir -m 700 "$HOME/.apple-developer-session"

# Enrollment is local only: no Apple request is made by import.
apple-distribution-kit developer session import \
  --team-id TEAM123456 \
  --session-file "$HOME/.apple-developer-session/session.json" \
  --input "$HOME/.apple-developer-session/enrollment.json" --json

# --input - (or omitted --input) consumes the same JSON from stdin.
apple-distribution-kit developer status \
  --team-id TEAM123456 --session-file "$HOME/.apple-developer-session/session.json" --json
apple-distribution-kit developer keys list \
  --team-id TEAM123456 --session-file "$HOME/.apple-developer-session/session.json" --json
apple-distribution-kit developer keys get --key-id ABC123DE45 \
  --team-id TEAM123456 --session-file "$HOME/.apple-developer-session/session.json" --json
```

Every command requires an explicit ten-character uppercase alphanumeric team ID and
an explicit private session file; `keys get` also requires a key ID of the same syntax.
Unknown, duplicate and missing options are errors. Never put cookie values in arguments.

The enrollment input is a private file or stdin. It can be a signed-in browser's cookies as a plain list, exactly as
Playwright gives them for Apple's Developer pages:

```js
writeFileSync(privateFile, JSON.stringify(await context.cookies("https://developer.apple.com/services-account/QH65B2/")), { mode: 0o600 });
```

The kit keeps the ones Apple's Developer pages use, drops the rest, and refuses a list with none. So an agent with its
own signed-in browser can enroll without a person. Delete the cookie file afterwards, and run `developer status` to check
that Apple accepts the session: import itself asks Apple nothing.

Or name the team and give exactly the cookies to use, where one that doesn't fit is an error:

```ts
{
  teamId: string;
  cookies: Array<{
    name: string;
    value: string;
    domain: string;
    path: string;
    secure: boolean;
    httpOnly: boolean;
    expires: number; // CDP seconds since epoch; -1 means session cookie
    sameSite?: "Strict" | "Lax" | "None";
  }>;
}
```

Expired, insecure and out-of-scope cookies are never enrolled. Only cookies eligible
for `https://developer.apple.com/services-account/QH65B2/` are accepted, with
domain/path/expiry semantics supplied by `tough-cookie`. No browser profiles are
enumerated, decrypted or imported. The input and destination must have private,
non-symlink parents; on POSIX their immediate parent must be owned by the current
user and have no group/world permissions. Files must be regular, owner-only,
current-user-owned and not hardlinked. Enrollment never overwrites an existing
destination: choose a new destination when manually re-enrolling.

The session store is **plaintext owner-only local storage**, not encryption or
Keychain storage. Keep both enrollment and store files outside Git, never share
them, and retire old files according to your local credential-handling policy.
POSIX ownership/mode checks are enforced on macOS/Linux. Windows is explicitly
refused at runtime, not permitted with weakened file checks.

`status` performs an actual scoped key-list read and returns `{ ready: true, teamId }`
only after HTTP 200, a JSON schema with numeric `resultCode: 0`, and valid keys.
List uses 50 keys per page, rejects duplicate/non-progressing pages, and fails
instead of silently returning partial data at the 100-page limit. Get verifies the
returned key ID. Summaries contain only `keyId`, `keyName`, validated `serviceIds`,
`canDownload`, `canRevoke` and, for a push key, `push` with its scope, environment and (from `get`) apps; other
service configurations, creator identity and private
key payloads are never returned.

Only the supported pinned Developer paths receive credentials; no arbitrary URL,
mutation path or raw request interface is exported. Redirects are
never followed, each request has a 15-second timeout, and exceptions/server strings
are replaced by stable `DeveloperError.code` values. A timed-out read is tried
once more with a fresh 15-second limit; other network failures are not retried.
After both read attempts time out, `timeout` says Apple did not answer and it is
safe to run the same command again. HTTP 401, recognized Apple
login redirects and HTML responses require manual sign-in; an empty/expired jar
also returns a native `RequiresHuman` sign-in gate. HTTP 403 is `permission_denied`,
not assumed to be 2FA. The verified numeric Apple `resultCode: 2100` returns
`agreement_required` with a native manual `RequiresHuman` agreement gate at
`https://developer.apple.com/register/agree/`. Unknown other nonzero result codes
remain sanitized `apple_error`; server text is never used to guess sign-in,
2FA or agreement gates. Agreement acceptance is always manual; no agreement is
accepted by this layer.

Eligible secure `Set-Cookie` updates on validated successful responses are
atomically persisted in the private store. A detected change to the loaded store
is not overwritten. Refresh acquires an exclusive owner-only
`<session-file>.refresh.lock` before re-reading, comparing or replacing the store.
Contention returns sanitized `session_store_busy` (CLI exit 5), without changing
the store or removing another command's lock. Successful and failed refreshes
release only the exact acquired lock, verified by its open descriptor's identity.
Existing locks, including stale locks left by an interrupted process, are never
automatically broken; confirmed abandoned locks require explicit local recovery.
Session cookies retain browser-style session-cookie lifetime until Apple rejects
them; persisted enrollment does not confer a new authenticated lifetime. Expiry,
server-side invalidation, MFA or changed agreements may require signing in again
and enrolling a fresh session. There is no promise of avoiding 2FA, and no
password/2FA/CAPTCHA automation.

Library usage:

```ts
import { createDeveloperClient, loadDeveloperSession, DeveloperError } from "apple-distribution-kit";

const teamId = "TEAM123456";
const session = loadDeveloperSession({ teamId, sessionFile: privatePath });
const client = createDeveloperClient({ teamId, session });
try {
  const status = await client.status();
  const keys = await client.keys.list();
  const key = await client.keys.get("ABC123DE45");
} catch (error) {
  if (error instanceof DeveloperError) {
    // Inspect the stable code / optional native requiresHuman; never dump credentials.
  }
}
```

JSON CLI success uses `{ ok: true, result }`; errors use
`{ error: { code, exit, thing, problem, fix, message, requiresHuman? } }`. Invalid arguments exit
2, and failed inspection or a human gate exits 5. Import reports only enrollment,
not live readiness. Neither library nor CLI returns arbitrary portal JSON.

## Push keys

`--service apns` plans a key that sends push notifications. The steps, the private files and the rules about lost
answers are the ones for Sign in with Apple keys, in the next section.

First find the app's internal id. It is the `id` in this answer, not the bundle identifier:

```sh
apple-distribution-kit asc get --path /v1/bundleIds --query "filter[identifier]=org.example.primary" --json
```

Then make the key, and download it into a new private file:

```sh
apple-distribution-kit developer keys plan --service apns \
  --action create --key-name "Example Push" \
  --team-id TEAM123456 --environment prod \
  --primary-app-id APP1234567 --primary-app-identifier org.example.primary \
  --session-file "$HOME/.apple-developer-session/session.json" \
  --plan-file "$HOME/.apple-developer-session/push-create.json" --json

apple-distribution-kit developer keys apply \
  --team-id TEAM123456 --environment prod \
  --session-file "$HOME/.apple-developer-session/session.json" \
  --plan-file "$HOME/.apple-developer-session/push-create.json" --json

# The key id is in the answer to apply.
apple-distribution-kit developer keys plan --service apns \
  --action download --key-id ABC123DE45 \
  --output "$HOME/.apple-developer-session/push.p8" \
  --team-id TEAM123456 --environment prod \
  --primary-app-id APP1234567 --primary-app-identifier org.example.primary \
  --session-file "$HOME/.apple-developer-session/session.json" \
  --plan-file "$HOME/.apple-developer-session/push-download.json" --json

apple-distribution-kit developer keys apply \
  --team-id TEAM123456 --environment prod \
  --session-file "$HOME/.apple-developer-session/session.json" \
  --plan-file "$HOME/.apple-developer-session/push-download.json" --json
```

Apple gives the file once. Put it in your vault, check that it's there, then delete the file.

- For a push key, `--environment` is Apple's own setting, not a label: `prod`, `sandbox` or `all`.
- A key is for one app unless you pass `--scope team`. Apple makes a key for one app work in one environment, so an
  app that needs both takes two keys.
- A key with `--scope team` can notify every app the team has, and may use `all`. It takes no primary app. Choose it
  only when that reach is what you want.
- [Apple allows](https://developer.apple.com/documentation/usernotifications/establishing-a-token-based-connection-to-apns)
  200 one-app keys for each environment, but only two whole-team keys. When there's no room, apply answers `key_limit`.
  Revoke one that nothing uses, then plan again under a new name: the plan that was refused stays closed.
- To see which push keys exist, run `keys list`. A push key has `push`, with its scope and environment. `keys get` adds
  the apps it can notify.
- If you're signed out, plan says so and writes nothing.

## Sign in with Apple plan / apply / reconcile

These commands bind one explicit team, primary internal App ID, unprefixed primary
bundle identifier and declared environment. **Environment is a bounded intent
label, not an Apple-side test/production barrier.** The resource verification is
the barrier: the primary's JSON API type/ID/identifier/seed must match, and an
existing key must have exactly one SIWA service and exactly one directly matching
`bundle` configuration. Additional services/configurations, related keys and
enabled non-SIWA capability flags are refused rather than silently dropped.

All examples below use illustrative IDs; supply your approved exact resources.
Use a private directory outside Git for the session, plan and output.

```sh
apple-distribution-kit developer keys plan \
  --action create --key-name "Example SIWA key" \
  --team-id TEAM123456 --environment test \
  --primary-app-id APP1234567 --primary-app-identifier org.example.primary \
  --session-file "$HOME/.apple-developer-session/session.json" \
  --plan-file "$HOME/.apple-developer-session/create-plan.json" --json

apple-distribution-kit developer keys apply \
  --team-id TEAM123456 --environment test \
  --session-file "$HOME/.apple-developer-session/session.json" \
  --plan-file "$HOME/.apple-developer-session/create-plan.json" --json

apple-distribution-kit developer keys reconcile \
  --team-id TEAM123456 --environment test \
  --session-file "$HOME/.apple-developer-session/session.json" \
  --plan-file "$HOME/.apple-developer-session/create-plan.json" --json
```

For revocation, plan with `--action revoke --key-id <id>` instead of `--key-name`.
For a one-time download, plan with `--action download --key-id <id> --output
<private-new-destination>`. Both still require the exact primary ID/identifier,
team, environment, session and plan file. Only create accepts `--key-name`; only
download accepts/requires `--output`. Apply/reconcile accept no target, action,
name, primary or destination overrides. Unknown/duplicate/missing options fail
before transport.

Plan performs only semantically read-only requests and creates an exclusive
owner-only artifact. It never creates/revokes/downloads a vendor key. Plans carry
an operation UUID, canonical SHA-256 integrity hash, exact scope/resource
fingerprint and (for create) the permission-selected legacy/v2 payload. Apply
checks integrity, re-reads the primary/key preconditions and named permission
flags, and refuses stale plans rather than selecting a different creation
version. A fresh scoped inventory supplies in-memory `csrf` / `csrf_ts` immediately
before the effect. Tokens never enter plans or receipts.

The stable private operation directory is
`$HOME/.apple-distribution-kit/developer-operations/<team-id>/`. Cooperating kit
commands share its exclusive owned team lock and resource indexes across session
clones, plan nonces and environment labels. A private intent is written/fsynced
before any effect; sanitized receipts are atomically persisted afterward. Keep
this directory and its intents/indexes: deleting or moving the whole authority
directory defeats local replay protection. Unknown outcomes, missing/corrupt
referenced intents and stale/foreign/replaced locks fail closed. No command
automatically breaks a stale lock.
Each authority hierarchy entry is made durable by fsyncing its containing
directory before proceeding, including entries adopted after an interrupted
creation. Directory descriptors close even when fsync fails, and a failed
durability barrier prevents vendor effects.

There is **no automatic retry** of create, revoke or download, including network,
HTTP, body/schema, postcondition or post-request disk failures. A timeout after
an effect produces an uncertain receipt: do not repeat apply;
run `developer keys reconcile` with the same scope and plan file instead.
An uncertain download needs the local recovery inspection described below;
reconciliation cannot verify it. An unresolved same-resource effect also blocks
fresh plans; pending is not treated as absent.
Completed replays return the persisted receipt without vendor I/O. Reconcile is
read-only: a uniquely named, exactly bound created key can settle creation; a
complete inventory proving exact target absence can settle revocation. No visible
match after uncertain creation does not authorize another create. A later
intentional same-name creation requires the earlier operation settled and the
earlier created resource verified absent.
Reconciliation preserves sanitized error codes and native agreement/sign-in
human gates while retaining `state: "uncertain"` and CLI exit 5; it never
retries a key mutation to recover from an authentication or persistence failure.

Download exclusively reserves a new owner-only regular destination before the
one-time GET. Existing files, links and permissive destinations are never
overwritten. The bounded response must parse as a PKCS#8 EC/P-256 private key;
content/hash and owned file identity are checked after fsynced persistence.
A private operation-local recovery artifact is persisted before writing the final
destination, so final-destination disk failure retains private recovery material.
Its pointer is in the private journal, **never in public receipts**. An uncertain
download cannot be reconstructed from inventory and is never requested again,
including during reconcile. Local recovery requires explicit inspection of the
private artifacts; the kit has no retry/unlock/recovery mutation command.

Exact library entry points:

```ts
import {
  planDeveloperKey, applyDeveloperKey, reconcileDeveloperKey,
  type DeveloperKeyPlanOptions, type DeveloperKeyScope
} from "apple-distribution-kit";

const input: DeveloperKeyPlanOptions = {
  action: "create", keyName: "Example SIWA key",
  teamId: "TEAM123456", environment: "test",
  primaryAppId: "APP1234567", primaryAppIdentifier: "org.example.primary",
  sessionFile: privateSessionPath, planFile: privatePlanPath
};
const planned = await planDeveloperKey(input); // Promise<DeveloperKeyPlanSummary>
const scope: DeveloperKeyScope = {
  teamId: input.teamId, environment: input.environment,
  sessionFile: input.sessionFile, planFile: input.planFile
};
const applied = await applyDeveloperKey(scope); // Promise<DeveloperKeyReceipt>
const reconciled = await reconcileDeveloperKey(scope); // Promise<DeveloperKeyReceipt>
```

`DeveloperKeyPlanOptions` is a discriminated union: create requires `keyName`,
revoke requires `keyId`, and download requires `keyId` plus `output`. `fetch` is an
optional injected transport on scope/options (useful for offline tests); it never
changes the pinned destination contracts or permits automatic retries.
Summaries/receipts allowlist only operation/scope/resource metadata, with a
download SHA-256 on verified completion. They never contain creator metadata,
raw vendor responses, cookies, CSRF, PEM, destinations or recovery paths.
Uncertainty returns `{ ok: false, result: { state: "uncertain", ... } }` and exit
5, optionally with a sanitized `errorCode` and native `requiresHuman` gate.
Pre-effect refusals use the existing error envelope. An agreement-required
response remains an explicit manual gate, never authorization to accept terms.
This includes numeric `2100` in a non-PEM download error body; JSON is never
accepted as a successful private-key download.

### Existing Services IDs

Services ID inspection and guarded configuration use the same private Developer
session, pinned transport and durable operation helpers as the key lifecycle.
These commands operate on **existing** Services IDs only: there is no create,
delete, generic PATCH, unrelated capability disable, consent-grant or team
capability operation.

```sh
apple-distribution-kit developer services get \
  --team-id TEAM123456 \
  --session-file "$HOME/.apple-developer-session/session.json" \
  --service-id SVC1234567 --identifier org.example.web --json

apple-distribution-kit developer services plan \
  --team-id TEAM123456 --environment test \
  --session-file "$HOME/.apple-developer-session/session.json" \
  --plan-file "$HOME/.apple-developer-session/service-plan.json" \
  --config "$HOME/.apple-developer-session/service-desired.json" --json

apple-distribution-kit developer services apply \
  --team-id TEAM123456 --environment test \
  --session-file "$HOME/.apple-developer-session/session.json" \
  --plan-file "$HOME/.apple-developer-session/service-plan.json" --json

apple-distribution-kit developer services reconcile \
  --team-id TEAM123456 --environment test \
  --session-file "$HOME/.apple-developer-session/session.json" \
  --plan-file "$HOME/.apple-developer-session/service-plan.json" --json
```

The owner-only, nonsymlink desired JSON accepts exactly these six properties:

```json
{
  "serviceId": "SVC1234567",
  "identifier": "org.example.web",
  "primaryAppId": "APP1234567",
  "primaryAppIdentifier": "org.example.primary",
  "domains": ["login.example.org"],
  "returnUrls": ["https://login.example.org/Callback%2FExact?x=%2f"]
}
```

Scope comes from the explicit team/environment arguments, never from the config.
The environment label describes intended scope; it does not provide Apple-side
isolation. Both resource IDs are Apple's internal IDs; identifiers are separate,
unprefixed client/bundle identifiers. Inspection validates the exact Services ID,
team seed, `SERVICES` platform and exact SIWA capability reference, then separately
reads its associated primary to verify team and identifier. It uses the complete
parent include graph, not an unsupported leaf capability GET.

Domains and return URLs must be nonempty unique lists (at most 100 each).
Domains are normalized to lowercase and sorted; URL lists are sorted without
rewriting callback path/query spelling. Domains must be valid dotted hostnames,
not IP addresses, wildcards or local/private-use names. Return URLs must be
absolute HTTPS with an explicitly declared hostname, no userinfo, fragment,
nondefault port, control characters or malformed escapes. Supplied URLs are
never fetched. Unknown config fields and unsafe/ambiguous input fail before
network access.

Planning performs read-only parent/primary requests and exclusively publishes a
versioned, hashed private plan. The plan binds exact scope, identifiers, desired
lists and fingerprints of the current and intended complete relevant
configuration. Apply re-reads those preconditions and the desired primary's
ownership before any effect. It PATCHes the **parent** JSON API bundle resource,
retaining parent metadata and unrelated capability enabled states, inputs,
settings and primary associations. Unrecognized configuration shapes fail
closed rather than being silently dropped. Display-only input metadata is not
submitted as configuration.
Known read-only dates, response IDs, labels and validated navigation-only
`meta`/`links` relationships are accepted but are neither PATCHed nor used as
configuration fingerprints. Required resource relationships still need exact
`data` linkage. Unfamiliar relationship `data`, explicitly reported unexpanded
associations and unsupported non-null configuration fields fail closed. An
explicit SIWA `editable: false` permits inspection and verified no-op but blocks
effectful planning/apply before intent or PATCH.
Authoritative capability paging may not report more resources than the unique,
validated linkage contains. Such partial graphs fail before intent/PATCH, or
retain uncertainty if encountered after an effect. The attested `total: 0`
alongside nonempty linkage remains accepted; paging totals are not blindly
required to equal the linkage count.

Private service intents and resource indexes live at
`$HOME/.apple-distribution-kit/developer-services-operations/<team-id>/`.
This is a separate resource namespace, using the key lifecycle's shared
fsynced publication, integrity/index validation, private-directory and owned-lock
mechanisms. Keep it intact. A pending/uncertain service intent blocks all new
plans for that service across session clones and environment labels. Completed
or no-op replay does not erase other pending history.

An already exact configuration produces `noOp: true`; apply verifies it and
persists completion without PATCH. Otherwise completion requires a fresh parent
include-graph/primary read confirming the exact requested configuration **and**
unchanged unrelated capabilities and parent metadata. Unknown HTTP, network,
body, postcondition or persistence outcomes remain `state: "uncertain"` with no
automatic PATCH retry. Read-only reconcile can verify the full intended
postcondition or retain uncertainty; agreement/sign-in failures keep their
native manual gates. CLI uncertainty is `{ok:false,result:{state:"uncertain",
...},message}` with exit 5; `message` says why, when that's known, and goes to
stderr without `--json`. Pre-effect refusals use the existing sanitized error
envelope. Public outputs contain resource/configuration metadata, never cookies,
CSRF, raw server objects, creator information or private paths.
Once a pending intent exists, reconciliation session-load failures also retain
the operation's typed uncertain receipt, including validated `invalid_session`
or `unsafe_session_store` errors. Malformed/unsafe local storage does not imply a
sign-in gate. Before any intent exists, session-load failures remain ordinary
refusals and create no journal entry or vendor effect.

The resource-bound library interfaces are:

```ts
import {
  getDeveloperService, planDeveloperService,
  applyDeveloperService, reconcileDeveloperService,
  type DeveloperServiceGetOptions, type DeveloperServicePlanOptions,
  type DeveloperServiceScope
} from "apple-distribution-kit";

const inspection: DeveloperServiceGetOptions = {
  teamId: "TEAM123456", sessionFile: privateSessionPath,
  serviceId: "SVC1234567", identifier: "org.example.web"
};
await getDeveloperService(inspection); // Promise<DeveloperServiceSummary>

const scope: DeveloperServiceScope = {
  teamId: inspection.teamId, sessionFile: inspection.sessionFile,
  environment: "test", planFile: privatePlanPath
};
const input: DeveloperServicePlanOptions = {
  ...scope, serviceId: inspection.serviceId, identifier: inspection.identifier,
  primaryAppId: "APP1234567", primaryAppIdentifier: "org.example.primary",
  domains: ["login.example.org"],
  returnUrls: ["https://login.example.org/Callback%2FExact?x=%2f"]
};
await planDeveloperService(input); // Promise<DeveloperServicePlanSummary>
await applyDeveloperService(scope); // Promise<DeveloperServiceReceipt>
await reconcileDeveloperService(scope); // Promise<DeveloperServiceReceipt>
```

All options accept optional injected `fetch` for offline consumers without
changing the pinned destination/method contracts. Inspection returns
`teamId`, the six configuration fields and `enabled`. Plan summaries return the
six configuration fields plus `version:1`, `action:"configure-service"`,
`operationId`, `teamId`, `environment`, `planHash` and `noOp`. Receipts add
`state:"completed"|"uncertain"` and optional sanitized `errorCode` /
`requiresHuman`.
