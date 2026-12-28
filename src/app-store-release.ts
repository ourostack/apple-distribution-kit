import { AppStoreConnectError, createAppStoreConnectClient, loadAscAuth, type AppStoreConnectClient } from "./asc.js";
import { DEFAULT_WHATS_NEW, sendWhatsNew, takenOutLine } from "./whats-new.js";
import { declaredInWords, missingPrivacyAnswers } from "./privacy.js";
import { planListing, wholeListing, withoutReviewDetails, type ListingPlan, type WholeListing } from "./listing.js";
import { repeatedOnAppStore } from "./screenshots.js";
import { LIVE_STATES, REJECTED_STATES, RELEASING_STATES, type ReviewPlatform } from "./review.js";

/**
 * Keeps the App Store on the newest TestFlight build. Once an app has had one version approved, `releaseToAppStore`
 * sends the newest build to App Review with automatic release. It is safe to run at any time: it reads where things
 * stand and does only what is left. App Review stops it in two places: a version with App Review is left alone, because
 * taking back one that waits sends it to the end of Apple's queue, and a rejected one waits until it is told that the
 * rejection was answered.
 */
const WAITING = "WAITING_FOR_REVIEW";
const WITH_APP_REVIEW = [WAITING, "IN_REVIEW", "WAITING_FOR_EXPORT_COMPLIANCE", ...RELEASING_STATES];
// READY_FOR_REVIEW is added to a submission that nobody sent yet, so a run that stopped half way finishes from here.
const EDITABLE = ["PREPARE_FOR_SUBMISSION", "READY_FOR_REVIEW", "DEVELOPER_REJECTED", ...REJECTED_STATES];
const APPROVED_ONCE = [...LIVE_STATES, "REPLACED_WITH_NEW_VERSION", "REMOVED_FROM_SALE", "DEVELOPER_REMOVED_FROM_SALE"];

export type AppStoreReleaseState =
  | "submitted" | "under-review" | "up-to-date"
  /** The newest build carries a version number that is already live, so Apple can't take it: build again. */
  | "needs-build"
  /** TestFlight has builds, and none that may go public is newer than the App Store's. */
  | "held"
  | "rejected"
  /** Nothing has been approved or rejected yet: the first submission is the app team's to make, with `first`. */
  | "not-approved-yet";

export interface AppStoreRelease {
  state: AppStoreReleaseState;
  summary: string;
  version?: string;
  build?: string;
  /** The languages whose What's New is the plain line, because nobody gave notes for this version. */
  plainWhatsNew?: string[];
  /** The characters App Store Connect refused in What's New, which was sent without them. */
  takenOut?: string[];
  /** What was changed on the version's App Store page, as "en-US: description" or "APP_IPHONE_67: 8 screenshots in place of 6". */
  listingChanges?: string[];
  /** The screenshot sets that kept Apple's pictures, because the listing names them and there was no picture to send. */
  picturesLeftAlone?: string[];
  /** Why internal testers could not be given the build. The release went on without them. */
  notGivenToTesters?: string;
  /** Only when an app's first version was rejected, since nothing compares its privacy answers: the data types the newest build declares. */
  privacyToCheck?: string[];
  /** Only when a version has been with App Review much longer than normal, going by the app's last reviews and Apple's own figure. */
  longReview?: LongReview;
  /** Why the length of the review could not be checked. Nothing else depends on it. */
  reviewNotChecked?: string;
}

export interface LongReview {
  version: string;
  /** When it was sent to App Review, as Apple gives it. It tells one review of a version from the next. */
  submitted: string;
  /** The review submission's ID, which reading Apple's messages needs. */
  submission: string;
  /** How long it has been there, such as "3 days". */
  waited: string;
  /** What that was compared with, as a sentence. */
  normal: string;
  /** The newest build that goes out after it, such as "1.3.5 (184)". */
  waiting?: string;
}

/** What a listing file says about a release: its notes, the version they are for, whether it rolls out in phases, and how it describes and rates the app. */
export type ListingWords = Pick<ReleaseInput, "whatsNew" | "whatsNewFor" | "whatsNewByLanguage" | "phasedRelease" | "description" | "ageRating" | "whole">;

/**
 * Reads a listing file's `version.versionString`, `version.whatsNew`, `version.phasedRelease`, `version.description`,
 * `ageRating` and each language's own `localizations.<language>.whatsNew`. Words may be one string or a list of lines.
 * With `whole`, it reads everything else on the app's page too.
 */
