import { defineCli, defineCommand, type FlagSpec } from "./ouro-ax/ax-command.ts";
import { defineExitCodes } from "./ouro-ax/exit-codes.ts";
import { outcome } from "./ouro-ax/outcome.ts";
import { EXIT_CODE_TABLE } from "./exit-codes.ts";
import { CAPABILITIES } from "./capabilities.ts";

const flag = (type: FlagSpec["type"], description: string, extra: Partial<FlagSpec> = {}): FlagSpec => ({ type, description, ...extra });

const manifest = flag("string", "Path to the manifest. Defaults to distribution/apple-distribution.json.");
const config = flag("string", "Path to the config file with the App Store Connect API key settings.");
const artifact = flag("string", "A built package to check.");
const channel = flag("string", "The channel id in the manifest.", { required: true });
const teamId = flag("string", "The Apple Developer team id.", { required: true });
const sessionFile = flag("string", "A private session file made by `developer session import`.", { required: true });
const environment = flag("string", "The environment, exactly as in the plan. A label such as test, except for a push key, where it is prod, sandbox or all.", { required: true });
const planFile = flag("string", "A private plan file made by a plan command.", { required: true });
const retries = flag("number", "How many times to retry a failed App Store Connect call.", { min: 1, max: 10 });
const keychain = flag("string", "The keychain path.", { required: true });
const mode = (values: readonly string[]) => flag("enum", `${values.join(" or ")}.`, { values: [...values] });

const screenshots = flag("string", "The folder of screenshots for a whole listing. It holds the folders the listing's screenshots name, each with the PNGs of one set in the order of their names. A set with no pictures here keeps Apple's.");

