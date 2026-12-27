import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AppStoreConnectClient } from "./asc.js";
import { REJECTED_STATES } from "./review.js";
import { repeatedScreenshots } from "./screenshots.js";

/**
 * Makes a version's App Store page match the app's listing file. `planListing` only reads: it checks the pictures on
 * disk, compares everything with App Store Connect and returns what differs, so a preview can print the same steps that
 * a release carries out. Pictures go last, because they are the only change that can stop half way.
 */
const VERSION_FIELDS = ["description", "keywords", "promotionalText", "supportUrl", "marketingUrl"];
const APP_FIELDS = ["name", "subtitle", "privacyPolicyUrl"];
const REVIEW_FIELDS = ["contactFirstName", "contactLastName", "contactEmail", "contactPhone", "demoAccountName", "demoAccountPassword", "demoAccountRequired", "notes"];
/** Apple's most for one set. */
const MOST_PICTURES = 10;
/** How often, 10 seconds apart, to ask whether Apple has finished with new pictures. It takes up to a few minutes. */
const PICTURE_CHECKS = 36;

/** Everything a listing file says about an app's page, beyond What's New. A field the file leaves out is left alone. */
export interface WholeListing {
  /** Each language's words that belong to a version, and those that belong to the app, by Apple's field names. */
  languages: Readonly<Record<string, { version: JsonRecord; app: JsonRecord }>>;
  copyright?: string;
  review: JsonRecord;
  categories?: { primary: string; secondary?: string };
  contentRights?: string;
  /** Folders of PNGs, and the set each one fills in the app's main language. */
  pictures: Readonly<Record<string, { displayType: string; sizes?: readonly (readonly number[])[] }>>;
}

export function wholeListing(root: JsonRecord): WholeListing {
  const version = record(root.version);
  const categories = record(root.categories);
  return {
    languages: Object.fromEntries(Object.entries(record(root.localizations)).map(([language, fields]) =>
      [language, { version: said(record(fields), VERSION_FIELDS), app: said(record(fields), APP_FIELDS) }])),
    review: said(record(root.review), REVIEW_FIELDS),
    pictures: record(root.screenshots) as WholeListing["pictures"],
    ...(typeof version.copyright === "string" ? { copyright: version.copyright } : {}),
    ...(typeof categories.primary === "string" ? { categories: { primary: categories.primary, ...(typeof categories.secondary === "string" ? { secondary: categories.secondary } : {}) } } : {}),
    ...(typeof root.contentRightsDeclaration === "string" ? { contentRights: root.contentRightsDeclaration } : {})
  };
}

/** Apple's answer without the App Review details it may quote: the "stuck" issue that shows it can be public. */
export function withoutReviewDetails(message: string, whole: WholeListing | undefined): string {
  const { notes: _public, ...details } = whole?.review ?? {};
  return Object.entries(details).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== "")
    .sort(([, a], [, b]) => b.length - a.length).reduce((text, [name, value]) => text.replaceAll(value, `[${name}]`), message);
}

export interface ListingInput {
  app: { id: string; language: unknown; contentRights?: unknown };
  versionId: string;
  /** The description in the app's main language. */
  description?: string | undefined;
  /** Apple's age rating answers, by their API names. */
  ageRating?: Readonly<JsonRecord> | undefined;
  whole?: WholeListing | undefined;
  /** The folder that holds the folders `whole.pictures` names. */
  screenshots?: string | undefined;
  sleep: (ms: number) => Promise<void>;
  fetchPublic?: typeof fetch | undefined;
}

export interface ListingPlan {
  /** What differs, in words that hold no value: review details carry a password. */
  changes: string[];
  /** The changes Apple can't take now, because the app's information is locked with another version. */
  locked: string[];
  /** The picture sets left as Apple has them, because there is no picture to compare. */
  leftAlone: string[];
  apply: () => Promise<void>;
}