export function listingWords(listing: unknown, whole = false): ListingWords {
  const root = isRecord(listing) ? listing : {};
  const version = isRecord(root.version) ? root.version : {};
  const text = (value: unknown) => (Array.isArray(value) ? value.join("\n") : typeof value === "string" ? value : "");
  const whatsNewByLanguage = Object.fromEntries(Object.entries(isRecord(root.localizations) ? root.localizations : {})
    .map(([language, fields]) => [language, text(isRecord(fields) ? fields.whatsNew : undefined)] as const).filter(([, words]) => words !== ""));
  return {
    whatsNewByLanguage,
    phasedRelease: version.phasedRelease === true,
    ...(text(version.whatsNew) !== "" ? { whatsNew: text(version.whatsNew) } : {}),
    ...(text(version.description) !== "" ? { description: text(version.description) } : {}),
    ...(isRecord(root.ageRating) ? { ageRating: root.ageRating } : {}),
    ...(typeof version.versionString === "string" ? { whatsNewFor: version.versionString } : {}),
    ...(whole ? { whole: wholeListing(root) } : {})
  };
}

interface Version { id: string; version: string; state: string; releaseType: string }
interface Build { id: string; number: string; version: string; uploaded: number }

export function compareVersions(a: string, b: string): number {
  const [left, right] = [a, b].map((value) => value.split(".").map(Number)) as [number[], number[]];
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/**
 * The version number the next build should carry. Apple closes a number once it is approved, so a project that never
 * changes its own would stop at one release: past that, this counts up the last part (1.1, 1.1.1, 1.1.2). A version with
 * App Review counts as closed, because the next build goes out after it.
 */
export function nextVersion(project: string, versions: readonly { version: string; state: string }[]): string {
  const highest = (open: boolean) => versions
    .filter(({ state }) => EDITABLE.includes(state) === open)
    .map(({ version }) => version).sort(compareVersions).at(-1);
  const closed = highest(false);
  const candidate = [project, highest(true) ?? project].sort(compareVersions).at(-1)!;
  if (closed === undefined || compareVersions(candidate, closed) > 0) return candidate;
  const parts = closed.split(".").map(Number);
  return parts.length < 3 ? [...parts, ...Array(2 - parts.length).fill(0), 1].join(".") : [...parts.slice(0, -1), parts.at(-1)! + 1].join(".");
}

export interface ReleaseInput {
  bundleId: string;
  platform: ReviewPlatform;
  /** What's New for the languages that have none yet. */
  whatsNew?: string;
  /** Each language's own What's New, by its App Store name such as en-US. It replaces what the version has. */
  whatsNewByLanguage?: Readonly<Record<string, string>>;
  /** The version the notes were written for: any other gets the plain line. Every version, when left out. */
  whatsNewFor?: string;
  /**
   * The description in the app's main language, and Apple's age rating answers by their API names. Notes belong to one
   * version, but these are true of the app itself, so they go with every build, whatever version the listing names.
   */
  description?: string;
  ageRating?: Readonly<Record<string, unknown>>;
  /** The rest of the listing: every language's words, the App Review details, the categories and the pictures. */
  whole?: WholeListing;
  /** The folder of screenshots that `whole` names the folders of. Without it, Apple's pictures stay. */
  screenshots?: string;
  /** Release in phases over 7 days, as Apple offers for an update. */
  phasedRelease?: boolean;
  /**
   * The listing as it was in a build's own commit, used in place of the listing's words above. Without it, a build waiting
   * its turn goes out with notes written since, for fixes it doesn't have. Undefined when that commit has no listing.
   */
  listingOf?: (build: string) => ListingWords | undefined;
  /** The privacy manifests in a build's own commit. An update that declares data Apple's answers don't cover is kept back. */
  privacyManifestsOf?: (build: string) => string | undefined;
  /** The build numbers that may go public. Every processed build, when left out. */
  builds?: readonly string[];
  /** Submit an app that has never been approved. */
  first?: boolean;
  /** The last rejection was answered: send the newest of `builds`, which should then be only those with the fix. */
  rejectionHandled?: boolean;
  /** Take a waiting version back to send a newer build, for a serious fault: its wait for review starts again. */
  replaceWaiting?: boolean;
  /** Replaces the notes App Review reads. Left out, they stay: Apple copies them to each new version. */
  reviewNotes?: string;
  sleep?: (ms: number) => Promise<void>;
  /** The time, in milliseconds since 1970. */
  now?: number;
  /** Reads a screenshot from Apple's picture service, and the app's page on the App Store. */
  fetchPublic?: typeof fetch;
}

export async function releaseToAppStore(client: AppStoreConnectClient, input: ReleaseInput): Promise<AppStoreRelease> {
  // First, so people can try a build while an earlier version is with Apple. A problem here never holds up the public.
  const { said, ...problem } = await giveToTesters(client, input).then(
    (given) => ({ said: given ? ` Internal testers now have ${given}.` : "" }),
    ({ message }: Error) => ({ said: ` Internal testers could not be given the newest build: ${message}`, notGivenToTesters: message })
  );
  const release = await send(client, input);
  return { ...release, ...problem, summary: release.summary + said };
}

async function send(client: AppStoreConnectClient, input: ReleaseInput): Promise<AppStoreRelease> {
  const sleep = input.sleep ?? wait;
  const { platform } = input;
  const app = await findApp(client, input.bundleId);
  const appId = app.id;
  const versions = await readVersions(client, appId, platform);
  const withApple = versions.find(({ state }) => WITH_APP_REVIEW.includes(state));
  if (!input.first && !versions.some(({ state }) => [...APPROVED_ONCE, ...REJECTED_STATES].includes(state))) {
    const release: AppStoreRelease = { state: "not-approved-yet", summary: "App Review has not approved a version of this app yet, so nothing was sent. Make the first submission with --first." };
    return withApple ? sayIfLong(client, appId, input, withApple, versions, release) : release;
  }

  const approved = versions.find(({ state }) => state === "PENDING_DEVELOPER_RELEASE");
  if (approved) {
    await client.request({ method: "POST", path: "/v1/appStoreVersionReleaseRequests", body: { data: { type: "appStoreVersionReleaseRequests", relationships: { appStoreVersion: ref("appStoreVersions", approved.id) } } } });
    return { state: "under-review", version: approved.version, summary: `Apple approved ${approved.version}, and it was waiting for someone to release it, so it was released.` };
  }
  const replacing = input.replaceWaiting && withApple?.state === WAITING;
  if (withApple && !replacing) {
    if (withApple.state === WAITING && withApple.releaseType === "MANUAL") await patch(client, "appStoreVersions", withApple.id, { releaseType: "AFTER_APPROVAL" });
    return sayIfLong(client, appId, input, withApple, versions, leftAlone(withApple));
  }

  const open = withApple ?? versions.find(({ state }) => EDITABLE.includes(state));
  const rejected = open && REJECTED_STATES.includes(open.state) ? open : undefined;
  const processed = await readBuilds(client, appId, platform);
  const build = mayGoPublic(processed, input);
  const live = versions.filter(({ state }) => APPROVED_ONCE.includes(state)).sort((a, b) => compareVersions(a.version, b.version)).at(-1);
  const manifests = build && input.privacyManifestsOf?.(build.number);
  if (rejected && !input.rejectionHandled) {
    return {
      state: "rejected", version: rejected.version, ...(live ? {} : { privacyToCheck: declaredInWords(manifests ?? "") }),
      summary: `App Review rejected ${rejected.version} (${rejected.state}). Read the reason and fix it, then pass --rejection-handled, with --builds for the builds that have the fix.${live ? "" : " Before that, check that the published App Privacy answers cover what the build collects: nothing compares them until a version is live."}`
    };
  }
  if (!build) {
    if (rejected) return { state: "rejected", version: rejected.version, summary: `The rejection of ${rejected.version} is answered, and no processed TestFlight build has the fix yet. The first one that does is sent.` };
    return processed.length > 0
      ? { state: "held", summary: `Nothing was sent: TestFlight's newest build is ${processed[0]!.version} (${processed[0]!.number}), and no processed build is marked to go public.` }
      : { state: "up-to-date", summary: "There is no processed TestFlight build to send." };
  }
  const liveBuild = live && (await attachedBuild(client, live.id));
  // A fix sent from a branch can be live and newer than every build that may go public, whose version may still be higher.
  const newer = processed.slice(0, processed.indexOf(build)).find(({ id }) => id === liveBuild);
  if (newer) return { state: "held", version: newer.version, build: newer.number, summary: `${newer.version} (${newer.number}) is on the App Store, and no newer build is marked to go public.` };
  if (live && compareVersions(build.version, live.version) <= 0) {
    return liveBuild === build.id
      ? { state: "up-to-date", version: live.version, build: build.number, summary: `The newest build, ${live.version} (${build.number}), is already on the App Store.` }
      : { state: "needs-build", version: build.version, build: build.number, summary: `Build ${build.number} is ${build.version}, and ${live.version} is already approved, so Apple won't take it. Build again with the number from store next-version.` };
  }

  if (live && manifests) {
    const missing = await missingPrivacyAnswers(appId, manifests, input.fetchPublic);
    if (missing.length > 0) throw new Error(`${build.version} (${build.number}) was kept back, because it collects data that the app's App Privacy answers don't cover: ${missing.join(", ")}. Add them in App Store Connect, under App Privacy, and publish; the build goes out after that. Apple takes new answers at any time, without a new build.`);
  }

  if (withApple) {
    if ((await attachedBuild(client, withApple.id)) === build.id) return sayIfLong(client, appId, input, withApple, versions, leftAlone(withApple));
    await withdraw(client, appId, platform, withApple.id, sleep);
  }

  const listing: ListingWords = input.listingOf?.(build.number) ?? input;
  const versionId = open?.id ?? idOf(await client.request({
    method: "POST", path: "/v1/appStoreVersions",
    body: { data: { type: "appStoreVersions", attributes: { platform, versionString: build.version, releaseType: "AFTER_APPROVAL" }, relationships: { app: ref("apps", appId) } } }
  }));
  await patch(client, "appStoreVersions", versionId, { versionString: build.version, releaseType: "AFTER_APPROVAL" }, { build: ref("builds", build.id) });
  if (input.reviewNotes !== undefined) {
    const { data } = (await client.get(`/v1/appStoreVersions/${versionId}/appStoreReviewDetail`)) as { data: { id: string } | null };
    if (!data) throw new Error(`${build.version} has no App Review contact, which its notes are kept with. Add the contact in App Store Connect; then this works again.`);
    await patch(client, "appStoreReviewDetails", data.id, { notes: input.reviewNotes });
  }
  if (listing.phasedRelease && !(await hasPhasedRelease(client, versionId))) {
    await client.request({ method: "POST", path: "/v1/appStoreVersionPhasedReleases", body: { data: { type: "appStoreVersionPhasedReleases", attributes: { phasedReleaseState: "INACTIVE" }, relationships: { appStoreVersion: ref("appStoreVersions", versionId) } } } });
  }
  const page = await applyListing(client, app, versionId, listing, input).catch((error: Error) => {
    throw new Error(`${build.version} (${build.number}) was not sent, so that it doesn't go out with an old or half-changed listing: ${withoutReviewDetails(error.message, listing.whole)}`);
  });
  // Apple refuses What's New on an app's first version, and requires it in every language after that. A language's
  // own notes for this version win, so a newer build's notes replace an older build's. Without them, what someone
  // wrote on the version stays, so a translation is never replaced by the notes shared between languages.
  const plain: string[] = [];
  const refused: string[] = [];
  const words = list(await client.get(`/v1/appStoreVersions/${versionId}/appStoreVersionLocalizations`, { limit: "50" }))
    .map((raw) => ({ id: String(raw.id), language: String(attributes(raw).locale ?? raw.id), written: attributes(raw).whatsNew }));
  if (live) {
    const forThis = listing.whatsNewFor === undefined || listing.whatsNewFor === build.version;
    for (const { id, language, written } of words) {
      const own = forThis ? listing.whatsNewByLanguage?.[language] : undefined;
      const wanted = own ?? (written && written !== DEFAULT_WHATS_NEW ? String(written) : (forThis ? listing.whatsNew : undefined) ?? DEFAULT_WHATS_NEW);
      if (wanted === DEFAULT_WHATS_NEW) plain.push(language);
      if (wanted !== written) refused.push(...(await patch(client, "appStoreVersionLocalizations", id, { whatsNew: wanted })));
    }
  }
  // Apple locks a version's pictures once it is sent, so this is the last moment to change them.
  const repeats = (await Promise.all(words.map((localization) => repeatedOnAppStore(client, localization, input.fetchPublic)))).flat();
  if (repeats.length > 0) {
    throw new Error(`${build.version} (${build.number}) is ready but was not sent, because its listing shows the same picture twice: ${repeats.join("; ")}. Replace or remove one of each pair; then this works again.`);
  }
  await submit(client, appId, platform, versionId).catch((error: Error) => {
    throw Object.assign(error, { message: withoutReviewDetails(error.message, listing.whole) });
  });
  return {
    state: "submitted", version: build.version, build: build.number,
    ...(plain.length > 0 ? { plainWhatsNew: plain } : {}), ...(refused.length > 0 ? { takenOut: refused } : {}),
    ...(page.changes.length > 0 ? { listingChanges: page.changes } : {}), ...(page.leftAlone.length > 0 ? { picturesLeftAlone: page.leftAlone } : {}),
    summary: [
      `${build.version} (${build.number}) is waiting for review and goes live when Apple approves it.`,
      ...(plain.length > 0 ? [`What's New reads "${DEFAULT_WHATS_NEW}" in ${plain.join(", ")}, because the listing has no notes for ${build.version}.`] : []),
      ...(refused.length > 0 ? [takenOutLine(refused)] : []),
      ...pageLines(page)
    ].join(" ")
  };
}

export async function releaseToAppStoreFromConfig(input: { configPath: string; baseUrl?: string | undefined } & ReleaseInput): Promise<AppStoreRelease> {
  const { configPath, baseUrl, ...rest } = input;
  return releaseToAppStore(createAppStoreConnectClient({ auth: await loadAscAuth(configPath), baseUrl, retry: { attempts: 4 } }), rest);
}

export async function readNextVersionFromConfig(input: { configPath: string; baseUrl?: string | undefined; bundleId: string; project: string }): Promise<string> {
  const client = createAppStoreConnectClient({ auth: await loadAscAuth(input.configPath), baseUrl: input.baseUrl, retry: { attempts: 4 } });
  return nextVersion(input.project, await readVersions(client, (await findApp(client, input.bundleId)).id));
}

function leftAlone({ version, state }: Version): AppStoreRelease {
  return { state: "under-review", version, summary: `${version} is ${state}, so it was left alone. The next run after it goes live sends the newest build.` };
}

const HOUR = 3_600_000;
const inWords = (ms: number) => (ms < 72 * HOUR ? `${Math.floor(ms / HOUR)} hours` : `${Math.floor(ms / (24 * HOUR))} days`);

/** Adds how long the version has been with App Review, when that is much longer than normal. A problem here never holds up a release. */
async function sayIfLong(client: AppStoreConnectClient, appId: string, input: ReleaseInput, version: Version, versions: readonly Version[], release: AppStoreRelease): Promise<AppStoreRelease> {
  // Apple has finished with these.
  if (RELEASING_STATES.includes(version.state)) return release;
  try {
    const longReview = await readLongReview(client, appId, input, version, versions);
    if (!longReview) return release;
    const { submitted, waited, normal, waiting } = longReview;
    return { ...release, longReview, summary: `${release.summary} ${version.version} was sent ${waited} ago, at ${submitted}. ${normal}${waiting ? ` ${waiting} waits behind it.` : ""}` };
  } catch (error) {
    const { message } = error as Error;
    return { ...release, reviewNotChecked: message, summary: `${release.summary} How long ${version.version} has been there could not be checked: ${message}` };
  }
}

/**
 * Apple says when a version was sent and never when its review ended. But a version is only sent once the one before it
 * is done, so the next submission shows the longest an approved review can have taken. An app that ships seldom has long
 * gaps that say nothing about its reviews, so Apple's own figure sets the most: three times the app's normal, never under
 * 2 days, by when Apple says it has done 90%, nor over 3.
 */
async function readLongReview(client: AppStoreConnectClient, appId: string, input: ReleaseInput, version: Version, versions: readonly Version[]): Promise<LongReview | undefined> {
  const sent = list(await client.get("/v1/reviewSubmissions", { "filter[app]": appId, "filter[platform]": input.platform, include: "appStoreVersionForReview", limit: "200" }))
    .map((raw) => ({ id: String(raw.id), of: related(raw, "appStoreVersionForReview"), submitted: String(attributes(raw).submittedDate), at: Date.parse(String(attributes(raw).submittedDate)) }))
    .filter(({ of, at }) => of !== undefined && !Number.isNaN(at)).sort((a, b) => a.at - b.at);
  const current = sent.filter(({ of }) => of === version.id).at(-1);
  if (!current) throw new Error("App Store Connect doesn't say when it was sent.");
  const approved = versions.filter(({ state }) => APPROVED_ONCE.includes(state)).map(({ id }) => id);
  // A version sent twice in a row was taken back or rejected the first time, so only its last time counts.
  const took = sent.slice(0, -1).map(({ of, at }, index) => ({ of, next: sent[index + 1]!, ms: sent[index + 1]!.at - at }))
    .filter(({ of, next }) => approved.includes(of!) && next.of !== of).slice(-3).map(({ ms }) => ms).sort((a, b) => a - b);
  const usual = took[Math.floor(took.length / 2)] ?? Infinity;
  const waited = (input.now ?? Date.now()) - current.at;
  if (waited <= Math.max(48 * HOUR, Math.min(72 * HOUR, 3 * usual))) return undefined;

  const attached = await attachedBuild(client, version.id);
  const next = (await readBuilds(client, appId, input.platform)).find((build) => build.id === attached || mayGoPublic([build], input));
  return {
    version: version.version, submitted: current.submitted, submission: current.id, waited: inWords(waited),
    normal: 3 * usual < 72 * HOUR ? `This app's last reviews normally took ${inWords(usual + HOUR)} at most.` : "Apple says it finishes 90% of reviews in less than 48 hours.",
    ...(next && next.id !== attached ? { waiting: `${next.version} (${next.number})` } : {})
  };
}

/** The newest build that may go public. */
const mayGoPublic = (builds: readonly Build[], input: ReleaseInput) => builds.find(({ number }) => input.builds?.includes(number) ?? true);

/**
 * Puts a build that no internal tester has into the app's internal TestFlight groups, without a notification. An iPhone
 * upload does this itself with testflight publish; a Mac upload stops once Apple has the build, so nobody could try it.
 */
export async function giveToTesters(client: AppStoreConnectClient, input: ReleaseInput): Promise<string | undefined> {
  const { id: appId } = await findApp(client, input.bundleId);
  const build = mayGoPublic(await readBuilds(client, appId, input.platform), input);
  if (!build) return undefined;
  const internal = async (query: Record<string, string>) =>
    list(await client.get("/v1/betaGroups", { ...query, limit: "200" })).filter((group) => attributes(group).isInternalGroup === true);
  const groups = await internal({ "filter[app]": appId });
  if (groups.length === 0 || groups.some((group) => attributes(group).hasAccessToAllBuilds === true)) return undefined;
  if ((await internal({ "filter[builds]": build.id })).length > 0) return undefined;
  const { data: detail } = (await client.get(`/v1/builds/${build.id}/buildBetaDetail`)) as { data: { id: string } };
  if (attributes(detail).internalBuildState !== "READY_FOR_BETA_TESTING") return undefined;
  await patch(client, "buildBetaDetails", detail.id, { autoNotifyEnabled: false });
  for (const { id } of groups) {
    await client.request({ method: "POST", path: `/v1/betaGroups/${String(id)}/relationships/builds`, body: { data: [{ type: "builds", id: build.id }] } });
  }
  return `${build.version} (${build.number})`;
}

/** Takes a waiting version back so its build can change. Apple refuses once the review has started. */
async function withdraw(client: AppStoreConnectClient, appId: string, platform: ReviewPlatform, versionId: string, sleep: (ms: number) => Promise<void>): Promise<void> {
  for (const { id } of await submissions(client, appId, platform, WAITING)) {
    if (await itemsForVersion(client, String(id), versionId, "withdraw")) await patch(client, "reviewSubmissions", String(id), { canceled: true });
  }
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if ((await readVersions(client, appId, platform)).some(({ id, state }) => id === versionId && EDITABLE.includes(state))) return;
    await sleep(10_000);
  }
  throw new Error("Apple did not take the waiting version back within 5 minutes. Nothing else was changed; run this again.");
}

