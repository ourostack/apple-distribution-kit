import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { compareVersions, listingWords, nextVersion, readNextVersionFromConfig, releaseToAppStore, releaseToAppStoreFromConfig } from "../src/app-store-release.js";
import { DEFAULT_WHATS_NEW } from "../src/whats-new.js";
import { AppStoreConnectError, createAppStoreConnectClient, type AppStoreConnectClient } from "../src/asc.js";
import { createCli } from "../src/cli-core.js";

type Row = Record<string, unknown>;
interface Store {
  /** TestFlight groups, and the builds each one has. */
  groups?: Record<string, { internal: boolean; all?: boolean; has?: string[] }>;
  /** The internal TestFlight state of every build. */
  beta?: string;
  versions: { id: string; version: string; state: string; build?: string; releaseType?: string }[];
  builds?: { id: string; number: string; version?: string; uploaded: string }[];
  submissions?: { id: string; state: string; submittedDate?: string; items?: { id: string; version?: string; state?: string }[] }[];
  /** What a cancelled version becomes, and after how many reads. */
  cancel?: { state: string; reads?: number; error?: Error };
  words?: string | null;
  /** What's New by language, for an app in more than one. */
  languages?: Record<string, string | null>;
  /** The description the version starts with, in every language. */
  description?: string;
  /** Apple's age rating answers, on app information in this state beside the live one. */
  rating?: Row;
  ratingState?: string;
  /** Whether the version already releases in phases, or the error reading that gives. 404 when left out, as Apple answers. */
  phased?: boolean | Error;
  /** Whether the version has App Review contact details, which hold its notes. */
  contact?: boolean;
  /** What App Store Connect answers for a language's screenshot sets. */
  pictures?: object;
}

/** A made-up App Store Connect that keeps state, so a test sees what the whole run leaves behind. */
function fakeStore(store: Store) {
  const writes: string[] = [];
  const bodies: Row[] = [];
  let pendingReads = -1;
  const get: AppStoreConnectClient["get"] = async (path, query = {}) => {
    if (path === "/v1/apps") return { data: [{ id: "APP", attributes: { bundleId: "app.example", primaryLocale: "en-US" } }] };
    if (path === "/v1/betaGroups") {
      const groups = Object.entries(store.groups ?? {}).filter(([, group]) => query["filter[app]"] === "APP" || group.has?.includes(query["filter[builds]"]!));
      return { data: groups.map(([id, { internal, all }]) => ({ id, attributes: { isInternalGroup: internal, hasAccessToAllBuilds: all ?? false } })) };
    }
    if (path.endsWith("/buildBetaDetail")) return { data: { id: "BETA", attributes: { internalBuildState: store.beta ?? "READY_FOR_BETA_TESTING" } } };
    if (path === "/v1/apps/APP/appInfos") {
      return { data: store.rating ? [{ id: "GONE", attributes: { state: "REPLACED_WITH_NEW_INFO" } }, { id: "LIVE", attributes: { state: "READY_FOR_DISTRIBUTION" } }, { id: "OPEN", attributes: { state: store.ratingState ?? "PREPARE_FOR_SUBMISSION" } }] : [] };
    }
    if (path === "/v1/appInfos/OPEN/ageRatingDeclaration") return { data: { id: "RATING", attributes: store.rating } };
    if (path === "/v1/apps/APP/appStoreVersions") {
      if (pendingReads === 0) for (const version of store.versions) if (version.state.startsWith("WAITING")) version.state = store.cancel!.state;
      if (pendingReads >= 0) pendingReads -= 1;
      return { data: store.versions.map(({ id, version, state, releaseType }) => ({ id, attributes: { versionString: version, [state === "PROCESSING_FOR_DISTRIBUTION" ? "appVersionState" : "appStoreState"]: state, releaseType } })) };
    }
    if (path === "/v1/builds") {
      return {
        data: (store.builds ?? []).map(({ id, number, version, uploaded }) => ({
          id, attributes: { version: number, uploadedDate: uploaded }, ...(version ? { relationships: { preReleaseVersion: { data: { id: `t${version}` } } } } : {})
        })),
        included: (store.builds ?? []).map(({ version }) => ({ id: `t${version}`, attributes: { version } }))
      };
    }
    const build = /^\/v1\/appStoreVersions\/(.+)\/build$/.exec(path);
    if (build) {
      const attached = store.versions.find(({ id }) => id === build[1])?.build;
      return attached === "bad" ? "not a body" : { data: attached ? { id: attached } : null };
    }
    if (path.endsWith("/appStoreVersionPhasedRelease")) {
      if (store.phased === undefined) throw refused(404);
      if (store.phased instanceof Error) throw store.phased;
      return { data: store.phased ? { id: "P1" } : null };
    }
    if (path.endsWith("/appStoreReviewDetail")) return { data: store.contact ? { id: "D1" } : null };
    if (path.endsWith("/appStoreVersionLocalizations")) {
      if (store.languages) return { data: Object.entries(store.languages).map(([locale, whatsNew]) => ({ id: `L-${locale}`, attributes: { locale, whatsNew, description: store.description } })) };
      return { data: [{ id: "L1", ...(store.words === undefined ? {} : { attributes: { locale: "en-US", whatsNew: store.words } }) }] };
    }
    if (path.endsWith("/appScreenshotSets")) return store.pictures ?? { data: [] };
    if (path === "/v1/reviewSubmissions") {
      return { data: (store.submissions ?? []).filter(({ state }) => query["filter[state]"]?.split(",").includes(state) ?? true).map(({ id, submittedDate, items }) => ({
        id, attributes: { submittedDate }, relationships: { appStoreVersionForReview: { data: items?.[0]?.version ? { id: items[0].version } : null } }
      })) };
    }
    const items = /^\/v1\/reviewSubmissions\/(.+)\/items$/.exec(path)!;
    return { data: (store.submissions!.find(({ id }) => id === items[1])!.items ?? []).map(({ id, version, state }) => ({
      id, attributes: { state }, ...(version ? { relationships: { appStoreVersion: { data: { id: version } } } } : {})
    })) };
  };
  const request: AppStoreConnectClient["request"] = async ({ method, path, body }) => {
    const data = (body as { data: { attributes?: Row } }).data;
    writes.push(`${method} ${path}`);
    bodies.push(data);
    if (data.attributes?.canceled) {
      pendingReads = store.cancel?.reads ?? 0;
      if (store.cancel?.error) throw store.cancel.error;
    }
    return { data: { id: path === "/v1/appStoreVersions" ? "NEW" : "SUB" } };
  };
  return { client: { get, request } as AppStoreConnectClient, writes, bodies };
}

