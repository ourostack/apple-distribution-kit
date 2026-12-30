import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccessError, addTester, enableCapability } from "../src/app-access.js";
import { AppStoreConnectError, type AppStoreConnectClient, type AppStoreConnectRequest } from "../src/asc.js";
import { createCli } from "../src/cli-core.js";

const refusal = (status: number, message: string) => new AppStoreConnectError({ status, code: "x", message, retryable: false });

/** Apple with one app and its widget, whose id Apple's filter returns first, as it does for Poopalz. */
function fakeApple(options: { on?: string[]; checkFails?: boolean; answer?: (request: AppStoreConnectRequest) => void; lists?: boolean } = {}) {
  const on = [...(options.on ?? ["IN_APP_PURCHASE"])];
  const sent: AppStoreConnectRequest[] = [];
  const client: AppStoreConnectClient = {
    get: async (path) => {
      if (path === "/v1/bundleIds") {
        return { data: [{ id: "WIDGET", attributes: { identifier: "app.example.widget" } }, { id: "BUNDLE", attributes: { identifier: "app.example" } }] };
      }
      expect(path).toBe("/v1/bundleIds/BUNDLE/bundleIdCapabilities");
      if (options.checkFails && sent.length > 0) throw refusal(500, "Down");
      return { data: on.map((capabilityType) => ({ id: `BUNDLE_${capabilityType}`, attributes: { capabilityType, settings: null } })) };
    },
    request: async (request) => {
      sent.push(request);
      options.answer?.(request);
      const { data } = request.body as { data: { attributes: { capabilityType: string } } };
      if (options.lists !== false) on.push(data.attributes.capabilityType);
      return { data: {} };
    }
  };
  return { client, sent };
}

describe("enableCapability", () => {
  it("previews without changing anything, then turns it on for the app and not its widget", async () => {
    const apple = fakeApple();
    const input = { bundleId: "app.example", capability: "PUSH_NOTIFICATIONS" as const };
    const planned = await enableCapability(apple.client, { ...input, dryRun: true });
    expect(planned).toMatchObject({ state: "planned", confirmed: false });
    expect(planned.summary).toMatch(/^Would turn on PUSH_NOTIFICATIONS for app\.example\. .*profiles.*invalid.*push key.*Nothing was changed\.$/);
    expect(apple.sent).toEqual([]);

    await expect(enableCapability(apple.client, input)).resolves.toMatchObject({ state: "done", confirmed: true, summary: expect.stringMatching(/^Turned on PUSH_NOTIFICATIONS for app\.example\./) });
    expect(apple.sent).toEqual([
      {
        method: "POST",
        path: "/v1/bundleIdCapabilities",
        body: { data: { type: "bundleIdCapabilities", attributes: { capabilityType: "PUSH_NOTIFICATIONS" }, relationships: { bundleId: { data: { type: "bundleIds", id: "BUNDLE" } } } } }
      }
    ]);

    await expect(enableCapability(apple.client, input)).resolves.toMatchObject({ state: "already", confirmed: true, summary: expect.stringContaining("push key") });
    expect(apple.sent).toHaveLength(1);
  });

  it("sends the setting Apple needs for Sign in with Apple, and says which", async () => {
    const apple = fakeApple();
    const result = await enableCapability(apple.client, { bundleId: "app.example", capability: "APPLE_ID_AUTH" });
    expect(result.summary).toMatch(/^Turned on APPLE_ID_AUTH for app\.example with PRIMARY_APP_CONSENT\./);
    expect(apple.sent[0]!.body).toMatchObject({ data: { attributes: { settings: [{ key: "APPLE_ID_AUTH_APP_CONSENT", options: [{ key: "PRIMARY_APP_CONSENT" }] }] } } });
  });

  it("refuses an app that isn't there", async () => {
    await expect(enableCapability(fakeApple().client, { bundleId: "app.exam", capability: "MAPS" })).rejects.toThrow("No bundle id app.exam is registered");
  });

  it("says when Apple took the change but doesn't show it, refused it, or its answer was lost", async () => {
    const input = { bundleId: "app.example", capability: "MAPS" as const };
    await expect(enableCapability(fakeApple({ lists: false }).client, input)).resolves.toMatchObject({ state: "done", confirmed: false, summary: expect.stringContaining("doesn't confirm it yet") });
    await expect(enableCapability(fakeApple({ checkFails: true }).client, input)).resolves.toMatchObject({ state: "done", confirmed: false });
    await expect(enableCapability(fakeApple({ answer: () => { throw refusal(403, "Not allowed."); } }).client, input)).rejects.toMatchObject({ code: "apple_refused", message: "Not allowed." });
    await expect(enableCapability(fakeApple({ answer: () => { throw refusal(502, "Bad gateway"); } }).client, input)).rejects.toThrow("Bad gateway. It may have gone through.");
    await expect(enableCapability(fakeApple({ answer: () => { throw new TypeError("fetch failed"); } }).client, input)).rejects.toThrow("fetch failed. It may have gone through.");
  });
});

