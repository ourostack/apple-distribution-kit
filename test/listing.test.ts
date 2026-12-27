import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listingWords, previewListing, releaseToAppStore } from "../src/app-store-release.js";
import type { AppStoreConnectClient } from "../src/asc.js";
import { createCli } from "../src/cli-core.js";

type Row = Record<string, unknown>;
interface Shot { id: string; fileName: string; checksum: string; state: string }

/** A 96x48 picture with one bright cell, so no two of them look alike. */
function picture(cell: number, colorType: 2 | 6 = 2): Buffer {
  const png = new PNG({ width: 96, height: 48 });
  for (let at = 0; at < 96 * 48; at += 1) {
    const lit = Math.floor((at % 96) / 24) + 4 * Math.floor(at / (96 * 24)) === cell;
    png.data.set([lit ? 255 : 0, lit ? 40 * cell : 0, 0, 255], at * 4);
  }
  return PNG.sync.write(png, { colorType });
}
const sum = (png: Buffer) => createHash("md5").update(png).digest("hex");
const shot = (id: string, png: Buffer, state = "COMPLETE"): Shot => ({ id, fileName: `${id}.png`, checksum: sum(png), state });
const [one, two, three] = [picture(0), picture(3), picture(5)];

/** A made-up App Store Connect that keeps an app's page, so a test sees the page that a run leaves behind. */
function appStore(start: { state?: string; info?: string | null; category?: string | null; review?: Row | null; sets?: Record<string, Shot[]>; languages?: string[]; work?: (reads: number) => string; uploads?: (attempt: number) => number | Error; loses?: boolean; lingers?: boolean; stops?: (method: string, type: string) => boolean; refuses?: (type: string, attributes: Row) => string | undefined } = {}) {
  const page = {
    version: { copyright: "2025 A" } as Row,
    words: Object.fromEntries((start.languages ?? ["en-US"]).map((locale) => [locale, { locale, description: "Old", keywords: "a,b", promotionalText: "Same" } as Row])),
    app: { locale: "en-US", name: "App", subtitle: "Old subtitle" } as Row,
    rating: { gambling: false } as Row, rights: "NONE", category: ["FOOD", start.category ?? null] as unknown[],
    review: (start.review === undefined ? { notes: "Old notes", demoAccountRequired: true } : start.review) as Row | null,
    sets: { ...start.sets } as Record<string, Shot[]>, submitted: false
  };
  const writes: string[] = [];
  let reads = 0;
  let made = 0;
  const lingering: Shot[] = [];
  let attempts = 0;
  const versions = () => [{ id: "V1", attributes: { versionString: "1.0", appStoreState: "READY_FOR_SALE" } },
    ...(start.state ? [{ id: "V2", attributes: { versionString: "1.1", appStoreState: start.state } }] : [])];
  const get: AppStoreConnectClient["get"] = async (path, query = {}) => {
    const sets = Object.entries(page.sets).map(([type]) => ({ id: type, attributes: { screenshotDisplayType: type } }));
    if (path === "/v1/apps") return { data: [{ id: "APP", attributes: { bundleId: "app.example", primaryLocale: "en-US", contentRightsDeclaration: page.rights } }] };
    if (path === "/v1/betaGroups" || path === "/v1/reviewSubmissions") return { data: [] };
    if (path === "/v1/apps/APP/appStoreVersions") return { data: query["filter[platform]"] === "MAC_OS" ? [] : versions() };
    if (path === "/v1/builds") return { data: [{ id: "B2", attributes: { version: "20", uploadedDate: "2026-12-22T10:00:00Z" }, relationships: { preReleaseVersion: { data: { id: "T" } } } }], included: [{ id: "T", attributes: { version: "1.1" } }] };
    if (path.endsWith("/build")) return { data: null };
    if (path.endsWith("/appStoreVersionLocalizations")) return { data: Object.entries(page.words).map(([id, attributes]) => ({ id, attributes })) };
    if (path.endsWith("/appStoreReviewDetail")) {
      // Apple never shows the demo password again.
      const { demoAccountPassword: _hidden, ...shown } = page.review ?? {};
      return { data: page.review && { id: "DETAIL", attributes: shown } };
    }
    if (/^\/v1\/appStoreVersions\/\w+$/.test(path)) return { data: { id: "V", attributes: page.version } };
    if (path.endsWith("/appInfos")) return { data: start.info === null ? [] : [{ id: "LIVE", attributes: { state: "READY_FOR_DISTRIBUTION" } }, { id: "INFO", attributes: { state: start.info ?? "PREPARE_FOR_SUBMISSION" } }] };
    if (path.endsWith("/appInfoLocalizations")) return { data: [{ id: "NAMES", attributes: page.app }] };
    if (path.endsWith("Category")) { const id = page.category[path.endsWith("primaryCategory") ? 0 : 1]; return { data: id ? { id } : null }; }
    if (path.endsWith("/ageRatingDeclaration")) return { data: { id: "RATING", attributes: page.rating } };
    if (path.endsWith("/appScreenshotSets")) return { data: sets };
    const set = /^\/v1\/appScreenshotSets\/(\w+)\/appScreenshots$/.exec(path)![1]!;
    reads += 1;
    return { data: [...page.sets[set]!, ...lingering.splice(0)].map(({ id, fileName, checksum, state }) => ({ id, attributes: {
      fileName, sourceFileChecksum: checksum, assetDeliveryState: { state: id.startsWith("NEW") ? start.work?.(reads) ?? state : state, errors: state === "FAILED" ? [{ code: "BAD_SIZE" }, { description: "Too dark" }] : undefined }
    } })) };
  };
  const request: AppStoreConnectClient["request"] = async ({ method, path, body }) => {
    writes.push(`${method} ${path}`);
    const { attributes = {}, relationships = {}, id } = (body as { data: { attributes?: Row; relationships?: Row; id?: string } } | undefined)?.data ?? {};
    const [, , type, at] = path.split("/") as [string, string, string, string];
    const related = (name: string) => (relationships[name] as { data: { id: string } | null }).data?.id;
    if (start.stops?.(method, type)) throw new Error("Apple is down");
    if (method === "DELETE" && start.lingers) lingering.push(...Object.values(page.sets).flat().filter((held) => held.id === at));
    if (method === "DELETE") for (const set of Object.keys(page.sets)) page.sets[set] = page.sets[set]!.filter((held) => held.id !== at);
    if (method === "PATCH" && start.refuses?.(type, attributes)) throw new Error(start.refuses(type, attributes));
    if (method === "PATCH") {
      if (type === "appStoreVersionLocalizations") Object.assign(page.words[at]!, attributes);
      if (type === "appStoreVersions") Object.assign(page.version, attributes);
      if (type === "appInfoLocalizations") Object.assign(page.app, attributes);
      if (type === "appStoreReviewDetails") Object.assign(page.review!, attributes);
      if (type === "ageRatingDeclarations") Object.assign(page.rating, attributes);
      if (type === "apps") page.rights = String(attributes.contentRightsDeclaration);
      if (type === "appInfos") page.category = [related("primaryCategory"), relationships.secondaryCategory ? related("secondaryCategory") : page.category[1]];
      if (type === "appScreenshots") for (const held of Object.values(page.sets).flat()) if (held.id === id) Object.assign(held, { checksum: attributes.sourceFileChecksum, state: "COMPLETE" });
      if (attributes.submitted) page.submitted = true;
    }
    if (method === "POST" && type === "appStoreReviewDetails") page.review = attributes;
    if (method === "POST" && type === "appScreenshotSets") { page.sets[String(attributes.screenshotDisplayType)] = []; return { data: { id: attributes.screenshotDisplayType } }; }
    if (method === "POST" && type === "appScreenshots") {
      made += 1;
      if (page.sets[related("appScreenshotSet")!]!.length >= 10) throw new Error("Apple takes 10");
      if (!start.loses) page.sets[related("appScreenshotSet")!]!.push({ id: `NEW${made}`, fileName: String(attributes.fileName), checksum: "none", state: "AWAITING_UPLOAD" });
      const half = Math.floor(Number(attributes.fileSize) / 2);
      const part = (offset: number, length: number) => ({ method: "PUT", url: `https://upload.example/${made}`, offset, length, requestHeaders: [{ name: "Content-Type", value: "image/png" }] });
      return { data: { id: `NEW${made}`, attributes: { uploadOperations: [part(0, half), part(half, Number(attributes.fileSize) - half)] } } };
    }
    return { data: { id: "V2" } };
  };
  const uploaded: Buffer[] = [];
  const fetchPublic = (async (url: string, options?: { body: Uint8Array }) => {
    attempts += 1;
    const answer = start.uploads?.(attempts) ?? 200;
    if (answer instanceof Error) throw answer;
    if (answer === 200) uploaded.push(Buffer.from(options!.body));
    return new Response(null, { status: answer });
  }) as unknown as typeof fetch;
  return { client: { get, request } as AppStoreConnectClient, page, writes, uploaded, fetchPublic };
}