export async function planListing(client: AppStoreConnectClient, input: ListingInput): Promise<ListingPlan> {
  const { app, versionId, whole } = input;
  const steps: { change: string | undefined; apply: () => Promise<unknown> }[] = [];
  const locked: string[] = [];
  const add = (change: string | undefined, apply: () => Promise<unknown>) => steps.push({ change, apply });
  const patch = (type: string, id: unknown, attributes: JsonRecord) =>
    client.request({ method: "PATCH", path: `/v1/${type}/${String(id)}`, body: { data: { type, id, attributes } } });

  const sets = await planPictures(input);
  const words = list(await client.get(`/v1/appStoreVersions/${versionId}/appStoreVersionLocalizations`, { limit: "50" }));
  const languages = { ...whole?.languages };
  const main = String(app.language);
  if (input.description !== undefined && words.some((row) => attributes(row).locale === main)) {
    languages[main] = { app: languages[main]?.app ?? {}, version: { description: input.description, ...languages[main]?.version } };
  }
  const compare = (rows: JsonRecord[], type: string, part: "version" | "app", changed: (change: string) => void) => {
    for (const [language, fields] of Object.entries(languages)) {
      if (Object.keys(fields[part]).length === 0) continue;
      const row = rows.find((candidate) => attributes(candidate).locale === language);
      if (!row) throw new Error(`The listing has ${language}, and the app doesn't yet. Add the language in App Store Connect; then its words go with every build.`);
      const different = differing(fields[part], attributes(row));
      if (Object.keys(different).length === 0) continue;
      const change = `${language}: ${Object.keys(different).join(", ")}`;
      changed(change);
      add(change, () => patch(type, row.id, different));
    }
  };
  compare(words, "appStoreVersionLocalizations", "version", () => undefined);

  if (whole?.copyright !== undefined) {
    const { data } = (await client.get(`/v1/appStoreVersions/${versionId}`)) as { data: JsonRecord };
    const different = differing({ copyright: whole.copyright }, attributes(data));
    if (different.copyright !== undefined) add("copyright", () => patch("appStoreVersions", versionId, different));
  }
  if (whole && Object.keys(whole.review).length > 0) {
    const { data } = (await client.get(`/v1/appStoreVersions/${versionId}/appStoreReviewDetail`)) as { data: JsonRecord | null };
    const held = attributes(data ?? undefined);
    const different = differing(whole.review, held);
    if (Object.keys(different).length > 0) {
      // Apple doesn't show the demo password again, so it is always sent, and says nothing about a change.
      const seen = Object.keys(different).filter((name) => name !== "demoAccountPassword" || typeof held[name] === "string");
      add(seen.length > 0 ? `App Review details: ${seen.join(", ")}` : undefined, () => data ? patch("appStoreReviewDetails", data.id, different) : client.request({
        method: "POST", path: "/v1/appStoreReviewDetails",
        body: { data: { type: "appStoreReviewDetails", attributes: different, relationships: { appStoreVersion: to("appStoreVersions", versionId) } } }
      }));
    }
  }
  if (whole?.contentRights !== undefined && whole.contentRights !== app.contentRights) {
    add("content rights", () => patch("apps", app.id, { contentRightsDeclaration: whole.contentRights }));
  }

  // Every platform of an app shares its name, categories and age rating.
  const named = Object.values(languages).some((fields) => Object.keys(fields.app).length > 0);
  if (input.ageRating || whole?.categories || named) {
    const { id, open } = await appInformation(client, app.id);
    const shared = (change: string) => { if (!open) locked.push(change); };
    if (named) compare(list(await client.get(`/v1/appInfos/${id}/appInfoLocalizations`, { limit: "50" })), "appInfoLocalizations", "app", shared);
    if (whole?.categories) {
      const category = async (which: string) => ((await client.get(`/v1/appInfos/${id}/${which}Category`)) as { data: { id: string } | null }).data?.id;
      const { primary, secondary } = whole.categories;
      if ((await category("primary")) !== primary || (secondary !== undefined && (await category("secondary")) !== secondary)) {
        shared("categories");
        const relationships = { primaryCategory: to("appCategories", primary), ...(secondary !== undefined ? { secondaryCategory: to("appCategories", secondary) } : {}) };
        add("categories", () => client.request({ method: "PATCH", path: `/v1/appInfos/${id}`, body: { data: { type: "appInfos", id, relationships } } }));
      }
    }
    if (input.ageRating) {
      const { data } = (await client.get(`/v1/appInfos/${id}/ageRatingDeclaration`)) as { data: JsonRecord };
      const different = differing(input.ageRating, attributes(data));
      if (Object.keys(different).length > 0) {
        const change = `age rating: ${Object.keys(different).join(", ")}`;
        shared(change);
        add(change, () => patch("ageRatingDeclarations", data.id, different));
      }
    }
  }

  const mainWords = words.find((row) => attributes(row).locale === main);
  if (sets.wanted.length > 0 && !mainWords) throw new Error(`The version has no ${main}, the app's main language, to put screenshots in.`);
  const heldSets = whole && mainWords ? list(await client.get(`/v1/appStoreVersionLocalizations/${String(mainWords.id)}/appScreenshotSets`, { limit: "50" })) : [];
  const typeOf = (row: JsonRecord) => String(attributes(row).screenshotDisplayType);
  // An upload that stopped half way leaves a set that nothing here would finish once the listing no longer has its pictures.
  for (const row of heldSets.filter((held) => !sets.wanted.some((set) => set.displayType === typeOf(held)))) {
    const unfinished = (await screenshots(client, String(row.id))).filter((shot) => state(shot) !== "COMPLETE").length;
    if (unfinished > 0) throw new Error(`Apple's ${typeOf(row)} set has ${unfinished} unfinished screenshots, and there are none here to put in their place. Give the listing pictures for that set, or delete the set in App Store Connect. If Apple is only still working on them, the next run goes on by itself.`);
  }
  for (const set of sets.wanted) {
    const held = heldSets.find((row) => typeOf(row) === set.displayType);
    if (held) set.id = String(held.id);
    const shots = held ? await screenshots(client, set.id!) : [];
    if (pictureProblem(set, shots) === undefined) continue;
    // Pictures that an earlier run uploaded and Apple hasn't finished with only need waiting for.
    if (shots.map(checksum).join() === set.files.map((file) => file.checksum).join() && !shots.some((shot) => state(shot) === "FAILED")) {
      add(`${set.displayType}: ${set.files.length} screenshots, which Apple is still working on`, async () => sets.waiting.push(set));
    } else {
      add(`${set.displayType}: ${set.files.length} screenshots in place of ${shots.length}`, async () => {
        await replacePictures(client, input, String(mainWords!.id), set, shots);
        sets.waiting.push(set);
      });
    }
  }
  return {
    changes: steps.flatMap(({ change }) => change ?? []), locked, leftAlone: sets.leftAlone,
    apply: async () => {
      for (const { apply } of steps) await apply();
      await waitForPictures(client, sets.waiting, input.sleep);
    }
  };
}

