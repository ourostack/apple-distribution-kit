import { describe, expect, it } from "vitest";
import { missingPrivacyAnswers } from "../src/privacy.js";

const entry = (type: string, linked: boolean, tracking = false) => `<dict>
  <key>NSPrivacyCollectedDataType</key>\n  <string>NSPrivacyCollectedDataType${type}</string>
  <key>NSPrivacyCollectedDataTypeLinked</key>\n  <${linked}/>
  <key>NSPrivacyCollectedDataTypeTracking</key>\n  <${tracking}/>
  <key>NSPrivacyCollectedDataTypePurposes</key>\n  <array><string>NSPrivacyCollectedDataTypePurposeAnalytics</string></array>
</dict>`;
const manifest = (...entries: string[]) => `<plist><dict><key>NSPrivacyAccessedAPITypes</key><array><dict><key>NSPrivacyAccessedAPIType</key><string>X</string></dict></array>
<key>NSPrivacyCollectedDataTypes</key><array>${entries.join("")}</array></dict></plist>`;
/** An App Store page as Apple nests it: a kind of use, its purposes, their categories and each one's data types. */
const page = (kinds: Record<string, string[]>) => async (url: unknown) => {
  expect(url).toBe("https://apps.apple.com/us/app/id42");
  const items = Object.entries(kinds).map(([identifier, dataTypes]) => ({ identifier, purposes: [{ identifier: "ANALYTICS", categories: [{ identifier: "OTHER", dataTypes }] }], clickAction: null }));
  return new Response(`<html><script type="application/json" id="serialized-server-data">${JSON.stringify({ data: [{ shelves: [{ items }] }] })}</script></html>`);
};

describe("missingPrivacyAnswers", () => {
  it("finds nothing missing when the answers cover every declared type", async () => {
    const declared = manifest(entry("PhotosorVideos", true), entry("EmailsOrTextMessages", true), entry("CrashData", false));
    const kinds = { DATA_LINKED_TO_YOU: ["Photos or Videos", "Emails or Text Messages"], DATA_NOT_LINKED_TO_YOU: ["Crash Data"] };
    await expect(missingPrivacyAnswers("42", declared, page(kinds))).resolves.toEqual([]);
  });

  it("names each type the answers lack, or have only as not linked or not tracking", async () => {
    const declared = manifest(entry("GameplayContent", true), entry("PhotosorVideos", true), entry("DeviceID", false, true), entry("Name", false))
      + manifest(entry("GameplayContent", true), `<!-- ${entry("Health", true)} -->`);
    await expect(missingPrivacyAnswers("42", declared, page({ DATA_NOT_LINKED_TO_YOU: ["Photos or Videos", "Device ID"], DATA_LINKED_TO_YOU: [] }))).resolves
      .toEqual(["Gameplay Content (linked to the person)", "Photos or Videos (linked to the person)", "Device ID (used to track)", "Name (not linked to the person)"]);
    await expect(missingPrivacyAnswers("42", manifest(entry("Name", true)), page({ DATA_NOT_COLLECTED: [] }))).resolves.toEqual(["Name (linked to the person)"]);
  });

  it("asks for no page when nothing is collected, and says so when the page has no answers", async () => {
    await expect(missingPrivacyAnswers("42", manifest())).resolves.toEqual([]);
    const declared = manifest(entry("Name", true));
    await expect(missingPrivacyAnswers("42", declared, async () => new Response("", { status: 404 }))).rejects.toThrow(/could not be read.*HTTP 404/);
    await expect(missingPrivacyAnswers("42", declared, async () => new Response("<html></html>"))).rejects.toThrow(/could not be read/);
  });
});