/** Apple with one app, an internal and an external group, and the testers it knows by address. */
function fakeTestFlight(options: { groups?: string[]; testers?: Record<string, string[]>; hidden?: boolean; state?: string; refuseInvite?: AppStoreConnectError; refuse?: AppStoreConnectError } = {}) {
  const testers = new Map(Object.entries(options.testers ?? {}));
  const sent: AppStoreConnectRequest[] = [];
  const client: AppStoreConnectClient = {
    get: async (path, query = {}) => {
      if (path === "/v1/apps") return { data: [{ id: "APP", attributes: { bundleId: "app.example" } }] };
      if (path === "/v1/apps/APP/betaGroups") {
        return { data: (options.groups ?? ["Team", "Pals"]).map((name) => ({ id: name.toUpperCase(), attributes: { name, isInternalGroup: name === "Team" } })) };
      }
      expect(path).toBe("/v1/betaTesters");
      const group = query["filter[betaGroups]"];
      if (options.hidden && group) return { data: [] };
      return { data: [...testers].filter(([email, groups]) => email === query["filter[email]"]!.toLowerCase() && (!group || groups.includes(group))).map(([email]) => ({ id: `ID-${email}`, attributes: { email, state: options.state ?? "INVITED" } })) };
    },
    request: async (request) => {
      sent.push(request);
      if (options.refuse) throw options.refuse;
      if (request.path === "/v1/betaTesterInvitations") {
        if (options.refuseInvite) throw options.refuseInvite;
        return { ok: true };
      }
      const { data } = request.body as { data: { attributes: { email: string }; relationships: { betaGroups: { data: { id: string }[] } } } & { id: string }[] };
      if (request.path === "/v1/betaTesters") {
        if (testers.has(data.attributes.email)) throw refusal(409, "Tester exists");
        testers.set(data.attributes.email, [data.relationships.betaGroups.data[0]!.id]);
      } else {
        testers.get(data[0]!.id.slice(3))!.push(request.path.split("/")[3]!);
      }
      return { ok: true };
    }
  };
  return { client, sent };
}