async function submit(client: AppStoreConnectClient, appId: string, platform: ReviewPlatform, versionId: string): Promise<void> {
  const [open] = await submissions(client, appId, platform, "UNRESOLVED_ISSUES,READY_FOR_REVIEW");
  const id = open ? String(open.id) : idOf(await client.request({
    method: "POST", path: "/v1/reviewSubmissions",
    body: { data: { type: "reviewSubmissions", attributes: { platform }, relationships: { app: ref("apps", appId) } } }
  }));
  const mine = (open && (await itemsForVersion(client, id, versionId, "send"))) || [];
  if (mine.length === 0) {
    await client.request({ method: "POST", path: "/v1/reviewSubmissionItems", body: { data: { type: "reviewSubmissionItems", relationships: { reviewSubmission: ref("reviewSubmissions", id), appStoreVersion: ref("appStoreVersions", versionId) } } } });
  }
  for (const item of mine.filter((candidate) => attributes(candidate).state === "REJECTED")) {
    await patch(client, "reviewSubmissionItems", String(item.id), { resolved: true });
  }
  await patch(client, "reviewSubmissions", id, { submitted: true });
}

/**
 * The items of a submission that are this version, or undefined when it holds only other things and is being withdrawn.
 * A submission that would take something else along is refused.
 */