function refused(status: number) {
  return new AppStoreConnectError({ status, code: "refused", message: `refused ${status}`, retryable: false });
}
const sleep = async () => undefined;
const run = (fake: { client: AppStoreConnectClient }, extra: Partial<Parameters<typeof releaseToAppStore>[1]> = {}) =>
  releaseToAppStore(fake.client, { bundleId: "app.example", platform: "IOS", sleep, ...extra });
const live = { id: "V1", version: "1.0", state: "READY_FOR_SALE", build: "B1" };
const newer = { id: "B2", number: "20", version: "1.0.1", uploaded: "2026-12-22T10:00:00Z" };
const waitingFor = (build: string): Store => ({
  versions: [live, { id: "V2", version: "1.0.1", state: "WAITING_FOR_REVIEW", build }], builds: [newer],
  submissions: [{ id: "S1", state: "WAITING_FOR_REVIEW", items: [{ id: "I1", version: "V2" }] }]
});
const older = { id: "B1", number: "10", version: "1.0", uploaded: "2026-12-20T10:00:00Z" };

describe("releaseToAppStore", () => {
  it("sends the newest build of an approved app to review, to go live on approval", async () => {
    const fake = fakeStore({ versions: [live, { id: "V0", version: "0.9", state: "REPLACED_WITH_NEW_VERSION" }], builds: [older, newer] });
    await expect(run(fake)).resolves.toMatchObject({ state: "submitted", version: "1.0.1", build: "20" });
    expect(fake.writes).toEqual([
      "POST /v1/appStoreVersions", "PATCH /v1/appStoreVersions/NEW", "PATCH /v1/appStoreVersionLocalizations/L1",
      "POST /v1/reviewSubmissions", "POST /v1/reviewSubmissionItems", "PATCH /v1/reviewSubmissions/SUB"
    ]);
    expect(fake.bodies[1]).toMatchObject({ attributes: { versionString: "1.0.1", releaseType: "AFTER_APPROVAL" }, relationships: { build: { data: { id: "B2" } } } });
    expect(fake.bodies[2]).toMatchObject({ attributes: { whatsNew: DEFAULT_WHATS_NEW } });
    expect(fake.bodies[5]).toMatchObject({ attributes: { submitted: true } });
  });

  it("gives internal testers a build none of them has, even while another version is with Apple", async () => {
    const groups = { TEAM: { internal: true, has: ["B1"] }, PALS: { internal: false, has: ["B2"] } };
    const waits: Store = { ...waitingFor("B1"), builds: [newer, older], groups };
    const fake = fakeStore(waits);
    await expect(run(fake)).resolves.toMatchObject({ state: "under-review", summary: expect.stringMatching(/left alone.* Internal testers now have 1\.0\.1 \(20\)\.$/) });
    // Quietly: Apple would otherwise tell every tester about each Mac build.
    expect(fake.writes).toEqual(["PATCH /v1/buildBetaDetails/BETA", "POST /v1/betaGroups/TEAM/relationships/builds"]);
    expect(fake.bodies).toMatchObject([{ attributes: { autoNotifyEnabled: false } }, [{ type: "builds", id: "B2" }]]);
    // A build that may not go public is not handed out, nor one they have, one Apple isn't ready with, or one Apple gives them itself.
    for (const [store, builds] of [
      [waits, ["10"]], [waits, []], [{ ...waits, beta: "MISSING_EXPORT_COMPLIANCE" }, ["20"]],
      [{ ...waits, groups: { TEAM: { internal: true, all: true } } }, ["20"]], [{ ...waits, groups: { PALS: { internal: false } } }, ["20"]]
    ] as [Store, string[]][]) {
      const quiet = fakeStore(store);
      expect((await run(quiet, { builds })).summary).not.toContain("testers");
      expect(quiet.writes).toEqual([]);
    }
  });

  it("sends a build, and releases an approved one, when its testers can't be given it", async () => {
    const groups = { TEAM: { internal: true } };
    const refusing = (store: Store) => {
      const fake = fakeStore(store);
      const { request } = fake.client;
      fake.client.request = async (sent) => { if (sent.path.startsWith("/v1/buildBetaDetails")) throw refused(409); return request(sent); };
      return fake;
    };
    await expect(run(refusing({ versions: [live], builds: [older, newer], groups }))).resolves.toMatchObject({ state: "submitted", notGivenToTesters: "refused 409", summary: expect.stringMatching(/waiting for review.*testers could not be given/) });
    const approved = refusing({ versions: [live, { id: "V2", version: "1.0.1", state: "PENDING_DEVELOPER_RELEASE" }], builds: [newer], groups });
    await expect(run(approved)).resolves.toMatchObject({ state: "under-review", notGivenToTesters: "refused 409" });
    expect(approved.writes).toEqual(["POST /v1/appStoreVersionReleaseRequests"]);
  });

  it("keeps back an update that collects data Apple's answers don't cover, and only an update", async () => {
    const manifest = "<dict><key>NSPrivacyCollectedDataType</key><string>NSPrivacyCollectedDataTypeGameplayContent</string><key>NSPrivacyCollectedDataTypeLinked</key><true/></dict>";
    const page = (types: string[]) => async () => new Response(`<script id="serialized-server-data">${JSON.stringify({ identifier: "DATA_LINKED_TO_YOU", dataTypes: types })}</script>`);
    const fake = fakeStore({ versions: [live], builds: [older, newer] });
    await expect(run(fake, { privacyManifestsOf: () => manifest, fetchPublic: page(["Name"]) })).rejects.toThrow(/1\.0\.1 \(20\) was kept back.*Gameplay Content \(linked to the person\)/);
    expect(fake.writes).toEqual([]);
    await expect(run(fake, { privacyManifestsOf: () => manifest, fetchPublic: page(["Gameplay Content"]) })).resolves.toMatchObject({ state: "submitted" });
    // Before its first approval an app has no page to compare with.
    await expect(run(fakeStore({ versions: [], builds: [newer] }), { first: true, privacyManifestsOf: () => manifest })).resolves.toMatchObject({ state: "submitted" });
  });

  it("takes What's New from the sent build's own listing, never the newer one it was given", async () => {
    const given = { whatsNew: "Also fixes what the next build fixes", whatsNewFor: "1.0.1" };
    const store = (): Store => ({ versions: [live], builds: [older, newer] });
    const own = fakeStore(store());
    await run(own, { ...given, listingOf: (build) => (build === "20" ? { whatsNew: "What build 20 has" } : undefined) });
    expect(own.bodies[2]).toMatchObject({ attributes: { whatsNew: "What build 20 has" } });
    const silent = fakeStore(store());
    await expect(run(silent, { ...given, listingOf: () => ({}) })).resolves.toMatchObject({ plainWhatsNew: ["L1"] });
    const without = fakeStore(store());
    await run(without, { ...given, listingOf: () => undefined });
    expect(without.bodies[2]).toMatchObject({ attributes: { whatsNew: given.whatsNew } });
  });

  it("sends the build's own description and age rating, whatever version the listing's notes are for", async () => {
    const listing = listingWords({
      version: { versionString: "1.0", whatsNew: "Old notes", description: ["Your log, your business.", "", "Backed up."] },
      ageRating: { messagingAndChat: true, gambling: false, kidsAgeBand: null }
    });
    const store = (description: string, messagingAndChat: boolean): Store => ({
      versions: [live], builds: [newer], languages: { "de-DE": null, "en-US": null }, description, rating: { messagingAndChat, gambling: false }
    });
    const behind = fakeStore(store("Your log stays on this phone.", false));
    await expect(run(behind, { whatsNew: "Main's", description: "Main's", listingOf: () => listing })).resolves.toMatchObject({ state: "submitted" });
    const sent = (path: string) => behind.bodies.filter((_, index) => behind.writes[index] === `PATCH ${path}`).map(({ attributes }) => attributes);
    expect(sent("/v1/ageRatingDeclarations/RATING")).toEqual([{ messagingAndChat: true }]);
    expect(sent("/v1/appStoreVersionLocalizations/L-en-US")).toEqual([{ description: "Your log, your business.\n\nBacked up." }, { whatsNew: DEFAULT_WHATS_NEW }]);
    expect(sent("/v1/appStoreVersionLocalizations/L-de-DE")).toEqual([{ whatsNew: DEFAULT_WHATS_NEW }]);
    const submitted = behind.writes.indexOf("POST /v1/reviewSubmissions");
    expect(behind.writes.lastIndexOf("PATCH /v1/ageRatingDeclarations/RATING")).toBeLessThan(submitted);
    expect(behind.writes.lastIndexOf("PATCH /v1/appStoreVersionLocalizations/L-en-US")).toBeLessThan(submitted);
    const same = fakeStore(store(listing.description!, true));
    await run(same, listing);
    expect(same.writes.join()).not.toContain("ageRating");
    expect(same.bodies.filter(({ attributes }) => (attributes as Row | undefined)?.description)).toEqual([]);
  });

  it("sends the description of an app's first version, which has no What's New", async () => {
    const fake = fakeStore({ versions: [{ id: "V1", version: "1.0.1", state: "PREPARE_FOR_SUBMISSION" }], builds: [newer], languages: { "en-US": null } });
    await run(fake, { first: true, description: "The first one" });
    expect(fake.bodies.map(({ attributes }) => attributes)).toContainEqual({ description: "The first one" });
  });

  it("releases one platform while the other is with App Review, unless the age rating has to change", async () => {
    const store = (): Store => ({ versions: [live], builds: [newer], rating: { gambling: false }, ratingState: "WAITING_FOR_REVIEW" });
    await expect(run(fakeStore(store()), { ageRating: { gambling: false } })).resolves.toMatchObject({ state: "submitted" });
    const changed = fakeStore(store());
    await expect(run(changed, { ageRating: { gambling: true } })).rejects.toThrow(/new answers \(age rating: gambling\)/);
    const none = fakeStore({ versions: [live], builds: [newer] });
    await expect(run(none, { ageRating: { gambling: false } })).rejects.toThrow(/returned no app information/);
    expect([...changed.writes, ...none.writes].join()).not.toContain("reviewSubmissions");
  });

  it("keeps What's New someone already wrote, and fills in a language that has none with the text it is given", async () => {
    const store = (): Store => ({ versions: [live, { id: "V2", version: "1.0.1", state: "PREPARE_FOR_SUBMISSION" }], builds: [newer], words: "Written by hand" });
    const kept = fakeStore(store());
    await run(kept, { whatsNew: "Given" });
    expect(kept.writes.join()).not.toContain("Localizations");
    const given = fakeStore({ ...store(), words: null });
    await run(given, { whatsNew: "Given" });
    expect(given.bodies[1]).toMatchObject({ attributes: { whatsNew: "Given" } });
    const forThis = fakeStore({ ...store(), words: null });
    await run(forThis, { whatsNew: "Given", whatsNewFor: "1.0.1" });
    expect(forThis.bodies[1]).toMatchObject({ attributes: { whatsNew: "Given" } });
    const forAnother = fakeStore({ ...store(), words: null });
    await run(forAnother, { whatsNew: "Given", whatsNewFor: "1.0" });
    expect(forAnother.bodies[1]).toMatchObject({ attributes: { whatsNew: DEFAULT_WHATS_NEW } });
  });

  it("sends notes without the characters Apple refuses, and says which", async () => {
    const fake = fakeStore({ versions: [live], builds: [newer] });
    const { request } = fake.client;
    fake.client.request = async (input) => {
      const words = (input.body as { data: { attributes?: { whatsNew?: string } } }).data.attributes?.whatsNew;
      if (words?.includes("🚀")) throw new AppStoreConnectError({ status: 409, code: "INVALID_TEXT", retryable: true, message: "Text for whatsNew contains invalid characters:'[🚀]'." });
      return request(input);
    };
    await expect(run(fake, { whatsNew: "Faster 🚀" })).resolves.toMatchObject({
      state: "submitted", takenOut: ["🚀"], summary: expect.stringContaining("Taken out of What's New, because App Store Connect refuses them: 🚀")
    });
    expect(fake.bodies[2]).toMatchObject({ attributes: { whatsNew: "Faster" } });
  });

  it("writes each language's own notes over what is there, and names the languages left with the plain line", async () => {
    const store = (): Store => ({
      versions: [live, { id: "V2", version: "1.0.1", state: "PREPARE_FOR_SUBMISSION" }], builds: [newer],
      languages: { "en-US": "An older build's notes", "fr-FR": "Écrit à la main", "de-DE": null, ja: DEFAULT_WHATS_NEW, es: "Igual" }
    });
    const fake = fakeStore(store());
    const result = await run(fake, { whatsNewByLanguage: { "en-US": "New in English", es: "Igual" }, whatsNewFor: "1.0.1" });
    expect(fake.writes.filter((write) => write.includes("Localizations"))).toEqual(["PATCH /v1/appStoreVersionLocalizations/L-en-US", "PATCH /v1/appStoreVersionLocalizations/L-de-DE"]);
    expect(fake.bodies[1]).toMatchObject({ attributes: { whatsNew: "New in English" } });
    expect(fake.bodies[2]).toMatchObject({ attributes: { whatsNew: DEFAULT_WHATS_NEW } });
    expect(result.plainWhatsNew).toEqual(["de-DE", "ja"]);
    expect(result.summary).toContain(`What's New reads "${DEFAULT_WHATS_NEW}" in de-DE, ja, because the listing has no notes for 1.0.1.`);

    const shared = fakeStore(store());
    const filled = await run(shared, { whatsNew: "Shared", whatsNewByLanguage: { "en-US": "New in English" } });
    expect(shared.writes.filter((write) => write.includes("Localizations")).map((write) => write.split("/").pop())).toEqual(["L-en-US", "L-de-DE", "L-ja"]);
    expect(shared.bodies[3]).toMatchObject({ attributes: { whatsNew: "Shared" } });
    expect(filled.plainWhatsNew).toBeUndefined();
    expect(filled.summary).not.toContain("What's New");

    const another = fakeStore(store());
    await expect(run(another, { whatsNewByLanguage: { "en-US": "For 1.0" }, whatsNewFor: "1.0" })).resolves.toMatchObject({ plainWhatsNew: ["de-DE", "ja"] });
    expect(another.writes.join()).not.toContain("L-en-US");
  });

  it("releases in phases when asked, once", async () => {
    const store = (phased?: Store["phased"]): Store => ({ versions: [live], builds: [older, newer], ...(phased === undefined ? {} : { phased }) });
    const asked = fakeStore(store());
    await run(asked, { phasedRelease: true });
    const at = asked.writes.indexOf("POST /v1/appStoreVersionPhasedReleases");
    expect(at).toBeGreaterThan(asked.writes.indexOf("PATCH /v1/appStoreVersions/NEW"));
    expect(at).toBeLessThan(asked.writes.indexOf("POST /v1/reviewSubmissions"));
    expect(asked.bodies[at]).toMatchObject({ attributes: { phasedReleaseState: "INACTIVE" }, relationships: { appStoreVersion: { data: { id: "NEW" } } } });
    const already = fakeStore(store(true));
    await run(already, { phasedRelease: true });
    expect(already.writes.join()).not.toContain("PhasedRelease");
    const none = fakeStore(store(false));
    await run(none, { phasedRelease: true });
    expect(none.writes).toContain("POST /v1/appStoreVersionPhasedReleases");
    const notAsked = fakeStore(store());
    await run(notAsked);
    expect(notAsked.writes.join()).not.toContain("PhasedRelease");
    await expect(run(fakeStore(store(refused(500))), { phasedRelease: true })).rejects.toThrow("refused 500");
  });

  it("reads a listing file's notes, the version they are for, and whether it releases in phases", () => {
    expect(listingWords({
      version: { versionString: "1.1", whatsNew: ["One", "Two"], phasedRelease: true },
      localizations: { "en-US": { whatsNew: "English" }, "fr-FR": { whatsNew: ["Un", "Deux"] }, de: { description: "No notes" }, ja: "not fields" }
    })).toEqual({ whatsNew: "One\nTwo", whatsNewFor: "1.1", phasedRelease: true, whatsNewByLanguage: { "en-US": "English", "fr-FR": "Un\nDeux" } });
    expect(listingWords({ version: { whatsNew: "One" } })).toEqual({ whatsNew: "One", phasedRelease: false, whatsNewByLanguage: {} });
    expect(listingWords({ version: "1.1", localizations: [] })).toEqual({ phasedRelease: false, whatsNewByLanguage: {} });
    expect(listingWords("not a listing")).toEqual({ phasedRelease: false, whatsNewByLanguage: {} });
  });

  it("sends nothing for an app Apple has never approved, unless asked for the first submission", async () => {
    const store: Store = { versions: [{ id: "V1", version: "1.0", state: "PREPARE_FOR_SUBMISSION" }], builds: [older] };
    const quiet = fakeStore(store);
    await expect(run(quiet)).resolves.toMatchObject({ state: "not-approved-yet" });
    expect(quiet.writes).toEqual([]);
    const first = fakeStore(store);
    await expect(run(first, { first: true })).resolves.toMatchObject({ state: "submitted", version: "1.0" });
    expect(first.writes.join()).not.toContain("Localizations");
  });

  it("leaves a version that waits or is in review alone, however new the newest build is", async () => {
    // The last is Apple's newer field, on its own.
    for (const state of ["WAITING_FOR_REVIEW", "IN_REVIEW", "PROCESSING_FOR_DISTRIBUTION"]) {
      const fake = fakeStore({ versions: [live, { id: "V2", version: "1.0.1", state, build: "B0" }], builds: [newer] });
      await expect(run(fake)).resolves.toMatchObject({ state: "under-review", version: "1.0.1" });
      expect(fake.writes).toEqual([]);
    }
  });

  describe("a version that stays with App Review", () => {
    const sent = (version: string, submittedDate: string) => ({ id: submittedDate, state: "COMPLETE", submittedDate, items: [{ id: "I", version }] });
    // Spoonjoy for Mac 1.3.2 as it was on 27 December 2026. Its older gaps are long because it shipped seldom.
    const mac: Store = {
      versions: [{ id: "V1", version: "1.3", state: "REPLACED_WITH_NEW_VERSION" }, { ...live, id: "V2", version: "1.3.1" }, { id: "V3", version: "1.3.2", state: "IN_REVIEW", build: "B1" }],
      builds: [{ id: "B3", number: "190", version: "1.3.6", uploaded: "2026-12-27T20:00:00Z" }, { id: "B2", number: "184", version: "1.3.5", uploaded: "2026-12-27T10:00:00Z" }, { ...older, number: "160" }],
      submissions: [sent("V1", "2026-12-05T19:04:55Z"), sent("V2", "2026-12-16T08:50:09Z"), sent("V3", "2026-12-24T02:22:08Z"), sent("V3", "2026-12-24T05:43:41Z")]
    };
    const at = (store: Store, now: string, extra: Partial<Parameters<typeof releaseToAppStore>[1]> = {}) => run(fakeStore(store), { now: Date.parse(now), builds: ["160", "184"], ...extra });

    it("is named with how long it has been and the build behind it, and is still left alone", async () => {
      const fake = fakeStore(mac);
      await expect(run(fake, { now: Date.parse("2026-12-27T21:55:00Z"), builds: ["160", "184"] })).resolves.toMatchObject({
        state: "under-review",
        longReview: { version: "1.3.2", submitted: "2026-12-24T05:43:41Z", submission: "2026-12-24T05:43:41Z", waited: "3 days", waiting: "1.3.5 (184)", normal: expect.stringContaining("90%") },
        summary: expect.stringMatching(/left alone.*was sent 3 days ago.*1\.3\.5 \(184\) waits behind it/)
      });
      expect(fake.writes).toEqual([]);
      // Taking it back and sending it again started the wait again, so the first time it was sent doesn't count.
      expect(await at(mac, "2026-12-27T04:00:00Z")).not.toHaveProperty("longReview");
      expect(await at(mac, "2026-12-24T09:00:00Z")).not.toHaveProperty("longReview");
      const justNow = await run(fakeStore({ ...mac, submissions: [sent("V3", new Date().toISOString())] }));
      expect(justNow).not.toHaveProperty("longReview");
      expect(justNow).not.toHaveProperty("reviewNotChecked");
      expect((await at(mac, "2026-12-27T21:55:00Z", { builds: ["160"] })).longReview).not.toHaveProperty("waiting");
      expect((await at({ ...mac, builds: [] }, "2026-12-27T21:55:00Z")).longReview).not.toHaveProperty("waiting");
    });

    it("is named sooner when the app's reviews are normally quick, but never within 2 days", async () => {
      const quick = (first: string): Store => ({ ...mac, submissions: [sent("V1", first), sent("V2", "2026-12-23T12:00:00Z"), sent("V3", "2026-12-24T05:30:00Z")] });
      const usual = quick("2026-12-22T17:00:00Z");
      expect(await at(usual, "2026-12-26T14:00:00Z")).not.toHaveProperty("longReview");
      await expect(at(usual, "2026-12-26T15:00:00Z")).resolves.toMatchObject({ longReview: { waited: "57 hours", normal: "This app's last reviews normally took 20 hours at most." } });
      const hours = { ...mac, submissions: [sent("V2", "2026-12-24T01:00:00Z"), sent("V3", "2026-12-24T05:00:00Z")] };
      expect(await at(hours, "2026-12-26T05:00:00Z")).not.toHaveProperty("longReview");
      expect(await at(hours, "2026-12-26T06:00:00Z")).toHaveProperty("longReview");
    });

    it("is named when it is the app's first version, and not once Apple has approved it", async () => {
      const first: Store = { ...mac, versions: [{ id: "V3", version: "1.0", state: "WAITING_FOR_REVIEW", build: "B1" }] };
      await expect(at(first, "2026-12-27T21:55:00Z")).resolves.toMatchObject({ state: "not-approved-yet", longReview: { version: "1.0" } });
      const releasing = { ...mac, versions: [live, { ...mac.versions[2]!, state: "PENDING_APPLE_RELEASE" }] };
      expect(await at(releasing, "2026-12-27T21:55:00Z")).not.toHaveProperty("longReview");
    });

    it("stays left alone when Apple doesn't say when it was sent", async () => {
      await expect(at({ ...mac, submissions: [] }, "2026-12-27T21:55:00Z")).resolves.toMatchObject({ state: "under-review", reviewNotChecked: expect.stringContaining("when it was sent") });
    });
  });

  it("replaces a waiting build only when told to, and only with another build", async () => {
    const fake = fakeStore({ ...waitingFor("B0"), cancel: { state: "DEVELOPER_REJECTED", reads: 2 } });
    await expect(run(fake, { replaceWaiting: true })).resolves.toMatchObject({ state: "submitted", build: "20" });
    expect(fake.writes[0]).toBe("PATCH /v1/reviewSubmissions/S1");
    expect(fake.writes).not.toContain("POST /v1/appStoreVersions");
    const same = fakeStore(waitingFor("B2"));
    await expect(run(same, { replaceWaiting: true })).resolves.toMatchObject({ state: "under-review" });
    const reviewing = fakeStore({ versions: [live, { id: "V2", version: "1.0.1", state: "IN_REVIEW", build: "B0" }], builds: [newer] });
    await expect(run(reviewing, { replaceWaiting: true })).resolves.toMatchObject({ state: "under-review" });
    expect([...same.writes, ...reviewing.writes]).toEqual([]);
  });

  it("says so when Apple refuses to take a version back, or never does", async () => {
    await expect(run(fakeStore({ ...waitingFor("B0"), cancel: { state: "IN_REVIEW", error: refused(409) } }), { replaceWaiting: true })).rejects.toThrow("refused 409");
    await expect(run(fakeStore({ ...waitingFor("B0"), cancel: { state: "DEVELOPER_REJECTED", reads: 99 } }), { replaceWaiting: true })).rejects.toThrow(/within 5 minutes/);
  });

  it("waits between reads by itself", async () => {
    vi.useFakeTimers();
    const fake = fakeStore({ ...waitingFor("B0"), cancel: { state: "DEVELOPER_REJECTED", reads: 1 } });
    const done = releaseToAppStore(fake.client, { bundleId: "app.example", platform: "IOS", replaceWaiting: true });
    await vi.runAllTimersAsync();
    vi.useRealTimers();
    await expect(done).resolves.toMatchObject({ state: "submitted" });
  });

  it("holds a rejected version until it is answered, then sends only a build with the fix", async () => {
    const attempt = async (extra: Partial<Parameters<typeof releaseToAppStore>[1]>) => {
      const fake = fakeStore({
        versions: [live, { id: "V2", version: "1.0.1", state: "REJECTED", build: "B0" }], builds: [newer],
        submissions: [{ id: "S1", state: "UNRESOLVED_ISSUES", items: [{ id: "I1", version: "V2", state: "REJECTED" }] }]
      });
      return { ...(await run(fake, extra)), writes: fake.writes };
    };
    await expect(attempt({})).resolves.toMatchObject({ state: "rejected", version: "1.0.1", writes: [] });
    await expect(attempt({ rejectionHandled: true, builds: ["21"] })).resolves.toMatchObject({ state: "rejected", summary: expect.stringContaining("no processed TestFlight build has the fix yet"), writes: [] });
    const fixed = await attempt({ rejectionHandled: true, builds: ["20", "21"] });
    expect(fixed.state).toBe("submitted");
    expect(fixed.writes.slice(-2)).toEqual(["PATCH /v1/reviewSubmissionItems/I1", "PATCH /v1/reviewSubmissions/S1"]);
  });

  it("treats a rejected first version like any other, and leaves one that is waiting to the app team", async () => {
    const first = (state: string) => fakeStore({
      versions: [{ id: "V1", version: "1.0", state, build: "B1" }], builds: [older],
      submissions: [{ id: "S1", state: "UNRESOLVED_ISSUES", items: [{ id: "I1", version: "V1", state: "REJECTED" }] }]
    });
    await expect(run(first("REJECTED"))).resolves.toMatchObject({ state: "rejected", version: "1.0", privacyToCheck: [] });
    const declares = "<dict><key>NSPrivacyCollectedDataType</key><string>NSPrivacyCollectedDataTypePhotosorVideos</string><key>NSPrivacyCollectedDataTypeLinked</key><true/></dict>";
    await expect(run(first("REJECTED"), { privacyManifestsOf: () => declares })).resolves.toMatchObject({ privacyToCheck: ["Photos or Videos (linked to the person)"], summary: expect.stringContaining("App Privacy answers") });
    const answered = first("REJECTED");
    await expect(run(answered, { rejectionHandled: true })).resolves.toMatchObject({ state: "submitted", build: "10" });
    expect(answered.writes).toEqual(["PATCH /v1/appStoreVersions/V1", "PATCH /v1/reviewSubmissionItems/I1", "PATCH /v1/reviewSubmissions/S1"]);
    await expect(run(first("WAITING_FOR_REVIEW"))).resolves.toMatchObject({ state: "not-approved-yet" });
  });

  it("puts the answers for App Review in the notes before it sends, and otherwise leaves the notes alone", async () => {
    const store = (contact: boolean): Store => ({ versions: [live, { id: "V2", version: "1.0.1", state: "PREPARE_FOR_SUBMISSION" }], builds: [newer], contact });
    const answered = fakeStore(store(true));
    await run(answered, { reviewNotes: "1. The recording" });
    const at = answered.writes.indexOf("PATCH /v1/appStoreReviewDetails/D1");
    expect(answered.bodies[at]).toMatchObject({ attributes: { notes: "1. The recording" } });
    expect(at).toBeLessThan(answered.writes.indexOf("POST /v1/reviewSubmissions"));
    const plain = fakeStore(store(true));
    await run(plain);
    expect(plain.writes.join()).not.toContain("appStoreReviewDetails");
    const missing = fakeStore(store(false));
    await expect(run(missing, { reviewNotes: "Notes" })).rejects.toThrow(/no App Review contact/);
    expect(missing.writes.join()).not.toContain("reviewSubmissions");
  });

  it("sends the fix on the next run when a run stops after attaching it", async () => {
    const fake = fakeStore({
      versions: [live, { id: "V2", version: "1.0.1", state: "REJECTED", build: "B2" }], builds: [newer],
      submissions: [{ id: "S1", state: "UNRESOLVED_ISSUES", items: [{ id: "I1", version: "V2", state: "REJECTED" }] }]
    });
    await expect(run(fake, { rejectionHandled: true, builds: ["20"] })).resolves.toMatchObject({ state: "submitted", build: "20" });
  });

  it("releases a version Apple approved for a manual release, and makes a waiting one automatic", async () => {
    const approved = fakeStore({ versions: [live, { id: "V2", version: "1.0.1", state: "PENDING_DEVELOPER_RELEASE" }] });
    await expect(run(approved)).resolves.toMatchObject({ state: "under-review", version: "1.0.1" });
    expect(approved.writes).toEqual(["POST /v1/appStoreVersionReleaseRequests"]);
    const waiting = fakeStore({ versions: [live, { id: "V2", version: "1.0.1", state: "WAITING_FOR_REVIEW", build: "B2", releaseType: "MANUAL" }], builds: [newer] });
    await expect(run(waiting)).resolves.toMatchObject({ state: "under-review" });
    expect(waiting.bodies).toMatchObject([{ attributes: { releaseType: "AFTER_APPROVAL" } }]);
  });

  it("sends only a build it was told may go public", async () => {
    const fake = fakeStore({ versions: [live], builds: [older, newer] });
    await expect(run(fake, { builds: ["10"] })).resolves.toMatchObject({ state: "up-to-date", build: "10" });
    await expect(run(fake, { builds: ["20"] })).resolves.toMatchObject({ state: "submitted", build: "20" });
    await expect(run(fake, { builds: ["3"] })).resolves.toMatchObject({ state: "held", summary: expect.stringMatching(/newest build is 1\.0\.1 \(20\), and no processed build is marked/) });
  });

  it("withdraws only the submission that holds this version, and never one that holds more", async () => {
    const store = (items: { id: string; version?: string }[]): Store => ({
      versions: [live, { id: "V2", version: "1.0.1", state: "WAITING_FOR_REVIEW", build: "B0" }], builds: [newer], cancel: { state: "DEVELOPER_REJECTED" },
      submissions: [{ id: "S0", state: "WAITING_FOR_REVIEW", items: [{ id: "I0" }] }, { id: "S1", state: "WAITING_FOR_REVIEW", items }]
    });
    const fake = fakeStore(store([{ id: "I1", version: "V2" }]));
    await run(fake, { replaceWaiting: true });
    expect(fake.writes.join()).not.toContain("S0");
    const mixed = fakeStore(store([{ id: "I1", version: "V2" }, { id: "I2" }]));
    await expect(run(mixed, { replaceWaiting: true })).rejects.toThrow(/this would withdraw it too/);
    expect(mixed.writes).toEqual([]);
  });

  it("finishes a run that added the version but never sent it", async () => {
    const fake = fakeStore({
      versions: [live, { id: "V2", version: "1.0.1", state: "READY_FOR_REVIEW", build: "B2" }], builds: [newer],
      submissions: [{ id: "S1", state: "READY_FOR_REVIEW", items: [{ id: "I1", version: "V2" }] }]
    });
    await expect(run(fake)).resolves.toMatchObject({ state: "submitted" });
    expect(fake.writes.at(-1)).toBe("PATCH /v1/reviewSubmissions/S1");
    expect(fake.writes).not.toContain("POST /v1/reviewSubmissionItems");
  });

  it("never submits something else that shares the submission", async () => {
    const fake = fakeStore({ versions: [live], builds: [newer], submissions: [{ id: "S1", state: "READY_FOR_REVIEW", items: [{ id: "I1" }] }] });
    await expect(run(fake)).rejects.toThrow(/also holds something/);
    expect(fake.writes.join()).not.toContain("reviewSubmissions/S1");
  });

  it("holds a version whose listing shows the same picture twice, while its pictures can still change", async () => {
    const picture = await readFile(new URL("fixtures/screenshots/duo-november/inner-01-unfold.png", import.meta.url));
    const shot = (id: string) => ({ id, attributes: { fileName: `${id}.png`, imageAsset: { templateUrl: "https://pictures.example/{w}x{h}bb.{f}" } } });
    const fake = fakeStore({ versions: [live], builds: [newer], languages: { "en-US": null }, pictures: {
      data: [{ id: "SET", attributes: { screenshotDisplayType: "APP_IPHONE_DUO" }, relationships: { appScreenshots: { data: [{ id: "inner" }, { id: "outer" }] } } }],
      included: [shot("inner"), shot("outer")]
    } });
    await expect(run(fake, { fetchPublic: async () => new Response(picture) })).rejects.toThrow(/was not sent.*inner\.png and outer\.png \(APP_IPHONE_DUO, en-US\)/);
    expect(fake.writes.join()).not.toContain("reviewSubmissions");
  });

  it("does nothing with no build, or when the newest is already live", async () => {
    await expect(run(fakeStore({ versions: [live] }))).resolves.toMatchObject({ state: "up-to-date" });
    await expect(run(fakeStore({ versions: [live], builds: [older] }))).resolves.toMatchObject({ state: "up-to-date", build: "10" });
  });

  it("asks for a new build when the newest carries a number Apple has closed", async () => {
    const same = { ...newer, version: "1.0" };
    for (const versions of [[live], [{ ...live, build: "bad" }]]) {
      await expect(run(fakeStore({ versions, builds: [same] }))).resolves.toMatchObject({ state: "needs-build", build: "20" });
    }
    const fromBranch = fakeStore({ versions: [{ ...live, version: "1.0.1", build: "B3" }], builds: [older, { ...newer, id: "B3", number: "30" }] });
    await expect(run(fromBranch, { builds: ["10"] })).resolves.toMatchObject({ state: "held", build: "30", summary: expect.stringContaining("no newer build is marked") });
    // Main's 1.1 was uploaded before the fix that is live, so sending it would undo the fix.
    const wouldUndo = fakeStore({ versions: [{ ...live, version: "1.0.1", build: "B3" }], builds: [{ ...older, version: "1.1" }, { ...newer, id: "B3", number: "30" }] });
    await expect(run(wouldUndo, { builds: ["10"] })).resolves.toMatchObject({ state: "held", build: "30" });
    expect(wouldUndo.writes).toEqual([]);
    await expect(run(fakeStore({ versions: [live], builds: [{ id: "B3", number: "30", uploaded: newer.uploaded }] }))).resolves.toMatchObject({ state: "needs-build" });
  });

  it("reads a rejection with no submission, and an answer that is not a body", async () => {
    await expect(run(fakeStore({ versions: [live, { id: "V2", version: "1.0.1", state: "REJECTED" }], builds: [newer] }))).resolves.not.toHaveProperty("privacyToCheck");
    await expect(run({ client: { get: async () => "not a body", request: async () => ({}) } })).rejects.toThrow(/No App Store Connect app/);
  });

  it("names an unknown bundle id", async () => {
    await expect(run(fakeStore({ versions: [] }), { bundleId: "app.other" })).rejects.toThrow("No App Store Connect app has bundle ID app.other");
  });
});