const declared = [
  defineCommand({
    name: "update",
    summary: "Bring this copy of the kit to the newest version, when a command or flag you were told about is missing. If the new version doesn't build, the one you have is kept.",
    effect: "private",
    output: "{ ok, result: { updated, commit, summary } }",
  }),
  defineCommand({
    name: "manifest validate",
    summary: "Validate the distribution manifest and say whether it is valid.",
    effect: "private",
    readOnly: true,
    flags: { manifest },
    output: "{ ok, manifestPath }",
  }),
  defineCommand({
    name: "plan",
    summary: "Build a machine-readable distribution plan.",
    effect: "private",
    flags: { manifest, mode: mode(["dry-run", "apply"]) },
  }),
  defineCommand({
    name: "store review-plan",
    summary: "Build App Store review-prep actions and blockers. Reads the manifest only.",
    effect: "private",
    readOnly: true,
    flags: { channel, manifest, artifact },
  }),
  defineCommand({
    name: "store release",
    summary: "Send the newest TestFlight build to App Review with automatic release. A version already with App Review is left alone, and the next run after it goes live sends the newest build. Safe to run at any time: it does only what is left.",
    effect: "others",
    flags: {
      "bundle-id": flag("string", "The app's bundle id.", { required: true }),
      platform: flag("enum", "IOS or MAC_OS. Defaults to IOS.", { values: ["IOS", "MAC_OS"] }),
      listing: flag("string", "The listing file. It gives What's New (each language's own localizations.<language>.whatsNew, else version.whatsNew) for the version its version.versionString names, version.phasedRelease, version.description and ageRating. Without notes, What's New is a plain line."),
      "whole-listing": flag("boolean", "Send everything else the listing says too, and only what differs: each language's words, name and links, the App Review details, the categories and the screenshots. If Apple can't take it, nothing is sent and the error says why."),
      screenshots,
      "build-listings": flag("string", "A folder with the listing file as it was in each build's own commit, named <build number>.json. The build being sent uses its own in place of --listing, so its What's New never names a fix it doesn't have."),
      "privacy-manifests": flag("string", "A folder with the privacy manifests in each build's own commit, named <build number>.xcprivacy. An update that collects data the app's App Privacy answers don't cover is kept back, and the error names it. The answers are read from the app's public App Store page."),
      first: flag("boolean", "Also submit an app Apple has never approved."),
      builds: flag("string", "Only these build numbers may go public, with commas between. Defaults to every processed build."),
      "rejection-handled": flag("boolean", "The last rejection was answered, so send again. Name the builds that have the fix with --builds."),
      "replace-waiting": flag("boolean", "Take back a version that waits for review and send the newest build in its place. Only for a serious fault: the wait for review starts again."),
      "review-notes": flag("string", "A text file that replaces the notes App Review reads, such as the answers it asked for. Without it the notes stay as they are."),
      config,
    },
    output: "{ ok, result: { state, summary, version, build, plainWhatsNew, takenOut, listingChanges, picturesLeftAlone, notGivenToTesters, privacyToCheck, longReview: { version, submitted, submission, waited, normal, waiting }, reviewNotChecked } }",
  }),
  defineCommand({
    name: "store preview-listing",
    summary: "Say what store release --whole-listing would change on the app's App Store page. It compares the listing with the version a new one starts from, and changes nothing.",
    effect: "private",
    readOnly: true,
    flags: {
      "bundle-id": flag("string", "The app's bundle id.", { required: true }),
      platform: flag("enum", "IOS or MAC_OS. Defaults to IOS.", { values: ["IOS", "MAC_OS"] }),
      listing: flag("string", "The listing file.", { required: true }),
      screenshots,
      config,
    },
    output: "{ ok, result: { summary, version, changes, leftAlone } }",
  }),
  defineCommand({
    name: "store next-version",
    summary: "Print the version number the next build should carry: the project's own, or the next one up once Apple has closed it.",
    effect: "private",
    readOnly: true,
    flags: {
      "bundle-id": flag("string", "The app's bundle id.", { required: true }),
      project: flag("string", "The project's own version number, such as 1.2.", { required: true }),
      config,
    },
    output: "{ ok, result: { version } }",
  }),
  defineCommand({
    name: "testflight plan",
    summary: "Build TestFlight publish actions and blockers. Reads the manifest only.",
    effect: "private",
    readOnly: true,
    flags: { channel, manifest, artifact },
  }),
  defineCommand({
    name: "testflight publish",
    summary: "Build or apply TestFlight App Store Connect requests. Apply changes beta groups and builds other testers see.",
    effect: "others",
    flags: {
      channel,
      "app-id": flag("string", "The App Store Connect app id.", { required: true }),
      "build-id": flag("string", "The processed build id.", { required: true }),
      mode: mode(["dry-run", "apply"]),
      manifest,
      config,
      artifact,
      "group-id": flag("string", "name=id of a beta group.", { repeat: true }),
      "build-beta-detail-id": flag("string", "The build's beta detail id."),
      "beta-app-review-detail-id": flag("string", "The beta app review detail id."),
    },
  }),
  defineCommand({
    name: "testflight add-tester",
    summary: "Add a person to one of an app's TestFlight groups and send Apple's invitation, again if they haven't accepted. Says ready only once they have the app.",
    effect: "others",
    flags: {
      "bundle-id": flag("string", "The app's bundle id.", { required: true }),
      email: flag("string", "The person's email address.", { required: true }),
      group: flag("string", "The name of the TestFlight group. A wrong name is refused with the names the app has.", { required: true }),
      "dry-run": flag("boolean", "Read the app and the group from Apple and say what would change. Changes nothing."),
      config,
    },
    output: "{ ok, result: { state, summary, confirmed } }",
  }),
  defineCommand({
    name: "xcode run",
    summary: "Build or run Apple toolchain commands. Apply can upload or notarize, which other people see.",
    effect: "others",
    flags: {
      kind: flag("enum", "The toolchain command.", {
        required: true,
        values: ["codesign", "productbuild", "notary-submit", "stapler", "stapler-validate", "spctl", "altool-validate", "altool-upload"],
      }),
      mode: mode(["dry-run", "apply"]),
      path: flag("string", "The file to act on."),
      identity: flag("string", "The signing identity."),
      entitlements: flag("string", "An entitlements plist: what codesign signs with, or what altool checks an .ipa was signed with."),
      component: flag("string", "The component to package."),
      "install-location": flag("string", "Where the installer package installs."),
      output: flag("string", "Where the output is written."),
      "package-path": flag("string", "The package to upload or validate."),
      platform: flag("string", "macos, ios, appletvos or visionos, for altool."),
      "apple-id": flag("string", "The Apple ID for notarization."),
      "team-id": flag("string", "The team id for notarization."),
      "password-keychain-item": flag("string", "The keychain item holding the notarization password."),
      "provider-public-id": flag("string", "The provider public id for altool."),
      "api-key": flag("string", "The App Store Connect API key id."),
      "api-issuer": flag("string", "The App Store Connect API issuer id."),
      "p8-file-path": flag("string", "The App Store Connect API private key file."),
      username: flag("string", "The Apple ID for altool."),
      password: flag("string", "The app-specific password for altool."),
      "no-wait": flag("boolean", "Return once the package is delivered, without waiting for processing."),
      "feel-later": flag("boolean", "Upload an iPhone build while Ouro Feel still runs. Only for a caller that gives the build to nobody until it has passed."),
    },
  }),
  defineCommand({
    name: "asc smoke",
    summary: "Verify App Store Connect API credentials without printing secrets.",
    effect: "private",
    readOnly: true,
    flags: { config },
  }),
  defineCommand({
    name: "asc get",
    summary: "GET an App Store Connect API path with authenticated, redacted output.",
    effect: "private",
    readOnly: true,
    flags: {
      path: flag("string", "The API path, such as /v1/apps.", { required: true }),
      query: flag("string", "name=value query parameters.", { repeat: true }),
      config,
    },
  }),
  defineCommand({
    name: "review status",
    summary: "Read the App Review state of every App Store version and review submission for one bundle id.",
    effect: "private",
    readOnly: true,
    flags: { "bundle-id": flag("string", "The app's bundle id.", { required: true }), platform: flag("string", "IOS or MAC_OS."), config },
  }),
  defineCommand({
    name: "review login-services",
    summary: "Run the Guideline 4.8 pre-submission check on a project folder. Exits 1 on any finding.",
    effect: "private",
    readOnly: true,
    flags: { root: flag("string", "The project folder. Defaults to the current folder.") },
  }),
  defineCommand({
    name: "review screenshots",
    summary: "Check that no folder of App Store screenshots shows the same picture twice, at any size. Exits 1 on any repeat.",
    effect: "private",
    readOnly: true,
    flags: { root: flag("string", "The screenshots, a folder for each set. Defaults to the current folder.") },
    output: "{ ok, result: [{ set, screenshots, repeats }] }",
  }),
  defineCommand({
    name: "signing enable-capability",
    summary: "Turn on a capability for an app, such as push notifications. One that is already on is left alone.",
    effect: "others",
    flags: {
      "bundle-id": flag("string", "The app's bundle id.", { required: true }),
      capability: flag("enum", "The capability, by Apple's name. Sign in with Apple is APPLE_ID_AUTH.", { required: true, values: [...CAPABILITIES] }),
      "dry-run": flag("boolean", "Read the app from Apple and say what would change. Changes nothing."),
      config,
    },
    output: "{ ok, result: { state, summary, confirmed } }",
  }),
  defineCommand({
    name: "signing create-certificate",
    summary: "Create the long-lived CI signing certificate once.",
    effect: "others",
    flags: {
      "out-dir": flag("string", "Where the key and certificate are written.", { required: true }),
      "certificate-type": flag("string", "The certificate type, such as DISTRIBUTION."),
      "common-name": flag("string", "The certificate's common name."),
      "name-prefix": flag("string", "A prefix for the certificate's name."),
      openssl: flag("string", "The openssl binary to use."),
      config,
    },
  }),
  defineCommand({
    name: "signing import",
    summary: "Import the CI certificate into a keychain from named environment variables.",
    effect: "private",
    flags: {
      keychain,
      state: flag("string", "The signing state file.", { required: true }),
      "p12-base64-env": flag("string", "The env var holding the base64 .p12."),
      "password-env": flag("string", "The env var holding the .p12 password."),
    },
  }),
  defineCommand({
    name: "signing profiles",
    summary: "Fetch provisioning profiles and write the signing settings for a build.",
    effect: "others",
    flags: {
      state: flag("string", "The signing state file.", { required: true }),
      "team-id": flag("string", "The team id.", { required: true }),
      "bundle-id": flag("string", "A bundle id to fetch a profile for.", { required: true, repeat: true }),
      xcconfig: flag("string", "Where the xcconfig is written.", { required: true }),
      "export-options": flag("string", "Where the export options plist is written.", { required: true }),
      "export-options-base": flag("string", "An export options plist to start from."),
      "profile-type": flag("string", "The profile type."),
      "install-dir": flag("string", "Where the profiles are installed."),
      "identity-sha1": flag("string", "The signing identity's SHA-1."),
      "name-prefix": flag("string", "A prefix for the profile names."),
    },
  }),
  defineCommand({
    name: "signing delete-keychain",
    summary: "Delete the CI keychain.",
    effect: "private",
    flags: { keychain },
  }),
  defineCommand({
    name: "signing snapshot-certificates",
    summary: "Write the ids of the account's signing certificates to a file, as a baseline.",
    effect: "private",
    readOnly: true,
    flags: { out: flag("string", "Where the snapshot is written.", { required: true }), retries, config },
  }),
  defineCommand({
    name: "signing revoke-api-certificates",
    summary: "Revoke the API certificates created since a baseline. Revocation affects other people's builds.",
    effect: "others",
    flags: {
      baseline: flag("string", "The snapshot taken before the run.", { required: true }),
      "dry-run": flag("boolean", "List what would be revoked, and revoke nothing."),
      "best-effort": flag("boolean", "Warn instead of failing when revocation fails."),
      retries,
      config,
    },
  }),
  defineCommand({
    name: "developer session import",
    summary: "Import a developer portal session from a private input into a private session file.",
    effect: "private",
    flags: { "team-id": teamId, "session-file": sessionFile, input: flag("string", "A private file with a signed-in browser's cookies for Apple's Developer pages, as Playwright's context.cookies(url) lists them, or - for stdin.") },
  }),
  defineCommand({
    name: "developer status",
    summary: "Check whether the imported developer portal session still works.",
    effect: "private",
    readOnly: true,
    flags: { "team-id": teamId, "session-file": sessionFile },
  }),
  defineCommand({
    name: "developer keys list",
    summary: "List the developer portal keys for a team.",
    effect: "private",
    readOnly: true,
    flags: { "team-id": teamId, "session-file": sessionFile },
  }),
  defineCommand({
    name: "developer keys get",
    summary: "Read one developer portal key.",
    effect: "private",
    readOnly: true,
    flags: { "team-id": teamId, "session-file": sessionFile, "key-id": flag("string", "The key id.", { required: true }) },
  }),
  defineCommand({
    name: "developer keys plan",
    summary: "Plan making, revoking or downloading a push (APNs) or Sign in with Apple key, and write the plan to a private file.",
    effect: "private",
    flags: {
      "team-id": teamId,
      "session-file": sessionFile,
      action: flag("enum", "create, revoke or download.", { required: true, values: ["create", "revoke", "download"] }),
      service: flag("enum", "What the key is for: sign-in (Sign in with Apple, the default) or apns (push notifications).", { values: ["sign-in", "apns"] }),
      scope: flag("enum", "Which apps a push key can notify: app (one app, the default) or team (every app the team has).", { values: ["app", "team"] }),
      environment: flag("string", "For a push key, prod, sandbox or all, and all needs --scope team. Otherwise a label, such as test.", { required: true }),
      "primary-app-id": flag("string", "Apple's internal id for the app: the id `asc get --path /v1/bundleIds` gives. Leave it out with --scope team."),
      "primary-app-identifier": flag("string", "The app's bundle identifier. Leave it out with --scope team."),
      "key-name": flag("string", "The key's name."),
      "key-id": flag("string", "The key id, for revoke or download."),
      output: flag("string", "The new private file a download writes the key to."),
      "plan-file": flag("string", "A private plan file, as the other lifecycle commands take."),
    },
  }),
  defineCommand({
    name: "developer keys apply",
    summary: "Apply a developer portal key plan. Creates or revokes keys other people's builds use.",
    effect: "others",
    flags: { "team-id": teamId, environment, "session-file": sessionFile, "plan-file": planFile },
  }),
  defineCommand({
    name: "developer keys reconcile",
    summary: "Find out whether a key plan took effect after a lost answer. Reads the portal and changes nothing there.",
    effect: "others",
    flags: { "team-id": teamId, environment, "session-file": sessionFile, "plan-file": planFile },
  }),
  defineCommand({
    name: "developer services get",
    summary: "Read one developer portal Services ID.",
    effect: "private",
    readOnly: true,
    flags: {
      "team-id": teamId,
      "session-file": sessionFile,
      "service-id": flag("string", "The Services ID.", { required: true }),
      identifier: flag("string", "The expected client id.", { required: true }),
    },
  }),
  defineCommand({
    name: "developer services plan",
    summary: "Plan the developer portal Services IDs against a desired config, and write the plan to a private file.",
    effect: "private",
    flags: { "team-id": teamId, environment, "session-file": sessionFile, "plan-file": planFile, config: flag("string", "The private desired-state JSON.", { required: true }) },
  }),
  defineCommand({
    name: "developer services apply",
    summary: "Apply a developer portal Services ID plan. Changes sign-in configuration other people use.",
    effect: "others",
    flags: { "team-id": teamId, environment, "session-file": sessionFile, "plan-file": planFile },
  }),
  defineCommand({
    name: "developer services reconcile",
    summary: "Find out whether a Services ID plan took effect after a lost answer. Reads the portal and changes nothing there.",
    effect: "others",
    flags: { "team-id": teamId, environment, "session-file": sessionFile, "plan-file": planFile },
  }),
];