async function itemsForVersion(client: AppStoreConnectClient, id: string, versionId: string, doing: "send" | "withdraw"): Promise<JsonRecord[] | undefined> {
  const items = list(await client.get(`/v1/reviewSubmissions/${id}/items`, { include: "appStoreVersion" }));
  const mine = items.filter((item) => related(item, "appStoreVersion") === versionId);
  if (doing === "withdraw" && mine.length === 0) return undefined;
  if (mine.length < items.length) {
    throw new Error(`Review submission ${id} also holds something that is not this version, and this would ${doing} it too. Submit or remove it in App Store Connect; then this works again.`);
  }
  return mine;
}

/** Makes the version's page match the listing, or changes nothing when Apple can't take all of it now. */
async function applyListing(client: AppStoreConnectClient, app: App, versionId: string, listing: ListingWords, input: ReleaseInput): Promise<ListingPlan> {
  const plan = await planListing(client, listingInput(app, versionId, listing, input));
  if (plan.locked.length > 0) {
    throw new Error(`App Store Connect has no app information open for its new answers (${plan.locked.join("; ")}), because the app has a version with App Review, on this platform or another. This works once that one is out.`);
  }
  await plan.apply();
  return plan;
}

function listingInput(app: App, versionId: string, listing: ListingWords, input: ReleaseInput) {
  const { whole } = listing;
  // Answers written for App Review win over the notes the listing keeps.
  const { notes, ...review } = whole?.review ?? {};
  return {
    app, versionId, description: listing.description, ageRating: listing.ageRating, screenshots: input.screenshots,
    whole: whole && { ...whole, review: input.reviewNotes === undefined ? whole.review : review }, sleep: input.sleep ?? wait, fetchPublic: input.fetchPublic
  };
}

