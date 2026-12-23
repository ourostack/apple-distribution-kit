import { AppStoreConnectError, type AppStoreConnectClient, type AppStoreConnectRequest } from "./asc.js";

export const DEFAULT_WHATS_NEW = "Fixes and improvements.";

/**
 * Sends a request, and when Apple refuses characters in its What's New, sends it again without them. Apple's answer
 * lists every refused character, one code point each, so the kit keeps no list of its own: 💪 is refused, → is not.
 */
export async function sendWhatsNew(client: AppStoreConnectClient, request: AppStoreConnectRequest): Promise<{ result: unknown; takenOut: string[] }> {
  try {
    return { result: await client.request(request), takenOut: [] };
  } catch (error) {
    const listed = error instanceof AppStoreConnectError ? /Text for whatsNew contains invalid characters:'\[(.+)\]'/su.exec(error.message)?.[1] : undefined;
    if (listed === undefined) throw error;
    const takenOut = listed.split(", ");
    const { data } = request.body as { data: { attributes: { whatsNew: string } } };
    const whatsNew = without(data.attributes.whatsNew, takenOut) || DEFAULT_WHATS_NEW;
    return { result: await client.request({ ...request, body: { data: { ...data, attributes: { ...data.attributes, whatsNew } } } }), takenOut };
  }
}

/** One line on what was taken out. A character nobody can see is given by its code point. */
export function takenOutLine(takenOut: readonly string[]): string {
  const names = [...new Set(takenOut)].map((character) => character.replace(/[\p{C}\p{M}]/u, (hidden) => `U+${codePoint(hidden).toUpperCase()}`));
  return `Taken out of What's New, because App Store Connect refuses them: ${names.join(" ")}`;
}

/** Takes the characters out with the space before them (or after, at the start of a line), and any joiner between them. */
function without(text: string, characters: readonly string[]): string {
  const one = `[${characters.map((character) => `\\u{${codePoint(character)}}`).join("")}]\\u200d?`;
  return text.replace(new RegExp(`^[ \\t]*(?:${one}[ \\t]*)+|[ \\t]*(?:${one})+`, "gmu"), "").trim();
}

const codePoint = (character: string) => character.codePointAt(0)!.toString(16);