describe("addTester", () => {
  const riley = { bundleId: "app.example", email: "riley@example.com", group: "Pals" };
  const invitation = {
    method: "POST",
    path: "/v1/betaTesterInvitations",
    body: { data: { type: "betaTesterInvitations", relationships: { betaTester: { data: { type: "betaTesters", id: "ID-riley@example.com" } }, app: { data: { type: "apps", id: "APP" } } } } }
  };

  it("previews without changing anything, then adds the person once", async () => {
    const apple = fakeTestFlight();
    const planned = await addTester(apple.client, { ...riley, dryRun: true });
    expect(planned).toMatchObject({ state: "planned", summary: expect.stringMatching(/^Would add riley@example\.com to the external TestFlight group "Pals" of app\.example\. .*Nothing was changed\.$/) });
    expect(apple.sent).toEqual([]);
    await expect(addTester(apple.client, riley)).resolves.toMatchObject({ state: "done", confirmed: true, ready: false, summary: expect.stringContaining("Invite sent, not ready") });
    expect(apple.sent).toEqual([
      { method: "POST", path: "/v1/betaTesters", body: { data: { type: "betaTesters", attributes: { email: "riley@example.com" }, relationships: { betaGroups: { data: [{ type: "betaGroups", id: "PALS" }] } } } } },
      invitation
    ]);
    await expect(addTester(apple.client, { ...riley, email: "Riley@Example.com" })).resolves.toMatchObject({ state: "done", ready: false });
    expect(apple.sent.slice(2)).toEqual([invitation]);
  });

  it("says ready only when Apple shows they have the app, and then sends nothing", async () => {
    const testers = { "riley@example.com": ["PALS"] };
    for (const state of ["ACCEPTED", "INSTALLED"]) {
      const apple = fakeTestFlight({ testers, state });
      await expect(addTester(apple.client, riley)).resolves.toMatchObject({ state: "already", ready: true });
      expect(apple.sent).toEqual([]);
      const joining = fakeTestFlight({ testers: { "riley@example.com": ["ELSEWHERE"] }, state });
      await expect(addTester(joining.client, riley)).resolves.toMatchObject({ state: "done", ready: true, summary: expect.stringContaining("Ready: they have the app") });
      expect(joining.sent).not.toContainEqual(invitation);
    }
    const waiting = fakeTestFlight({ testers });
    await expect(addTester(waiting.client, { ...riley, dryRun: true })).resolves.toMatchObject({ state: "planned", ready: false });
    expect(waiting.sent).toEqual([]);
    const unlisted = fakeTestFlight({ hidden: true });
    await expect(addTester(unlisted.client, riley)).resolves.toMatchObject({ confirmed: false, ready: false, summary: expect.stringContaining("no invitation was sent yet") });
    const refused = fakeTestFlight({ testers, refuseInvite: refusal(409, "No build to test") });
    await expect(addTester(refused.client, riley)).resolves.toMatchObject({ ready: false, summary: expect.stringContaining("the invitation wasn't confirmed. No build to test.") });
  });

  it("puts a tester Apple already has from another app into the group", async () => {
    const apple = fakeTestFlight({ testers: { "riley@example.com": ["ELSEWHERE"] } });
    await expect(addTester(apple.client, riley)).resolves.toMatchObject({ state: "done", confirmed: true });
    expect(apple.sent[1]).toEqual({ method: "POST", path: "/v1/betaGroups/PALS/relationships/betaTesters", body: { data: [{ type: "betaTesters", id: "ID-riley@example.com" }] } });
  });

  it("explains an internal group's refusal, and leaves an external one's as Apple said it", async () => {
    const team = { ...riley, group: "Team" };
    const refuse = refusal(409, "Tester(s) cannot be assigned");
    await expect(addTester(fakeTestFlight().client, { ...team, dryRun: true })).resolves.toMatchObject({ summary: expect.stringContaining("Only people who are users") });
    await expect(addTester(fakeTestFlight({ refuse }).client, team)).rejects.toThrow("Tester(s) cannot be assigned. Only people who are users of this App Store Connect account can join an internal group.");
    await expect(addTester(fakeTestFlight({ refuse }).client, riley)).rejects.toThrow(/^Tester\(s\) cannot be assigned\.$/);
    await expect(addTester(fakeTestFlight({ refuse: refusal(403, "Not allowed") }).client, team)).rejects.toThrow(/^Not allowed\.$/);
  });

  it("refuses a wrong address, app or group before it changes anything, and names the groups there are", async () => {
    const apple = fakeTestFlight();
    await expect(addTester(apple.client, { ...riley, email: "riley" })).rejects.toThrow("riley is not an email address");
    await expect(addTester(apple.client, { ...riley, bundleId: "app.other" })).rejects.toThrow("no app with the bundle id app.other");
    await expect(addTester(apple.client, { ...riley, group: "Friends" })).rejects.toThrow('no TestFlight group named "Friends". It has "Team", "Pals".');
    await expect(addTester(fakeTestFlight({ groups: [] }).client, riley)).rejects.toThrow("It has no groups yet");
    expect(apple.sent).toEqual([]);
  });
});