const pageLines = ({ changes, leftAlone }: Pick<ListingPlan, "changes" | "leftAlone">) => [
  ...(changes.length > 0 ? [`Its App Store page changes: ${changes.join("; ")}.`] : []),
  ...(leftAlone.length > 0 ? [`These sets keep Apple's pictures, because there are none here to compare: ${leftAlone.join(", ")}.`] : [])
];

export interface ListingPreview { summary: string; version: string; changes: string[]; leftAlone: string[] }

/** What the next release would change on the app's App Store page. It only reads. */
export async function previewListing(client: AppStoreConnectClient, input: Pick<ReleaseInput, "bundleId" | "platform" | "screenshots"> & ListingWords): Promise<ListingPreview> {
  const app = await findApp(client, input.bundleId);
  const versions = await readVersions(client, app.id, input.platform);
  // The version a new one would start from: one still open, then the newest that Apple has.
  const from = versions.find(({ state }) => EDITABLE.includes(state)) ?? [...versions].sort((a, b) => compareVersions(b.version, a.version))[0];
  if (!from) throw new Error(`The app has no ${input.platform} version yet, so there is nothing to compare the listing with.`);
  const { changes, leftAlone, locked } = await planListing(client, listingInput(app, from.id, input, input));
  return {
    version: from.version, changes, leftAlone,
    summary: [`Compared with ${from.version} (${from.state}).`, ...(changes.length > 0 ? [] : ["Its App Store page is the same."]), ...pageLines({ changes, leftAlone }),
      ...(locked.length > 0 ? [`Apple can't take these while a version of the app is with App Review: ${locked.join("; ")}.`] : [])].join(" ")
  };
}