let root = "";
/** A folder of screenshots, one folder a set. */
async function folder(name: string, sets: Record<string, Record<string, Buffer>>): Promise<string> {
  for (const [set, files] of Object.entries(sets)) {
    await mkdir(join(root, name, set), { recursive: true });
    for (const [file, png] of Object.entries(files)) await writeFile(join(root, name, set, file), png);
  }
  return join(root, name);
}
beforeAll(async () => { root = await mkdtemp(join(tmpdir(), "adk-pictures-")); });
afterAll(async () => rm(root, { recursive: true }));

const phone = { phone: { displayType: "PHONE", sizes: [[96, 48]] } };
const send = (store: ReturnType<typeof appStore>, listing: object, extra: object = {}) =>
  releaseToAppStore(store.client, { bundleId: "app.example", platform: "IOS", sleep: async () => undefined, fetchPublic: store.fetchPublic, ...listingWords(listing, true), ...extra });
const preview = (store: ReturnType<typeof appStore>, listing: object, extra: object = {}) =>
  previewListing(store.client, { bundleId: "app.example", platform: "IOS", ...listingWords(listing, true), ...extra });

describe("a whole listing", () => {
  const listing = {
    version: { copyright: "2026 A" }, ageRating: { gambling: true }, contentRightsDeclaration: "SOME", categories: { primary: "FOOD", secondary: "LIFESTYLE" },
    localizations: { "en-US": { description: ["New", "words"], keywords: "a,b", promotionalText: " Same\n", supportUrl: null, name: "App", subtitle: "New subtitle", whatsNew: "News" } },
    review: { notes: "New notes", demoAccountRequired: true, demoAccountPassword: "secret-word" }
  };

  it("goes out with the version, only where it differs, and a second run changes nothing", async () => {
    const store = appStore();
    const release = await send(store, listing);
    expect(release).toMatchObject({ state: "submitted", listingChanges: ["en-US: description", "copyright", "App Review details: notes", "content rights", "en-US: subtitle", "categories", "age rating: gambling"] });
    expect(release.summary).toContain("Its App Store page changes: en-US: description; copyright;");
    expect(JSON.stringify(release)).not.toContain("secret-word");
    expect(store.page).toMatchObject({
      version: { copyright: "2026 A" }, words: { "en-US": { description: "New\nwords", promotionalText: "Same", whatsNew: "News" } }, app: { subtitle: "New subtitle" },
      rating: { gambling: true }, rights: "SOME", category: ["FOOD", "LIFESTYLE"], review: { notes: "New notes" }, submitted: true
    });
    expect(store.writes.at(-1)).toMatch(/^PATCH \/v1\/reviewSubmissions/);
    await expect(preview(store, listing)).resolves.toEqual({ version: "1.0", changes: [], leftAlone: [], summary: "Compared with 1.0 (READY_FOR_SALE). Its App Store page is the same." });
  });

  it("can be previewed without writing anything", async () => {
    const store = appStore({ state: "PREPARE_FOR_SUBMISSION", info: "WAITING_FOR_REVIEW" });
    await expect(preview(store, listing)).resolves.toMatchObject({ version: "1.1", changes: expect.arrayContaining(["en-US: subtitle"]), summary: expect.stringMatching(/^Compared with 1\.1 .*en-US: description.*Apple can't take these .*: en-US: subtitle; categories; age rating: gambling\.$/) });
    expect(store.writes).toEqual([]);
    await expect(preview(appStore({ state: "WAITING_FOR_REVIEW" }), listing)).resolves.toMatchObject({ version: "1.1" });
    await expect(preview(store, listing, { platform: "MAC_OS" })).rejects.toThrow("no MAC_OS version yet");
  });

  it("leaves alone what the file doesn't mention, or what nobody asked it to send", async () => {
    const store = appStore();
    await expect(preview(store, {})).resolves.toMatchObject({ changes: [] });
    await expect(preview(store, { review: { notes: "Old notes" } })).resolves.toMatchObject({ changes: [] });
    await expect(preview(store, { localizations: { "en-US": { subtitle: "Only this" }, "fr-FR": {} } })).resolves.toMatchObject({ changes: ["en-US: subtitle"] });
    await releaseToAppStore(store.client, { bundleId: "app.example", platform: "IOS", ...listingWords({ ...listing, ageRating: undefined }) });
    expect(store.page).toMatchObject({ words: { "en-US": { description: "Old" } }, app: { subtitle: "Old subtitle" }, review: { notes: "Old notes" } });
  });

  it("adds App Review details to a version that has none, and lets written answers win over its notes", async () => {
    const empty = appStore({ review: null });
    await send(empty, { review: { notes: "Notes", contactEmail: "a@example.com" } });
    expect(empty.page.review).toEqual({ notes: "Notes", contactEmail: "a@example.com" });
    const answered = appStore();
    await send(answered, { review: { notes: "The listing's" } }, { reviewNotes: "The answers" });
    expect(answered.page.review).toMatchObject({ notes: "The answers" });
  });

  it("takes the description from either place, and keeps the rest of the language's words", async () => {
    const store = appStore();
    await send(store, { version: { description: "For the version" }, localizations: { "en-US": { subtitle: "Only this" } } });
    expect(store.page).toMatchObject({ words: { "en-US": { description: "For the version" } }, app: { subtitle: "Only this" } });
  });

  it("changes the first category and leaves the second one alone when it isn't named", async () => {
    const store = appStore({ category: "LIFESTYLE" });
    await send(store, { categories: { primary: "TRAVEL", secondary: null } });
    expect(store.page.category).toEqual(["TRAVEL", "LIFESTYLE"]);
    await expect(preview(store, { categories: { primary: "TRAVEL" } })).resolves.toMatchObject({ changes: [] });
  });

  it("sends the demo password every time, and keeps every App Review detail out of an error", async () => {
    const review = { contactPhone: "+1 206 555 0100", demoAccountName: "cook", demoAccountPassword: "secret-word", contactFirstName: "" };
    const store = appStore({ review: { contactPhone: "+1 206 555 0100", demoAccountName: "cook", contactFirstName: "" } });
    await expect(send(store, { review })).resolves.not.toHaveProperty("listingChanges");
    expect(store.page.review).toMatchObject({ demoAccountPassword: "secret-word" });
    const picky = appStore({ refuses: (type, attributes) => (type === "appStoreReviewDetails" ? `'${String(attributes.contactPhone)}' and '${String(attributes.demoAccountPassword)}' are not valid` : undefined) });
    await expect(send(picky, { review })).rejects.toThrow("'[contactPhone]' and '[demoAccountPassword]' are not valid");
    expect(picky.page.submitted).toBe(false);
    const late = appStore({ refuses: (type) => (type === "reviewSubmissions" ? "'secret-word' does not sign in" : undefined) });
    await expect(send(late, { review })).rejects.toThrow("'[demoAccountPassword]' does not sign in");
  });

  it("is held, with nothing written to the page, when Apple can't take all of it or it names a language the app lacks", async () => {
    const locked = appStore({ info: "WAITING_FOR_REVIEW" });
    await expect(send(locked, listing)).rejects.toThrow(/1\.1 \(20\) was not sent.*no app information open for its new answers \(en-US: subtitle; categories; age rating: gambling\)/);
    expect(locked.page).toMatchObject({ words: { "en-US": { description: "Old" } }, submitted: false });
    // The other platform's version is no trouble while what they share is the same.
    await expect(send(appStore({ info: "WAITING_FOR_REVIEW" }), { localizations: { "en-US": { name: "App", description: "New" } } })).resolves.toMatchObject({ state: "submitted" });
    const french = appStore();
    await expect(send(french, { localizations: { "fr-FR": { description: "Bonjour" } } })).rejects.toThrow(/has fr-FR, and the app doesn't yet/);
    await expect(send(appStore({ info: null }), listing)).rejects.toThrow(/returned no app information/);
  });
});

describe("a whole listing's screenshots", () => {
  const listing = { screenshots: phone };

  it("replace Apple's when they differ, whole and in order, and are not sent again", async () => {
    const store = appStore({ sets: { PHONE: [shot("A", three)], PAD: [shot("B", three)] } });
    const screenshots = await folder("new", { phone: { "02-b.png": two, "01-a.png": one, "notes.txt": Buffer.from("no picture") } });
    await expect(send(store, listing, { screenshots })).resolves.toMatchObject({ state: "submitted", listingChanges: ["PHONE: 2 screenshots in place of 1"] });
    expect(store.page.sets.PHONE!.map(({ fileName, checksum }) => [fileName, checksum])).toEqual([["01-a.png", sum(one)], ["02-b.png", sum(two)]]);
    expect(store.page.sets.PAD).toHaveLength(1);
    expect(Buffer.concat(store.uploaded)).toEqual(Buffer.concat([one, two]));
    const before = store.uploaded.length;
    await expect(send(store, listing, { screenshots })).resolves.not.toHaveProperty("listingChanges");
    expect(store.uploaded).toHaveLength(before);
  });

  it("fill a set the version doesn't have yet, and wait until Apple has worked on them", async () => {
    const store = appStore({ work: (reads) => (reads < 4 ? "UPLOAD_COMPLETE" : "COMPLETE") });
    await expect(send(store, listing, { screenshots: await folder("first", { phone: { "1.png": one } }) })).resolves.toMatchObject({ listingChanges: ["PHONE: 1 screenshots in place of 0"] });
  });

  it("are only waited for when an earlier run sent them", async () => {
    const store = appStore({ sets: { PHONE: [{ ...shot("NEW0", one) }] }, work: (reads) => (reads < 3 ? "UPLOAD_COMPLETE" : "COMPLETE") });
    await expect(send(store, listing, { screenshots: await folder("waiting", { phone: { "1.png": one } }) })).resolves.toMatchObject({ listingChanges: ["PHONE: 1 screenshots, which Apple is still working on"] });
    expect(store.uploaded).toEqual([]);
  });

  it("stay as Apple has them when there are none here, and the release says so", async () => {
    const store = appStore({ sets: { PHONE: [shot("A", one)] } });
    for (const screenshots of [undefined, await folder("other", { pad: { "1.png": one } })]) {
      await expect(send(store, listing, { screenshots })).resolves.toMatchObject({ state: "submitted", picturesLeftAlone: ["PHONE"], summary: expect.stringContaining("keep Apple's pictures, because there are none here to compare: PHONE") });
    }
    expect(store.page.sets.PHONE).toHaveLength(1);
  });

  it("hold the version before anything is taken away, when Apple would refuse them", async () => {
    const many = Object.fromEntries(Array.from({ length: 11 }, (_, index) => [`${index}.png`, one]));
    for (const [name, files, message] of [
      ["many", many, /11 screenshots, and Apple takes 10/], ["alpha", { "1.png": picture(0, 6) }, /phone\/1\.png can be see-through/],
      ["twice", { "1.png": one, "2.png": one }, /shows the same picture twice: 1\.png and 2\.png/]
    ] as const) {
      const store = appStore({ sets: { PHONE: [shot("A", three)] } });
      await expect(send(store, listing, { screenshots: await folder(name, { phone: files }) })).rejects.toThrow(message);
      expect(store.page.sets.PHONE).toHaveLength(1);
      expect(store.page.submitted).toBe(false);
    }
    const screenshots = await folder("size", { phone: { "1.png": one } });
    await expect(send(appStore(), { screenshots: { phone: { displayType: "PHONE", sizes: [[10, 10], [20, 20]] } } }, { screenshots })).rejects.toThrow("phone/1.png is 96x48, and the listing allows 10x10, 20x20");
    await expect(send(appStore(), { screenshots: { phone: { displayType: "PHONE" } } }, { screenshots })).resolves.toMatchObject({ state: "submitted" });
    await expect(send(appStore(), listing, { screenshots: join(root, "nowhere") })).rejects.toThrow(/no folder of screenshots at .*nowhere/);
    await expect(send(appStore({ languages: ["fr-FR"] }), listing, { screenshots })).rejects.toThrow(/no en-US, the app's main language/);
  });

  it("are never taken away before the new ones have a place, so a stop part way can't ship fewer", async () => {
    const files = Object.fromEntries([one, two, three].map((png, index) => [`${index}.png`, png]));
    const screenshots = await folder("room", { phone: files });
    const old = [6, 1, 2, 4].map((cell) => shot(`A${cell}`, picture(cell)));
    const full = appStore({ sets: { PHONE: [...old, ...old, old[0]!].map((held, index) => ({ ...held, id: `A${index}` })) } });
    await expect(send(full, listing, { screenshots })).resolves.toMatchObject({ state: "submitted" });
    expect(full.page.sets.PHONE!.map(({ checksum }) => checksum)).toEqual([one, two, three].map(sum));
    for (const stop of ["POST", "DELETE"]) {
      const store = appStore({ sets: { PHONE: [...old] }, stops: (method, type) => method === stop && type === "appScreenshots" });
      await expect(send(store, listing, { screenshots })).rejects.toThrow("Apple is down");
      const untouched = store.page.sets.PHONE!.length === old.length;
      if (!untouched) await expect(send(store, listing)).rejects.toThrow("unfinished screenshots");
      expect(untouched).toBe(stop === "POST");
    }
  });

  it("hold the version when they are no PNGs by name, or have a transparent color", async () => {
    const see = Buffer.concat([one.subarray(0, 33), Buffer.from("....tRNS......"), one.subarray(33)]);
    for (const [name, files, message] of [["jpg", { "1.png": one, "2.JPG": two }, "phone/2.JPG is not sent"], ["clear", { "1.png": see }, "phone/1.png can be see-through"]] as const) {
      await expect(send(appStore(), listing, { screenshots: await folder(name, { phone: files }) })).rejects.toThrow(message);
    }
  });

  it("hold the version while a set is half sent, also when the listing no longer has it", async () => {
    let answers = 0;
    const store = appStore({ uploads: () => { answers += 1; return answers <= 2 ? 200 : 503; } });
    const screenshots = await folder("half", { phone: { "1.png": one, "2.png": two } });
    await expect(send(store, listing, { screenshots })).rejects.toThrow("2.png could not be uploaded");
    for (const undone of [{}, listing]) {
      await expect(send(store, undone)).rejects.toThrow("Apple's PHONE set has 1 unfinished screenshots");
    }
    expect(store.page.submitted).toBe(false);
  });

  it("hold the version when an upload fails or goes missing, and the next run finishes the job", async () => {
    const screenshots = await folder("retry", { phone: { "1.png": one, "2.png": two } });
    const shaky = appStore({ uploads: (attempt) => (attempt === 1 ? new Error("connection lost") : attempt === 2 ? 503 : 200) });
    await expect(send(shaky, listing, { screenshots })).resolves.toMatchObject({ state: "submitted" });

    let down = true;
    const store = appStore({ sets: { PHONE: [shot("A", three)] }, uploads: () => (down ? 503 : 200) });
    await expect(send(store, listing, { screenshots })).rejects.toThrow(/was not sent.*1\.png could not be uploaded: Apple answered 503/);
    expect(store.page.submitted).toBe(false);
    down = false;
    await expect(send(store, listing, { screenshots })).resolves.toMatchObject({ state: "submitted" });
    expect(store.page.sets.PHONE!.map(({ checksum }) => checksum)).toEqual([sum(one), sum(two)]);

    const lost = appStore({ loses: true });
    await expect(send(lost, listing, { screenshots })).rejects.toThrow("Apple doesn't hold the PHONE screenshots that were sent: it has 0 of 2.");
    expect(lost.page.submitted).toBe(false);
  });

  it("are sent again when Apple refused the last ones, and hold the version while it refuses these", async () => {
    const screenshots = await folder("refused", { phone: { "1.png": one } });
    const store = appStore({ sets: { PHONE: [shot("A", one, "FAILED")] }, work: () => "FAILED" });
    await expect(send(store, listing, { screenshots })).rejects.toThrow(/PHONE screenshots that were sent: it has 1 of 1 \(1\.png is FAILED\)/);
    expect(store.writes).toContain("DELETE /v1/appScreenshots/A");
    // Apple can still list the refused picture for a moment after it was replaced.
    const slow = appStore({ sets: { PHONE: [shot("A", one, "FAILED")] }, lingers: true });
    await expect(send(slow, listing, { screenshots })).resolves.toMatchObject({ state: "submitted" });
  });
});

describe("the listing commands", () => {
  it("read the whole listing when asked, and pass the screenshots on", async () => {
    const file = join(root, "listing.json");
    await writeFile(file, JSON.stringify({ localizations: { "en-US": { keywords: "a" } } }));
    const asked: Row[] = [];
    const out: string[] = [];
    const cli = createCli({ stdout: (chunk) => out.push(chunk), stderr: (chunk) => out.push(chunk) }, {
      releaseToAppStore: async (input) => { asked.push(input as unknown as Row); return { state: "submitted", summary: "Sent." }; },
      previewListing: async (input) => { asked.push(input as unknown as Row); return { summary: "The same.", version: "1.0", changes: [], leftAlone: [] }; }
    });
    const common = ["--bundle-id", "app.example", "--listing", file];
    await cli(["store", "release", ...common]);
    expect(await cli(["store", "release", "--bundle-id", "app.example", "--whole-listing"])).not.toBe(0);
    expect(out.splice(1).join("")).toContain("There is no listing file to send");
    const broken = join(root, "broken.json");
    await writeFile(broken, '{ "review": { "demoAccountPassword": secret-word } }');
    expect(await cli(["store", "release", "--bundle-id", "app.example", "--listing", broken])).not.toBe(0);
    expect(out.splice(1).join("")).toMatch(/^(?!.*secret).*broken\.json is not valid JSON/s);
    await cli(["store", "release", ...common, "--whole-listing", "--screenshots", root]);
    expect(await cli(["store", "preview-listing", ...common])).toBe(0);
    await cli(["store", "preview-listing", ...common, "--platform", "MAC_OS", "--screenshots", root]);
    expect(asked[0]).not.toHaveProperty("whole");
    const whole = { languages: { "en-US": { version: { keywords: "a" } } } };
    expect(asked[1]).toMatchObject({ screenshots: root, whole });
    expect(asked[2]).toMatchObject({ platform: "IOS", whole });
    expect(asked[3]).toMatchObject({ platform: "MAC_OS", screenshots: root, whole });
    expect(out.join("")).toBe("Sent.\nSent.\nThe same.\nThe same.\n");
  });

  it("read Apple with the key from the config file", async () => {
    const out: string[] = [];
    const cli = createCli({ stdout: (chunk) => out.push(chunk), stderr: (chunk) => out.push(chunk) }, {});
    const file = join(root, "empty.json");
    await writeFile(file, "{}");
    expect(await cli(["store", "preview-listing", "--bundle-id", "app.example", "--listing", file, "--config", join(root, "no-config.json")])).not.toBe(0);
  });
});