interface Picture { name: string; png: Buffer; checksum: string }
interface PictureSet { displayType: string; files: Picture[]; id?: string; deleted?: unknown[] }

/** Reads the pictures on disk, and refuses any that Apple would, before anything of Apple's is taken away. */
async function planPictures({ whole, screenshots: root }: ListingInput): Promise<{ wanted: PictureSet[]; leftAlone: string[]; waiting: PictureSet[] }> {
  const wanted: PictureSet[] = [];
  const leftAlone: string[] = [];
  if (root !== undefined && !existsSync(root)) throw new Error(`There is no folder of screenshots at ${root}. The step that makes it may have failed; see the run.`);
  for (const [folder, { displayType, sizes }] of Object.entries(whole?.pictures ?? {})) {
    const path = root === undefined ? undefined : join(root, folder);
    const names = path !== undefined && existsSync(path) ? (await readdir(path)).filter((name) => /\.(png|jpe?g)$/i.test(name)).sort() : [];
    if (names.length === 0) {
      leftAlone.push(displayType);
      continue;
    }
    const other = names.find((name) => !name.endsWith(".png"));
    if (other) throw new Error(`${folder}/${other} is not sent, because screenshots here are PNGs with a name that ends in .png.`);
    if (names.length > MOST_PICTURES) throw new Error(`${folder} has ${names.length} screenshots, and Apple takes ${MOST_PICTURES}.`);
    const files = await Promise.all(names.map(async (name) => {
      const png = await readFile(join(path!, name));
      return { name, png, checksum: createHash("md5").update(png).digest("hex") };
    }));
    for (const { name, png } of files) {
      const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)];
      if (sizes && !sizes.some((size) => size[0] === width && size[1] === height)) throw new Error(`${folder}/${name} is ${width}x${height}, and the listing allows ${sizes.map((size) => size.join("x")).join(", ")}.`);
      if ([4, 6].includes(png[25]!) || png.subarray(0, png.indexOf("IDAT")).includes("tRNS")) throw new Error(`${folder}/${name} can be see-through (it has an alpha channel or a transparent color), which Apple refuses.`);
    }
    const repeats = repeatedScreenshots(files);
    if (repeats.length > 0) throw new Error(`${folder} shows the same picture twice: ${repeats.join("; ")}. Replace or remove one of each pair.`);
    wanted.push({ displayType, files });
  }
  return { wanted, leftAlone, waiting: [] };
}