/** What each command other people see would do, and who would see it: its `--dry-run` preview. */
const PREVIEWS: Readonly<Record<string, readonly [who: string, summary: string]>> = {
  "store release": ["the app's internal TestFlight testers, App Review, and everyone on the App Store once it is approved", "Would send the newest TestFlight build to App Review, to go live on approval."],
  "testflight publish": ["the testers in the beta groups named in the manifest", "Would send the TestFlight requests to App Store Connect."],
  "testflight add-tester": ["the person added", "Would add a person to a TestFlight group."],
  "signing enable-capability": ["everyone who builds the app", "Would turn on a capability for an app."],
  "xcode run": ["anyone with access to the app's upload or notarization", "Would run the Apple toolchain command, which can upload or notarize the build."],
  "signing create-certificate": ["everyone who signs builds with this account", "Would create a signing certificate on the Apple account."],
  "signing profiles": ["everyone who installs the app's profiles", "Would fetch and write the provisioning profiles and signing settings."],
  "developer keys apply": ["everyone whose builds use these portal keys", "Would create or revoke the developer portal keys in the plan."],
  "developer keys reconcile": ["everyone whose builds use these portal keys", "Would read the portal and record whether the key plan took effect."],
  "developer services apply": ["everyone who signs in with these Services IDs", "Would change the developer portal Services IDs in the plan."],
  "developer services reconcile": ["everyone who signs in with these Services IDs", "Would read the portal and record whether the Services ID plan took effect."],
};

