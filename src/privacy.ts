/**
 * What an app says it collects, against what Apple tells people it collects. The app's own PrivacyInfo.xcprivacy is in
 * every build's commit. Apple's App Privacy answers belong to the app, not to a version, and App Store Connect's API
 * neither shows nor sets them, but the app's public App Store page lists them type by type.
 */
interface Collected { type: string; linked: boolean; tracking: boolean }

const PREFIX = "NSPrivacyCollectedDataType";
const plain = (name: string) => name.toLowerCase().replace(/[^a-z]/g, "");

/** The data types one or more privacy manifests declare. */
function declared(manifests: string): Collected[] {
  // Each type is a dict with no dict inside it.
  return [...manifests.replace(/<!--[\s\S]*?-->/g, "").matchAll(/<dict>((?:(?!<\/?dict>)[\s\S])*)<\/dict>/g)].flatMap(([, entry]) => {
    const type = new RegExp(`<key>${PREFIX}</key>\\s*<string>${PREFIX}(\\w+)</string>`).exec(entry!)?.[1];
    const says = (key: string) => new RegExp(`<key>${PREFIX}${key}</key>\\s*<true\\s*/>`).test(entry!);
    return type ? [{ type, linked: says("Linked"), tracking: says("Tracking") }] : [];
  });
}

const inWords = ({ type, linked }: Collected) =>
  `${type.replace(/([a-z])([A-Z])/g, "$1 $2").replace("Photosor", "Photos or").replace(" Or ", " or ")} (${linked ? "linked to the person" : "not linked to the person"})`;

/** The data types `manifests` declares, in words. */
export const declaredInWords = (manifests: string): string[] => [...new Set(declared(manifests).map(inWords))];

/** Apple's answers on an App Store page: each kind of use, such as DATA_LINKED_TO_YOU, and the types under it. */
function answers(page: string): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  const walk = (value: unknown, kind?: string): void => {
    if (typeof value !== "object" || value === null) return;
    const { identifier, dataTypes } = value as { identifier?: unknown; dataTypes?: unknown };
    const inside = typeof identifier === "string" && identifier.startsWith("DATA_") ? identifier : kind;
    if (inside !== undefined) {
      const types = found.get(inside) ?? new Set();
      found.set(inside, types);
      if (Array.isArray(dataTypes)) dataTypes.forEach((type) => types.add(plain(String(type))));
    }
    Object.values(value).forEach((child) => walk(child, inside));
  };
  const data = /<script[^>]*id="serialized-server-data"[^>]*>([\s\S]*?)<\/script>/.exec(page)?.[1];
  if (data !== undefined) walk(JSON.parse(data));
  return found;
}

/** The data types `manifests` declares that Apple's published answers for this app don't cover, in words. */
export async function missingPrivacyAnswers(appId: string, manifests: string, fetchPage: typeof fetch = fetch): Promise<string[]> {
  const collected = declared(manifests);
  if (collected.length === 0) return [];
  const url = `https://apps.apple.com/us/app/id${appId}`;
  const response = await fetchPage(url);
  const published = response.ok ? answers(await response.text()) : new Map<string, Set<string>>();
  if (published.size === 0) throw new Error(`Apple's App Privacy answers could not be read from ${url} (HTTP ${response.status}), so they can't be compared with what this build collects. Nothing was sent.`);
  const covers = (kind: string, type: string) => published.get(kind)?.has(plain(type)) ?? false;
  return [...new Set(collected.flatMap((data) => {
    const { type, linked, tracking } = data;
    return [
      ...((linked ? covers("DATA_LINKED_TO_YOU", type) : [...published.keys()].some((kind) => covers(kind, type))) ? [] : [inWords(data)]),
      ...(tracking && !covers("DATA_USED_TO_TRACK_YOU", type) ? [inWords(data).replace(/\(.*/, "(used to track)")] : [])
    ];
  }))];
}