export async function previewListingFromConfig({ configPath, baseUrl, ...input }: { configPath: string; baseUrl?: string | undefined } & Parameters<typeof previewListing>[1]): Promise<ListingPreview> {
  return previewListing(createAppStoreConnectClient({ auth: await loadAscAuth(configPath), baseUrl, retry: { attempts: 4 } }), input);
}

interface App { id: string; language: unknown; contentRights: unknown }

async function findApp(client: AppStoreConnectClient, bundleId: string): Promise<App> {
  const app = list(await client.get("/v1/apps", { "filter[bundleId]": bundleId })).find((candidate) => attributes(candidate).bundleId === bundleId);
  if (!app) throw new Error(`No App Store Connect app has bundle ID ${bundleId}`);
  return { id: String(app.id), language: attributes(app).primaryLocale, contentRights: attributes(app).contentRightsDeclaration };
}

async function readVersions(client: AppStoreConnectClient, appId: string, platform?: ReviewPlatform): Promise<Version[]> {
  return list(await client.get(`/v1/apps/${appId}/appStoreVersions`, { limit: "200", ...(platform ? { "filter[platform]": platform } : {}) }))
    .map((raw) => ({ id: String(raw.id), version: String(attributes(raw).versionString), state: String(attributes(raw).appStoreState ?? attributes(raw).appVersionState), releaseType: String(attributes(raw).releaseType) }));
}