/**
 * Every new picture gets its place before any is uploaded, and old ones go only as Apple's 10 a set needs the room. So a run
 * that stops part way leaves unfinished pictures, which the next run sees, and either replaces or refuses to send.
 * Only a set that is already full loses one old picture before the first new one has its place.
 */
async function replacePictures(client: AppStoreConnectClient, { fetchPublic = fetch, sleep }: ListingInput, localizationId: string, set: PictureSet, old: readonly JsonRecord[]): Promise<void> {
  set.deleted = old.map(({ id }) => id);
  const going = [...set.deleted];
  const makeRoom = async (left: number) => {
    while (going.length > left) await client.request({ method: "DELETE", path: `/v1/appScreenshots/${String(going.shift())}` });
  };
  set.id ??= ((await client.request({
    method: "POST", path: "/v1/appScreenshotSets",
    body: { data: { type: "appScreenshotSets", attributes: { screenshotDisplayType: set.displayType }, relationships: { appStoreVersionLocalization: to("appStoreVersionLocalizations", localizationId) } } }
  })) as { data: { id: string } }).data.id;
  const places: { id: string; attributes: { uploadOperations: UploadOperation[] } }[] = [];
  for (const { name, png } of set.files) {
    await makeRoom(MOST_PICTURES - places.length - 1);
    const { data } = (await client.request({
      method: "POST", path: "/v1/appScreenshots",
      body: { data: { type: "appScreenshots", attributes: { fileName: name, fileSize: png.length }, relationships: { appScreenshotSet: to("appScreenshotSets", set.id) } } }
    })) as { data: (typeof places)[number] };
    places.push(data);
  }
  await makeRoom(0);
  for (const [index, { id, attributes: { uploadOperations } }] of places.entries()) {
    const { name, png, checksum: sourceFileChecksum } = set.files[index]!;
    for (const operation of uploadOperations) await upload(name, png, operation, fetchPublic, sleep);
    await client.request({ method: "PATCH", path: `/v1/appScreenshots/${id}`, body: { data: { type: "appScreenshots", id, attributes: { uploaded: true, sourceFileChecksum } } } });
  }
}

interface UploadOperation { method: string; url: string; offset: number; length: number; requestHeaders: { name: string; value: string }[] }

async function upload(name: string, png: Buffer, { method, url, offset, length, requestHeaders }: UploadOperation, send: typeof fetch, sleep: ListingInput["sleep"]): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    const problem = await send(url, { method, headers: requestHeaders.map((header): [string, string] => [header.name, header.value]), body: new Uint8Array(png.subarray(offset, offset + length)) })
      .then((answer) => (answer.ok ? undefined : `Apple answered ${answer.status}`), (error: Error) => error.message);
    if (problem === undefined) return;
    if (attempt === 3) throw new Error(`The screenshot ${name} could not be uploaded: ${problem}`);
    await sleep(2000 * attempt);
  }
}