describe("the commands", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("read Apple with the configured key for a preview, and send no change", async () => {
    const directory = await mkdtemp(join(tmpdir(), "adk-access-"));
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const key = join(directory, "key.p8");
    const config = join(directory, "config.json");
    await writeFile(key, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    await writeFile(config, JSON.stringify({ keyId: "KEY", issuerId: "ISSUER", privateKeyPath: key }), { mode: 0o600 });
    const answers: Record<string, unknown> = {
      "/v1/bundleIds": [{ id: "BUNDLE", attributes: { identifier: "app.example" } }],
      "/v1/apps": [{ id: "APP", attributes: { bundleId: "app.example" } }],
      "/v1/apps/APP/betaGroups": [{ id: "PALS", attributes: { name: "Pals", isInternalGroup: false } }]
    };
    const fetch = vi.fn(async (url: URL, _init: RequestInit) => new Response(JSON.stringify({ data: answers[url.pathname] ?? [] })));
    vi.stubGlobal("fetch", fetch);
    const out: string[] = [];
    const cli = createCli({ stdout: (chunk) => out.push(chunk), stderr: (chunk) => out.push(chunk) });
    const common = ["--bundle-id", "app.example", "--config", config, "--dry-run"];

    await expect(cli(["signing", "enable-capability", ...common, "--capability", "MAPS"])).resolves.toBe(0);
    expect(out.splice(0).join("")).toMatch(/^Would turn on MAPS for app\.example\./);
    await expect(cli(["testflight", "add-tester", ...common, "--email", "riley@example.com", "--group", "Pals", "--json"])).resolves.toBe(0);
    expect(JSON.parse(out.splice(0).join(""))).toMatchObject({ ok: true, result: { state: "planned", confirmed: false } });
    await expect(cli(["signing", "enable-capability", ...common.slice(0, 4), "--capability=MAPS", "--dry-run=true"])).resolves.toBe(0);
    expect(out.splice(0).join("")).toMatch(/^Would turn on MAPS/);
    expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(fetch.mock.calls.map(() => "GET"));

    await expect(cli(["signing", "enable-capability", ...common, "--capability", "PUSH"])).resolves.not.toBe(0);
    expect(out.join("")).toContain("PUSH_NOTIFICATIONS");
    await rm(directory, { recursive: true });
  });

  it("exit with what the caller can fix: a wrong value, or Apple's refusal", async () => {
    const run = async (code: "invalid_value" | "apple_refused") => {
      const cli = createCli({ stdout: () => undefined, stderr: () => undefined }, { addTester: async () => { throw new AccessError(code, "No."); } });
      return cli(["testflight", "add-tester", "--bundle-id", "app.example", "--email", "riley@example.com", "--group", "Pals"]);
    };
    await expect(run("invalid_value")).resolves.toBe(3);
    await expect(run("apple_refused")).resolves.toBe(1);
  });

  it("take --flag=false as the flag left out", async () => {
    const addTester = vi.fn(async () => ({ state: "done" as const, summary: "Added.", confirmed: true, ready: false }));
    const cli = createCli({ stdout: () => undefined, stderr: () => undefined }, { addTester });
    await expect(cli(["testflight", "add-tester", "--bundle-id=app.example", "--email=riley@example.com", "--group=Pals", "--dry-run=false"])).resolves.toBe(0);
    expect(addTester).toHaveBeenCalledWith(expect.objectContaining({ bundleId: "app.example", group: "Pals", dryRun: false }));
  });
});