/** Processed builds the App Store can take, newest first. An internal-only TestFlight build can't go to review. */
async function readBuilds(client: AppStoreConnectClient, appId: string, platform: ReviewPlatform): Promise<Build[]> {
  const body = await client.get("/v1/builds", {
    "filter[app]": appId, "filter[preReleaseVersion.platform]": platform, "filter[processingState]": "VALID", "filter[expired]": "false",
    "filter[buildAudienceType]": "APP_STORE_ELIGIBLE", include: "preReleaseVersion", sort: "-uploadedDate", limit: "200"
  });
  const trains = new Map(list(body, "included").map((raw) => [String(raw.id), String(attributes(raw).version)]));
  return list(body).map((raw) => ({
    id: String(raw.id), number: String(attributes(raw).version), version: trains.get(related(raw, "preReleaseVersion") ?? "") ?? "0",
    uploaded: Date.parse(String(attributes(raw).uploadedDate))
  })).sort((a, b) => b.uploaded - a.uploaded);
}

async function hasPhasedRelease(client: AppStoreConnectClient, versionId: string): Promise<boolean> {
  try {
    const body = await client.get(`/v1/appStoreVersions/${versionId}/appStoreVersionPhasedRelease`);
    return isRecord(body) && isRecord(body.data);
  } catch (error) {
    // Apple answers 404 for a version that has none.
    if (error instanceof AppStoreConnectError && error.status === 404) return false;
    throw error;
  }
}