/** Waits until Apple holds exactly the pictures that were sent. An upload that was accepted has gone missing before. */
async function waitForPictures(client: AppStoreConnectClient, sets: readonly PictureSet[], sleep: ListingInput["sleep"]): Promise<void> {
  for (const set of sets) {
    for (let check = 1; ; check += 1) {
      const shots = await screenshots(client, set.id!);
      const problem = pictureProblem(set, shots);
      if (problem === undefined) break;
      // Refused is final. A picture that was just deleted can still be listed for a moment, and doesn't count.
      const refused = shots.some((shot) => state(shot) === "FAILED" && !set.deleted?.includes(shot.id));
      if (refused || check === PICTURE_CHECKS) throw new Error(`Apple doesn't hold the ${set.displayType} screenshots that were sent: ${problem}.`);
      await sleep(10_000);
    }
  }
}

function pictureProblem(set: PictureSet, shots: readonly JsonRecord[]): string | undefined {
  if (shots.length === set.files.length && shots.every((shot, index) => checksum(shot) === set.files[index]!.checksum && state(shot) === "COMPLETE")) return undefined;
  const held = shots.map((shot) => [`${String(attributes(shot).fileName)} is ${state(shot)}`, ...list(attributes(shot).assetDeliveryState, "errors").map((error) => String(error.description ?? error.code))].join(", "));
  return `it has ${shots.length} of ${set.files.length}${held.length > 0 ? ` (${held.join("; ")})` : ""}`;
}

const screenshots = async (client: AppStoreConnectClient, setId: string) => list(await client.get(`/v1/appScreenshotSets/${setId}/appScreenshots`, { limit: "50" }));
const checksum = (shot: JsonRecord) => String(attributes(shot).sourceFileChecksum);
const state = (shot: JsonRecord) => String(record(attributes(shot).assetDeliveryState).state);

/** The app information a new version can change, or the newest there is. The live app keeps its own until approval. */
async function appInformation(client: AppStoreConnectClient, appId: string): Promise<{ id: string; open: boolean }> {
  const order = (info: JsonRecord) => { const now = String(attributes(info).state); return OPEN_INFORMATION.includes(now) ? 0 : now === "READY_FOR_DISTRIBUTION" ? 2 : 1; };
  // The app's platforms share this information, so while one is with App Review the other finds none open for editing.
  const [newest] = list(await client.get(`/v1/apps/${appId}/appInfos`))
    .filter((info) => attributes(info).state !== "REPLACED_WITH_NEW_INFO").sort((a, b) => order(a) - order(b));
  if (!newest) throw new Error("App Store Connect returned no app information, so the listing can't be compared.");
  return { id: String(newest.id), open: order(newest) === 0 };
}
const OPEN_INFORMATION: readonly string[] = ["PREPARE_FOR_SUBMISSION", "READY_FOR_REVIEW", "DEVELOPER_REJECTED", ...REJECTED_STATES];

type JsonRecord = Record<string, unknown>;
const to = (type: string, id: string) => ({ data: { type, id } });
const record = (value: unknown): JsonRecord => (typeof value === "object" && value !== null && !Array.isArray(value) ? value as JsonRecord : {});
const attributes = (raw: JsonRecord | undefined): JsonRecord => record(raw?.attributes);
const list = (body: unknown, key = "data"): JsonRecord[] => { const rows = record(body)[key]; return Array.isArray(rows) ? rows as JsonRecord[] : []; };

/** The named fields a listing gives a value. Words may be one string or a list of lines. */
const said = (fields: JsonRecord, names: readonly string[]): JsonRecord => Object.fromEntries(names
  .map((name) => [name, Array.isArray(fields[name]) ? fields[name].join("\n") : fields[name]] as const)
  .filter(([, value]) => value !== undefined && value !== null));

/** Apple trims the words it keeps, so space around them is no difference. */
const differing = (wanted: Readonly<JsonRecord>, held: JsonRecord): JsonRecord => {
  const plain = (value: unknown) => (typeof value === "string" ? value.trim() : value ?? null);
  return Object.fromEntries(Object.entries(wanted).filter(([name, value]) => plain(value) !== plain(held[name])));
};