describe("what Apple refused", () => {
  it.each([
    [{ title: "Not ready", detail: "The version can't be submitted.", meta: { associatedErrors: { "/v1/x": [{ detail: "A screenshot is missing" }, { code: "BARE" }] } } }, "Not ready: The version can't be submitted.: A screenshot is missing"],
    [{ code: "NOT_FOUND", title: "Not found", meta: {} }, "Not found"],
    [{}, "Apple request failed"]
  ])("is said in full: %j", async (error, message) => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ errors: [error] }), { status: 422 }));
    const client = createAppStoreConnectClient({ auth: { keyId: "K", issuerId: "I", privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }) as string } });
    await expect(client.get("/v1/apps")).rejects.toMatchObject({ message });
    vi.unstubAllGlobals();
  });
});

describe("nextVersion", () => {
  it.each([
    ["1.0", [], "1.0"],
    ["1.1", [["1.0", "READY_FOR_SALE"]], "1.1"],
    ["1.1", [["1.1", "READY_FOR_SALE"]], "1.1.1"],
    ["1.1", [["1.1.1", "READY_FOR_SALE"], ["1.1", "REPLACED_WITH_NEW_VERSION"]], "1.1.2"],
    ["1.1", [["1.1", "READY_FOR_SALE"], ["1.1.1", "WAITING_FOR_REVIEW"]], "1.1.2"],
    ["1.1", [["1.1", "READY_FOR_SALE"], ["1.1.1", "IN_REVIEW"]], "1.1.2"],
    ["2", [["2", "READY_FOR_SALE"]], "2.0.1"],
    ["1.9", [["1.10", "READY_FOR_SALE"]], "1.10.1"]
  ] as const)("%s after %j is %s", (project, versions, expected) => {
    expect(nextVersion(project, versions.map(([version, state]) => ({ version, state })))).toBe(expected);
  });

  it("compares by number, not by letter", () => {
    expect(compareVersions("1.2", "1.2.0")).toBe(0);
    expect(compareVersions("1.2.1", "1.2")).toBeGreaterThan(0);
  });
});