async function attachedBuild(client: AppStoreConnectClient, versionId: string): Promise<string | undefined> {
  const body = await client.get(`/v1/appStoreVersions/${versionId}/build`);
  const data = isRecord(body) ? body.data : undefined;
  return isRecord(data) ? String(data.id) : undefined;
}

async function submissions(client: AppStoreConnectClient, appId: string, platform: ReviewPlatform, states: string): Promise<JsonRecord[]> {
  return list(await client.get("/v1/reviewSubmissions", { "filter[app]": appId, "filter[platform]": platform, "filter[state]": states }));
}

async function patch(client: AppStoreConnectClient, type: string, id: string, values: JsonRecord, relationships?: JsonRecord): Promise<string[]> {
  return (await sendWhatsNew(client, { method: "PATCH", path: `/v1/${type}/${id}`, body: { data: { type, id, attributes: values, ...(relationships ? { relationships } : {}) } } })).takenOut;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
type JsonRecord = Record<string, unknown>;
const ref = (type: string, id: string) => ({ data: { type, id } });
const isRecord = (value: unknown): value is JsonRecord => typeof value === "object" && value !== null && !Array.isArray(value);
const attributes = (raw: JsonRecord | undefined): JsonRecord => (isRecord(raw?.attributes) ? raw.attributes : {});
const list = (body: unknown, key = "data"): JsonRecord[] => (isRecord(body) && Array.isArray(body[key]) ? body[key].filter(isRecord) : []);

function related(raw: JsonRecord, name: string): string | undefined {
  const relationship = isRecord(raw.relationships) ? raw.relationships[name] : undefined;
  const data = isRecord(relationship) ? relationship.data : undefined;
  return isRecord(data) ? String(data.id) : undefined;
}

function idOf(body: unknown): string {
  return String((body as { data: { id: string } }).data.id);
}
