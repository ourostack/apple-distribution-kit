import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { AppStoreConnectClient } from "../src/asc.js";
import { repeatedOnAppStore } from "../src/screenshots.js";
import { createCli } from "../src/cli-core.js";

// The pictures that were on the App Store, made small. duo-november is Spoonjoy's iPhone Duo set that showed two
// pictures twice; dark is three of Drift Remote's, different screens that are all nearly black; pages is two of Ouro
// MD's, different white pages in the same blue frame.
const fixtures = fileURLToPath(new URL("fixtures/screenshots", import.meta.url));
const duo = ["inner-01-unfold.png", "inner-02-tabletop.png", "outer-01-unfold.png", "outer-02-tabletop.png"];
const repeats = ["inner-01-unfold.png and outer-01-unfold.png", "inner-02-tabletop.png and outer-02-tabletop.png"];

async function run(...argv: string[]) {
  let stdout = "", stderr = "";
  const code = await createCli({ stdout: (chunk) => { stdout += chunk; }, stderr: (chunk) => { stderr += chunk; } })(["review", "screenshots", ...argv]);
  return { code, stdout, stderr };
}

describe("review screenshots", () => {
  it("fails the Duo set that showed two pictures at two sizes, and passes dark pictures of different screens and different pages in one frame", async () => {
    expect(await run("--root", fixtures)).toEqual({
      code: 1, stderr: "",
      stdout: `dark: 3 screenshots, all different\n${repeats.map((pair) => `FAIL duo-november: ${pair} show the same picture\n`).join("")}pages: 2 screenshots, all different\n`
    });
  });

  it("passes a folder of different pictures, and says what it read as JSON", async () => {
    const { code, stdout } = await run("--root", join(fixtures, "dark"), "--json");
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ ok: true, result: [{ set: ".", screenshots: 3, repeats: [] }] });
  });

  it("fails when there is nothing to look at", async () => {
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(await mkdtemp(join(tmpdir(), "adk-shots-")));
    const { code, stderr } = await run();
    cwd.mockRestore();
    expect(code).not.toBe(0);
    expect(stderr).toContain("No PNG screenshots");
  });
});

describe("repeatedOnAppStore", () => {
  const listing = {
    data: [
      { id: "SET", attributes: { screenshotDisplayType: "APP_IPHONE_DUO" }, relationships: { appScreenshots: { data: [...duo, "still-uploading.png", "gone.png"].map((id) => ({ id })) } } },
      { id: "EMPTY", attributes: { screenshotDisplayType: "APP_IPHONE_67" } }
    ],
    included: [
      ...duo.map((name) => ({ id: name, attributes: { fileName: name, imageAsset: { templateUrl: `https://pictures.example/${name}/{w}x{h}bb.{f}` } } })),
      { id: "still-uploading.png", attributes: { fileName: "still-uploading.png" } }
    ]
  };
  const client = (body: object) => ({ get: async () => body }) as unknown as AppStoreConnectClient;
  const picture = (async (url: string) => new Response(await readFile(join(fixtures, "duo-november", url.split("/").at(-2)!)))) as typeof fetch;

  it("names each repeat with its set and language, and leaves a picture Apple hasn't drawn for the next run", async () => {
    expect(await repeatedOnAppStore(client(listing), { id: "L1", language: "en-US" }, picture)).toEqual(repeats.map((pair) => `${pair} (APP_IPHONE_DUO, en-US)`));
    expect(await repeatedOnAppStore(client({ data: [] }), { id: "L1", language: "en-US" })).toEqual([]);
  });

  it("stops when Apple won't give a picture, instead of passing it unseen", async () => {
    await expect(repeatedOnAppStore(client(listing), { id: "L1", language: "en-US" }, async () => new Response("", { status: 503 }))).rejects.toThrow(/answered 503 for the screenshot inner-01/);
  });
});
