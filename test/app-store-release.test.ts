import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { compareVersions, DEFAULT_WHATS_NEW, nextVersion, readNextVersionFromConfig, releaseToAppStore, releaseToAppStoreFromConfig } from "../src/app-store-release.js";
import { AppStoreConnectError, type AppStoreConnectClient } from "../src/asc.js";
import { createCli } from "./why-shim.ts";

type Row = Record<string, unknown>;
interface Store {
  versions: { id: string; version: string; state: string; build?: string }[];
  builds?: { id: string; number: string; version?: string; uploaded: string }[];
  submissions?: { id: string; state: string; submittedDate?: string; items?: { id: string; version?: string; state?: string }[] }[];
  /** What a cancelled version becomes, and after how many reads. */
  cancel?: { state: string; reads?: number; error?: Error };
  words?: string | null;
}

/** A made-up App Store Connect that keeps state, so a test sees what the whole run leaves behind. */
function fakeStore(store: Store) {
  const writes: string[] = [];
  const bodies: Row[] = [];
  let pendingReads = -1;
  const get: AppStoreConnectClient["get"] = async (path, query = {}) => {
    if (path === "/v1/apps") return { data: [{ id: "APP", attributes: { bundleId: "app.example" } }] };
    if (path === "/v1/apps/APP/appStoreVersions") {
      if (pendingReads === 0) for (const version of store.versions) if (version.state.startsWith("WAITING")) version.state = store.cancel!.state;
      if (pendingReads >= 0) pendingReads -= 1;
      return { data: store.versions.map(({ id, version, state }) => ({ id, attributes: { versionString: version, appStoreState: state } })) };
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
    if (path.endsWith("/appStoreVersionLocalizations")) return { data: [{ id: "L1", attributes: { whatsNew: store.words ?? null } }] };
    if (path === "/v1/reviewSubmissions") {
      return { data: (store.submissions ?? []).filter(({ state }) => query["filter[state]"]!.split(",").includes(state)).map(({ id, submittedDate }) => ({ id, attributes: { submittedDate } })) };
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

const refused = (status: number) => new AppStoreConnectError({ status, code: "refused", message: `refused ${status}`, retryable: false });
const sleep = async () => undefined;
const run = (fake: { client: AppStoreConnectClient }, extra: Partial<Parameters<typeof releaseToAppStore>[1]> = {}) =>
  releaseToAppStore(fake.client, { bundleId: "app.example", platform: "IOS", sleep, ...extra });
const live = { id: "V1", version: "1.0", state: "READY_FOR_SALE", build: "B1" };
const newer = { id: "B2", number: "20", version: "1.0.1", uploaded: "2026-12-22T10:00:00Z" };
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

  it("keeps What's New someone already wrote, and prefers the text it is given", async () => {
    const store = (): Store => ({ versions: [live, { id: "V2", version: "1.0.1", state: "PREPARE_FOR_SUBMISSION" }], builds: [newer], words: "Written by hand" });
    const kept = fakeStore(store());
    await run(kept);
    expect(kept.bodies[1]).toMatchObject({ attributes: { whatsNew: "Written by hand" } });
    const given = fakeStore(store());
    await run(given, { whatsNew: "Given" });
    expect(given.bodies[1]).toMatchObject({ attributes: { whatsNew: "Given" } });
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

  it("replaces a waiting build with a newer one", async () => {
    const fake = fakeStore({
      versions: [live, { id: "V2", version: "1.0.1", state: "WAITING_FOR_REVIEW", build: "B0" }], builds: [newer],
      submissions: [{ id: "S1", state: "WAITING_FOR_REVIEW" }], cancel: { state: "DEVELOPER_REJECTED", reads: 2 }
    });
    await expect(run(fake)).resolves.toMatchObject({ state: "submitted", build: "20" });
    expect(fake.writes[0]).toBe("PATCH /v1/reviewSubmissions/S1");
    expect(fake.writes).not.toContain("POST /v1/appStoreVersions");
  });

  it("leaves the version alone when the newest build is already waiting", async () => {
    const fake = fakeStore({ versions: [live, { id: "V2", version: "1.0.1", state: "WAITING_FOR_REVIEW", build: "B2" }], builds: [newer] });
    await expect(run(fake)).resolves.toMatchObject({ state: "waiting", build: "20" });
    expect(fake.writes).toEqual([]);
  });

  it("leaves a version under review alone, also when the review starts while it is being taken back", async () => {
    const reviewing = fakeStore({ versions: [live, { id: "V2", version: "1.0.1", state: "IN_REVIEW" }], builds: [newer] });
    await expect(run(reviewing)).resolves.toMatchObject({ state: "under-review", version: "1.0.1" });
    expect(reviewing.writes).toEqual([]);
    const raced = fakeStore({
      versions: [live, { id: "V2", version: "1.0.1", state: "WAITING_FOR_REVIEW", build: "B0" }], builds: [newer],
      submissions: [{ id: "S1", state: "WAITING_FOR_REVIEW" }], cancel: { state: "IN_REVIEW", error: refused(409) }
    });
    await expect(run(raced)).resolves.toMatchObject({ state: "under-review" });
    expect(raced.writes).toEqual(["PATCH /v1/reviewSubmissions/S1"]);
  });

  it("says so when Apple refuses to take a version back, or never does", async () => {
    const store = (cancel: Store["cancel"]): Store => ({
      versions: [live, { id: "V2", version: "1.0.1", state: "WAITING_FOR_REVIEW", build: "B0" }], builds: [newer], submissions: [{ id: "S1", state: "WAITING_FOR_REVIEW" }], ...(cancel ? { cancel } : {})
    });
    await expect(run(fakeStore(store({ state: "", error: refused(403) })))).rejects.toThrow("refused 403");
    await expect(run(fakeStore(store({ state: "DEVELOPER_REJECTED", reads: 99 })))).rejects.toThrow(/within 5 minutes/);
  });

  it("waits between reads by itself", async () => {
    vi.useFakeTimers();
    const fake = fakeStore({
      versions: [live, { id: "V2", version: "1.0.1", state: "WAITING_FOR_REVIEW", build: "B0" }], builds: [newer],
      submissions: [{ id: "S1", state: "WAITING_FOR_REVIEW" }], cancel: { state: "DEVELOPER_REJECTED", reads: 1 }
    });
    const done = releaseToAppStore(fake.client, { bundleId: "app.example", platform: "IOS" });
    await vi.runAllTimersAsync();
    vi.useRealTimers();
    await expect(done).resolves.toMatchObject({ state: "submitted" });
  });

  it("stops at a rejection, then submits again once it was handled", async () => {
    const store = (submittedDate?: string): Store => ({
      versions: [live, { id: "V2", version: "1.0.1", state: "REJECTED", build: "B0" }], builds: [newer],
      submissions: [{ id: "S1", state: "UNRESOLVED_ISSUES", ...(submittedDate ? { submittedDate } : {}), items: [{ id: "I1", version: "V2", state: "REJECTED" }] }]
    });
    const held = fakeStore(store("2026-12-21T00:00:00Z"));
    await expect(run(held)).resolves.toMatchObject({ state: "rejected", version: "1.0.1", submittedDate: "2026-12-21T00:00:00Z" });
    expect(held.writes).toEqual([]);
    expect(await run(fakeStore(store()))).not.toHaveProperty("submittedDate");
    const handled = fakeStore(store());
    await expect(run(handled, { rejectionHandled: true })).resolves.toMatchObject({ state: "submitted" });
    expect(handled.writes.slice(-2)).toEqual(["PATCH /v1/reviewSubmissionItems/I1", "PATCH /v1/reviewSubmissions/S1"]);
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

  it("does nothing with no build, or when the newest is already live", async () => {
    await expect(run(fakeStore({ versions: [live] }))).resolves.toMatchObject({ state: "up-to-date" });
    await expect(run(fakeStore({ versions: [live], builds: [older] }))).resolves.toMatchObject({ state: "up-to-date", build: "10" });
  });

  it("asks for a new build when the newest carries a number Apple has closed", async () => {
    const same = { ...newer, version: "1.0" };
    for (const versions of [[live], [{ ...live, build: "bad" }]]) {
      await expect(run(fakeStore({ versions, builds: [same] }))).resolves.toMatchObject({ state: "needs-build", build: "20" });
    }
    await expect(run(fakeStore({ versions: [live], builds: [{ id: "B3", number: "30", uploaded: newer.uploaded }] }))).resolves.toMatchObject({ state: "needs-build" });
  });

  it("reads a rejection with no submission, and an answer that is not a body", async () => {
    await expect(run(fakeStore({ versions: [live, { id: "V2", version: "1.0.1", state: "REJECTED" }], builds: [newer] }))).resolves.toMatchObject({ state: "rejected" });
    await expect(run({ client: { get: async () => "not a body", request: async () => ({}) } })).rejects.toThrow(/No App Store Connect app/);
  });

  it("names an unknown bundle id", async () => {
    await expect(run(fakeStore({ versions: [] }), { bundleId: "app.other" })).rejects.toThrow("No App Store Connect app has bundle ID app.other");
  });
});

describe("nextVersion", () => {
  it.each([
    ["1.0", [], "1.0"],
    ["1.1", [["1.0", "READY_FOR_SALE"]], "1.1"],
    ["1.1", [["1.1", "READY_FOR_SALE"]], "1.1.1"],
    ["1.1", [["1.1.1", "READY_FOR_SALE"], ["1.1", "REPLACED_WITH_NEW_VERSION"]], "1.1.2"],
    ["1.1", [["1.1", "READY_FOR_SALE"], ["1.1.1", "WAITING_FOR_REVIEW"]], "1.1.1"],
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
    const release = vi.fn(async () => ({ state: "waiting" as const, summary: "Already waiting." }));
    const cli = cliWith({ releaseToAppStore: release });
    await expect(cli.run("store", "release", "--bundle-id", "app.example", "--config", "c")).resolves.toEqual({ code: 0, text: "Already waiting.\n" });
    expect(release).toHaveBeenLastCalledWith({ configPath: "c", baseUrl: undefined, bundleId: "app.example", platform: "IOS", first: false, rejectionHandled: false });
    const json = await cli.run("store", "release", "--bundle-id", "app.example", "--platform", "MAC_OS", "--first", "--rejection-handled", "--whats-new", "New", "--json");
    expect(JSON.parse(json.text)).toEqual({ ok: true, result: { state: "waiting", summary: "Already waiting." } });
    expect(release).toHaveBeenLastCalledWith(expect.objectContaining({ platform: "MAC_OS", first: true, rejectionHandled: true, whatsNew: "New" }));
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
