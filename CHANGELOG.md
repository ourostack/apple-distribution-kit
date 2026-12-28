# Changelog

- Every command passes the kit's parse first, so an unknown flag, a missing argument or a bad value is refused with the kit's error (exit 2 usage, or 3 invalid), before any work runs.
- Commands other people see take `--why "<who asked you, and what they said>"`, and none of them needs it: `store release`, `testflight publish`, `xcode run`, `signing create-certificate`, `signing profiles`, `signing revoke-api-certificates`, and `developer keys apply|reconcile` and `developer services apply|reconcile`. For a while a call without it was refused. Ouro AX no longer asks for that.
- `--dry-run` on a command other people see previews what it would do and who would see it, and sends nothing. `signing revoke-api-certificates` keeps its own `--dry-run`.
- A malformed `--team-id`, `--key-id` or identifier on a `developer` command other people see is refused before anything runs, and the error says where to get a right one.
- The command table declares every command's flags. A flag it does not declare is refused.
- The kit's validation errors echo the value they refuse, so a typed value appears in the error line. Do not pass a secret as a flag value.

## Unreleased

- Every package in the kit's lockfile now installs from npm's public registry with a SHA-512 checksum, and a test keeps it so. Before, 15 came from another feed, so building the kit failed wherever that feed didn't answer.
- The `mac-app-distribution` skill has a download page take its version, date, minimum macOS and checksum from the release, or link to the newest one. Before, it asked agents to put them on the page and keep them current, so a page was wrong from the next release on.
- `developer session import` takes a signed-in browser's cookies as Playwright's `context.cookies(url)` lists them, and keeps the ones Apple's Developer pages use. Before, someone had to pick them out and add the team by hand, so agents made push keys in the browser instead. The library's `DeveloperEnrollment` input still works as it did.
- The agent plugin installs in Copilot CLI and Claude Code from this repository: see the README, "Agent plugin". The Agency command it gave before didn't work in every Agency. The plugin no longer carries a version number, which kept hosts on an old copy after a skill changed.
- The `app-store` action opens one `long-review` issue when a version has been with App Review much longer than normal, going by the app's last reviews and Apple's own figure. Before, every run said the version was left alone and ended green, however many days went by, and nobody was told. It holds no releases, and closes by itself when the review is over. `store release` gives the same as `longReview`. See the manual, "Every green build reaches the App Store".
- `developer keys plan --service apns` makes, downloads and revokes push keys through the same plan, apply and reconcile steps as Sign in with Apple keys. A key is for one app, in `prod` or `sandbox`, unless you ask for `--scope team`. Before, the kit could only make Sign in with Apple keys, so three apps' push keys were made by hand. `keys list` and `keys get` say what each push key reaches. See the manual, "Push keys".
- `developer` commands that find you signed out of Apple say so in plain words, and their JSON error's `fix` says what to do.
- The shared TestFlight workflow says on the commit why a build didn't go out: what failed, or that no Mac came. Before, the commit went on saying "On its way to TestFlight". A run with nothing to send says so in a notice titled "Nothing to do".
- The shared TestFlight workflow sends `distribution/what-to-test.txt` with each build as What to Test. Without it, testers were handed a build and not told what to try.
- A shared TestFlight workflow, `.github/workflows/testflight.yml`: an iPhone or iPad app calls it, and from its first build every change that passes its checks on main reaches its testers by itself. Four apps had each written their own, and a new app started with none, so its merged changes waited for someone to send them. See the manual, "Every green change reaches testers".
- `xcode run --kind altool-upload --platform ios` goes by each phone's newest Ouro Feel result on the commit. Before, a phone check that failed once blocked that commit for good, even after a newer run passed, and a Poopalz build was refused for a test Mac that had lost its connection. The log still names the older failure, because it can be a fault that comes and goes.
- `store release --whole-listing --screenshots <dir>`, and the `app-store` action's `whole-listing` and `screenshots`, send everything the listing file says about the app's page with every build, where it differs from Apple's: each language's description, keywords, promotional text, links, name and subtitle, the App Review details, the categories and the pictures. If Apple can't take it, the version is not sent and the "stuck" issue says why. `store preview-listing`, and the action's `preview`, say what would change and send nothing. Before, a merged change to a caption or a keyword reached nobody unless someone sent it by hand in the short time a version was open. An app that doesn't ask for it sees no change.
- When App Review rejects an app's first version, the `app-store` action's issue says to check the App Privacy answers before closing it, and lists what the newest build declares. `store release` gives the list as `privacyToCheck`. Nothing compares the answers before a version is live, so a fix could go out without anyone knowing they fell short.
- `store release` and the `app-store` action put the newest build that may go public into the app's internal TestFlight groups when no internal tester has it, without a notification. The run says which build it gave them. A problem with that is a warning and never holds up the release. Mac builds never reached a group, so nobody could try one before it went public, and a check for crashes among testers had nothing to read.
- `store release` and the `app-store` action keep back an update that collects data the app's App Privacy answers don't cover, and name what is missing. `store release` takes `--privacy-manifests <dir>` for this. See the manual, "Every green build reaches the App Store".
- The `app-store` action no longer fails when no build carries a `build-tags` tag: it sends nothing and says so, so an app can hold builds by tagging only those fit for the public. A fix that went live from a branch is no longer called stuck because main's tagged builds are older. An open "stuck" issue now always shows the latest reason.
- `store release` and the `app-store` action send the listing's `version.description` and `ageRating` with every build, from the same listing as What's New, so an edit made in App Store Connect is replaced. Before, only What's New went along, so an update could go live under the last version's description and age rating.
- `xcode run --kind altool-upload --platform ios` stops unless Ouro Feel passed on the exact commit in the checkout, on an iPhone Duo folded shut and every other phone it ran on, in the same workflow run or an earlier one. Ari found a chat he couldn't read and a clock that vanished in builds no Feel check had seen (2026-12-24). See the manual, "TestFlight Lane".
- `xcode run --kind altool-upload` and `altool-validate` stop when the `.ipa` allows push in its profile but was signed without it, or lacks anything in the file you pass as `--entitlements`. Five builds of Housesitter went to TestFlight that no notification could ever reach, because an unsigned archive drops its entitlements and the export says nothing.
- `store release` and the `app-store` action leave a version that waits for review alone, so it keeps its place in Apple's queue; the next run after it goes live sends the newest build. Before, each newer build took it back and the wait started again: Anyhoo 1.1 lost its place three times in two days. `store next-version` now gives new builds the number after the waiting one, so move the kit your TestFlight workflow uses too. For a serious fault, `store release --replace-waiting` still replaces a waiting build.
- `store release --review-notes <file>` replaces the notes App Review reads before it sends, for a rejection that asks for answers there. A rejected first version is now handled like any other rejection: the `app-store` action opens its issue and sends it again once that closes. Before, it answered "not approved yet" and said nothing.
- The kit builds itself when it is installed, so `npx github:ourostack/apple-distribution-kit <command>` works without a clone.
- The `app-store` action takes What's New from the commit of the build it sends, not from main. Anyhoo's build 131 went to App Review with notes for a fix that only the next build had. `store release` takes `--build-listings <dir>` for this.
- `review screenshots --root <dir>` fails when a folder of App Store screenshots shows the same picture twice, at any size. `store release` and the `app-store` action read the listing's own pictures and hold a version with a repeat before sending it, because Apple locks them after that. See the manual, "Pre-submission: every screenshot is different".
- What's New no longer stops a release when App Store Connect refuses a character in it, such as 💪. `testflight publish` and `store release` read the refused characters from Apple's answer, send the notes again without them, and say what was taken out.
- `store release`, `store next-version` and the `app-store` GitHub action send every green TestFlight build to App Review once an app has been approved, with automatic release. A rejection becomes an issue in the app's repository. App Store Connect errors now carry Apple's own detail, such as which screenshot is missing. See the manual, "Every green build reaches the App Store".
- `store release` takes `--listing <file>` in place of `--whats-new` and `--whats-new-for`, and the `app-store` action passes its listing. Each language's own `localizations.<language>.whatsNew` now reaches the App Store; before, only `version.whatsNew` was read and notes kept anywhere else went out as "Fixes and improvements." without a word. A run that still sends that line warns and names the languages. `version.phasedRelease: true` releases in phases.
- `review status` warns when no countries are chosen for an app, and its JSON carries `hasAvailability`. Apple approves such an app and calls it live, but its App Store page is a 404.
- CI's npm audit runs through `scripts/audit-allowance.cjs`, which lets an advisory with no fixed version through `audit-allowance.json` for an exact package version until a set date: today picomatch's ReDoS ([GHSA-fc5q-39xc-vjpf](https://github.com/advisories/GHSA-fc5q-39xc-vjpf)), until 2026-12-17. Any other advisory, or an expired or incomplete allowance, still fails.
- The command list and `--help` come from one command table (`src/command-table.ts`), rendered by the vendored Ouro AX kit (`src/ouro-ax/`). `--help --json` is machine-readable and lists every command with its effect.
- `APPLE_DISTRIBUTION_ASC_BASE_URL` points App Store Connect calls at a mock. It is refused unless the host is 127.0.0.1 or ::1.
- The Ouro AX X-ray and the action-claims check run in CI (`.github/workflows/ax.yml`), and the X-ray gates the build: every must claim holds against the made-up mock.

## 0.2.0

**Breaking: exit codes.** The CLI now uses Ouro AX's exit table (0 ok, 1 error, 2 usage, then its own codes from 3). Before, it used sysexits.

| Meaning | 0.1.0 | 0.2.0 |
| --- | --- | --- |
| ok | 0 | 0 |
| error | 1 | 1 |
| usage (missing or wrong argument) | 64 | 2 |
| invalid (manifest or value) | 65 | 3 |
| no input (missing file or failed login) | 66 | 4 |
| unavailable (Apple or a local tool did not answer) | 69 | 5 |

A caller that only tests for a non-zero exit is unaffected. A caller that matches the numbers must change them.

**Breaking: `--json` errors.** An error is now `{ "error": { "code", "exit", "thing", "problem", "fix", "message" } }`, with no `ok` field. Before, it was `{ "ok": false, "error": { "code", "message" } }`. Results that report a state (for example an uncertain developer result) keep their `ok` field.

Ouro AX: the CLI pins the AX kit at Ouro UI v1.3.204 and declares its read-only actions with ouro-actions 0.16.0.
