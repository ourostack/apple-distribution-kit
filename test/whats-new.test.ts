import { describe, expect, it } from "vitest";
import { AppStoreConnectError } from "../src/asc.js";
import { DEFAULT_WHATS_NEW, sendWhatsNew, takenOutLine } from "../src/whats-new.js";

/** Sends notes to a store that answers as Apple did, and returns what it was sent the second time. */
async function resent(whatsNew: string, listed: string) {
  const sent: string[] = [];
  const request = async ({ body }: { body?: unknown }) => {
    sent.push((body as { data: { attributes: { whatsNew: string } } }).data.attributes.whatsNew);
    if (sent.length === 1) throw new AppStoreConnectError({ status: 409, code: "INVALID_TEXT", retryable: true, message: `Text for whatsNew contains invalid characters:'[${listed}]'.` });
    return "sent";
  };
  const { takenOut } = await sendWhatsNew({ get: request, request }, { method: "PATCH", path: "/", body: { data: { attributes: { whatsNew } } } });
  return { words: sent[1], takenOut };
}

describe("sendWhatsNew", () => {
  it("takes out only what Apple listed, with the space it leaves", async () => {
    // Apple lists one code point each: a flag is two, and a red heart is a heart and an invisible mark.
    expect((await resent("Love ❤️ it\n  🎉 🚀 New: a family 👨‍👩‍👧, a flag 🇺🇸 → “done” ½ • ok", "❤, \ufe0f, 🎉, 🚀, 👨, 👩, 👧, 🇺, 🇸")).words)
      .toBe("Love it\nNew: a family, a flag → “done” ½ • ok");
  });

  it("sends the plain line when nothing is left", async () => {
    expect((await resent("🎉", "🎉")).words).toBe(DEFAULT_WHATS_NEW);
  });

  it("passes on any other refusal", async () => {
    const request = async () => { throw new Error("offline"); };
    await expect(sendWhatsNew({ get: request, request }, { method: "PATCH", path: "/" })).rejects.toThrow("offline");
  });

  it("names a character nobody can see by its code point", () => {
    expect(takenOutLine(["❤", "\ufe0f", "❤"])).toBe("Taken out of What's New, because App Store Connect refuses them: ❤ U+FE0F");
  });
});