export const commands = declared.map((command) => {
  const preview = PREVIEWS[command.name];
  if (!preview) return command;
  const [who, summary] = preview;
  return {
    ...command,
    plan: () => outcome({ action: command.name, effect: "others", audience: { only: false, who }, state: "planned", summary: `${summary} ${who.charAt(0).toUpperCase()}${who.slice(1)} would see it. Nothing is sent in a preview.` }),
  };
});

export const cli = defineCli({
  name: "apple-distribution-kit",
  about: [
    "Apple distribution automation for native apps: manifest checks, App Store Connect, TestFlight, signing and Apple Developer setup.",
    "Every command is listed here, with whether it only reads or changes something other people see.",
  ],
  exits: defineExitCodes(EXIT_CODE_TABLE),
  groups: {
    asc: "Check App Store Connect credentials, and read an API path (asc smoke, asc get)",
    developer: "Apple Developer portal: session, keys and Services IDs (status, keys, services)",
    review: "App Review: state of each version (status), the Guideline 4.8 login check (login-services), and repeated pictures (screenshots)",
    signing: "Long-lived CI signing: certificate, keychain, profiles, and certificate revocation. Also turns on an app's capabilities (enable-capability)",
    store: "The App Store: send the newest build to review (release), pick its version number (next-version), see what it would change on the app's page (preview-listing), check readiness (review-plan)",
    testflight: "TestFlight: plan and publish builds to beta groups, and add a tester (add-tester)",
    xcode: "Apple toolchain commands, behind an explicit mode gate",
  },
  commands,
});