describe("the store commands", () => {
  const cliWith = (dependencies: Parameters<typeof createCli>[1]) => {
    const out: string[] = [];
    const cli = createCli({ stdout: (chunk) => out.push(chunk), stderr: (chunk) => out.push(chunk) }, dependencies);
    return { run: async (...argv: string[]) => ({ code: await cli(argv), text: out.splice(0).join("") }) };
  };

  it("passes the flags on, and says what happened", async () => {
    const release = vi.fn(async () => ({ state: "under-review" as const, summary: "Left alone." }));
    const cli = cliWith({ releaseToAppStore: release });
    await expect(cli.run("store", "release", "--bundle-id", "app.example", "--config", "c")).resolves.toEqual({ code: 0, text: "Left alone.\n" });
    expect(release).toHaveBeenLastCalledWith({ configPath: "c", baseUrl: undefined, bundleId: "app.example", platform: "IOS", first: false, rejectionHandled: false, replaceWaiting: false });
    const directory = await mkdtemp(join(tmpdir(), "adk-listing-"));
    const listing = join(directory, "listing.json");
    await writeFile(listing, JSON.stringify({ version: { versionString: "1.1", whatsNew: "New", phasedRelease: true }, localizations: { "en-US": { whatsNew: "English" } } }));
    const json = await cli.run("store", "release", "--bundle-id", "app.example", "--platform", "MAC_OS", "--first", "--builds", "10,20", "--rejection-handled", "--replace-waiting", "--listing", listing, "--json");
    expect(JSON.parse(json.text)).toEqual({ ok: true, result: { state: "under-review", summary: "Left alone." } });
    expect(release).toHaveBeenLastCalledWith(expect.objectContaining({ platform: "MAC_OS", first: true, builds: ["10", "20"], rejectionHandled: true, replaceWaiting: true, whatsNew: "New", whatsNewFor: "1.1", whatsNewByLanguage: { "en-US": "English" }, phasedRelease: true }));
    const notes = join(directory, "notes.txt");
    await writeFile(notes, "1. The recording\n");
    await cli.run("store", "release", "--bundle-id", "app.example", "--review-notes", notes);
    expect(release).toHaveBeenLastCalledWith(expect.objectContaining({ reviewNotes: "1. The recording" }));
    await writeFile(join(directory, "20.json"), JSON.stringify({ version: { whatsNew: "Build 20's own" } }));
    await cli.run("store", "release", "--bundle-id", "app.example", "--build-listings", directory);
    const { listingOf } = (release.mock.lastCall as unknown as [{ listingOf: (build: string) => unknown }])[0];
    expect(listingOf("20")).toMatchObject({ whatsNew: "Build 20's own" });
    expect(listingOf("10")).toBeUndefined();
    await writeFile(join(directory, "20.xcprivacy"), "<plist/>");
    await cli.run("store", "release", "--bundle-id", "app.example", "--privacy-manifests", directory);
    const { privacyManifestsOf } = (release.mock.lastCall as unknown as [{ privacyManifestsOf: (build: string) => string }])[0];
    expect(privacyManifestsOf("20")).toBe("<plist/>");
    await rm(directory, { recursive: true });
  });

  it("prints the next version alone, so a build script can use it", async () => {
    const cli = cliWith({ readNextVersion: async () => "1.1.1" });
    await expect(cli.run("store", "next-version", "--bundle-id", "app.example", "--project", "1.1")).resolves.toEqual({ code: 0, text: "1.1.1\n" });
  });

  it("reports a failed call", async () => {
    const cli = cliWith({ readNextVersion: async () => { throw new Error("Apple did not answer"); } });
    await expect(cli.run("store", "next-version", "--bundle-id", "app.example", "--project", "1.1")).resolves.toMatchObject({ code: 5, text: expect.stringContaining("Apple did not answer") });
  });

  it("reads the key from the config file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "adk-release-"));
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const keyPath = join(directory, "key.p8");
    const configPath = join(directory, "config.json");
    await writeFile(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    await writeFile(configPath, JSON.stringify({ keyId: "KEY", issuerId: "ISSUER", privateKeyPath: keyPath }), { mode: 0o600 });
    const fetch = vi.fn(async (url: string | URL | Request) => new Response(JSON.stringify(String(url).includes("/v1/apps?") ? { data: [{ id: "APP", attributes: { bundleId: "app.example" } }] } : { data: [] })));
    vi.stubGlobal("fetch", fetch);
    await expect(releaseToAppStoreFromConfig({ configPath, bundleId: "app.example", platform: "IOS" })).resolves.toMatchObject({ state: "not-approved-yet" });
    await expect(readNextVersionFromConfig({ configPath, bundleId: "app.example", project: "1.0" })).resolves.toBe("1.0");
    const cli = cliWith({});
    const common = ["--bundle-id", "app.example", "--config", configPath];
    await expect(cli.run("store", "release", ...common)).resolves.toMatchObject({ code: 0, text: expect.stringContaining("has not approved a version") });
    await expect(cli.run("store", "next-version", ...common, "--project", "1.0")).resolves.toEqual({ code: 0, text: "1.0\n" });
    vi.unstubAllGlobals();
    await rm(directory, { recursive: true });
  });
});
