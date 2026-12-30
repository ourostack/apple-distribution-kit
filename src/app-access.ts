import { AppStoreConnectError, createAppStoreConnectClient, loadAscAuth, type AppStoreConnectClient } from "./asc.js";
import type { Capability } from "./capabilities.js";
import { listAll } from "./signing.js";

type Row = Record<string, unknown>;

/** What a change to an app's access did: nothing because it was so already, nothing because it was a preview, or the change. */
export interface AccessResult {
  state: "already" | "planned" | "done";
  summary: string;
  /** Whether Apple's own list shows it now, read after the change. */
  confirmed: boolean;
}

/** `ready` is true only once Apple shows that the person has the app in TestFlight, not when they were only invited. */
export interface TesterResult extends AccessResult {
  ready: boolean;
}

/** A change that wasn't made: a value that is wrong, or one Apple refused. */
export class AccessError extends Error {
  readonly code: "invalid_value" | "apple_refused";

  constructor(code: "invalid_value" | "apple_refused", message: string, cause?: unknown) {
    super(message, { cause });
    this.code = code;
  }
}

interface ConfigInput {
  configPath: string;
  baseUrl?: string | undefined;
}

export interface EnableCapabilityInput {
  bundleId: string;
  capability: Capability;
  dryRun?: boolean;
}

export interface AddTesterInput {
  bundleId: string;
  email: string;
  group: string;
  dryRun?: boolean;
}

const attributes = (row: Row) => row.attributes as Row;
const same = (a: unknown, b: string) => String(a).toLowerCase() === b.toLowerCase();

/** These three come in kinds. The kind is sent and reported, so it never depends on Apple's default. */
const SETTINGS: Partial<Record<Capability, readonly [key: string, option: string]>> = {
  APPLE_ID_AUTH: ["APPLE_ID_AUTH_APP_CONSENT", "PRIMARY_APP_CONSENT"],
  DATA_PROTECTION: ["DATA_PROTECTION_PERMISSION_LEVEL", "COMPLETE_PROTECTION"],
  ICLOUD: ["ICLOUD_VERSION", "XCODE_6"]
};

const STILL_TO_DO: Partial<Record<Capability, string>> = {
  APP_GROUPS: "Then choose the app's groups in Xcode, or on developer.apple.com under Identifiers.",
  APPLE_PAY: "Then choose the app's merchant ids in Xcode, or on developer.apple.com under Identifiers.",
  ICLOUD: "Then choose the app's iCloud containers in Xcode, or on developer.apple.com under Identifiers.",
  PUSH_NOTIFICATIONS: "To send notifications, the app's server also needs a push key: `developer keys plan --service apns`, then `developer keys apply`, make one."
};

/** Turns on a capability for an app's bundle id. One that is on already is left as it is. */
export async function enableCapability(client: AppStoreConnectClient, input: EnableCapabilityInput): Promise<AccessResult> {
  const { bundleId, capability } = input;
  // Apple's filter also gives ids that only start the same, such as the app's widget.
  const bundle = (await listAll(client, "/v1/bundleIds", { "filter[identifier]": bundleId, limit: "200" })).find((row) => attributes(row).identifier === bundleId);
  if (!bundle) throw new AccessError("invalid_value", `No bundle id ${bundleId} is registered on this Apple account. \`asc get --path /v1/bundleIds\` lists them. Nothing was changed.`);
  const isOn = async () =>
    (await listAll(client, `/v1/bundleIds/${encodeURIComponent(String(bundle.id))}/bundleIdCapabilities`, {})).some((row) => attributes(row).capabilityType === capability);
  const setting = SETTINGS[capability];
  const as = setting ? ` with ${setting[1]}` : "";
  const after = [
    "Provisioning profiles made for the app before the change are invalid for everyone who builds it: `signing profiles` makes new ones.",
    ...(STILL_TO_DO[capability] ? [STILL_TO_DO[capability]] : [])
  ].join(" ");
  if (await isOn()) return { state: "already", summary: `${capability} is already on for ${bundleId}. Nothing was changed. ${after}`, confirmed: true };
  if (input.dryRun) return { state: "planned", summary: `Would turn on ${capability} for ${bundleId}${as}. ${after} Nothing was changed.`, confirmed: false };

  await change(client, "/v1/bundleIdCapabilities", {
    type: "bundleIdCapabilities",
    attributes: { capabilityType: capability, ...(setting ? { settings: [{ key: setting[0], options: [{ key: setting[1] }] }] } : {}) },
    relationships: { bundleId: { data: { type: "bundleIds", id: bundle.id } } }
  });
  return done(isOn, `Turned on ${capability} for ${bundleId}${as}. ${after}`);
}

/** Adds a person to one of an app's TestFlight groups and sends Apple's invitation, again for someone who hasn't accepted it. */
export async function addTester(client: AppStoreConnectClient, input: AddTesterInput): Promise<TesterResult> {
  const { bundleId, email } = input;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AccessError("invalid_value", `${email} is not an email address. Nothing was changed.`);
  const app = (await listAll(client, "/v1/apps", { "filter[bundleId]": bundleId, limit: "200" })).find((row) => attributes(row).bundleId === bundleId);
  if (!app) throw new AccessError("invalid_value", `App Store Connect has no app with the bundle id ${bundleId}. \`asc get --path /v1/apps\` lists them. Nothing was changed.`);
  const groups = await listAll(client, `/v1/apps/${encodeURIComponent(String(app.id))}/betaGroups`, { limit: "200" });
  const group = groups.find((row) => attributes(row).name === input.group);
  if (!group) {
    const names = groups.map((row) => `"${String(attributes(row).name)}"`).join(", ");
    throw new AccessError("invalid_value", `${bundleId} has no TestFlight group named "${input.group}". ${names ? `It has ${names}.` : "It has no groups yet: `testflight publish` makes the ones in the manifest."} Nothing was changed.`);
  }
  const findTester = async (query: Record<string, string> = {}) =>
    (await listAll(client, "/v1/betaTesters", { "filter[email]": email, ...query, limit: "200" })).find((row) => same(attributes(row).email, email));
  const inGroup = () => findTester({ "filter[betaGroups]": String(group.id) });
  const internal = attributes(group).isInternalGroup === true;
  const where = `the ${internal ? "internal" : "external"} TestFlight group "${input.group}" of ${bundleId}`;
  const invite = async (tester: Row) => {
    try {
      await change(client, "/v1/betaTesterInvitations", {
        type: "betaTesterInvitations",
        relationships: { betaTester: { data: { type: "betaTesters", id: tester.id } }, app: { data: { type: "apps", id: app.id } } }
      });
      return `Invite sent, not ready: ${ACCEPT}`;
    } catch (error) {
      return `Not ready: the invitation wasn't confirmed. ${sentence(error)} If the group has no build to test yet, run this again once it does.`;
    }
  };
  const member = await inGroup();
  if (member) {
    const summary = `${email} is already in ${where}.`;
    if (hasApp(member)) return { state: "already", summary: `${summary} Ready: they have the app in TestFlight. Nothing was changed.`, confirmed: true, ready: true };
    if (input.dryRun) return { state: "planned", summary: `${summary} They haven't accepted yet. Would send Apple's invitation again. Nothing was changed.`, confirmed: true, ready: false };
    return { state: "done", summary: `${summary} ${await invite(member)}`, confirmed: true, ready: false };
  }

  const after = `Would also send Apple's invitation: ${ACCEPT}`;
  const usersOnly = "Only people who are users of this App Store Connect account can join an internal group.";
  if (input.dryRun) return { state: "planned", summary: `Would add ${email} to ${where}. ${after}${internal ? ` ${usersOnly}` : ""} Nothing was changed.`, confirmed: false, ready: false };

  try {
    await change(client, "/v1/betaTesters", {
      type: "betaTesters",
      attributes: { email },
      relationships: { betaGroups: { data: [{ type: "betaGroups", id: group.id }] } }
    }).catch(async (error: unknown) => {
      // Apple refuses to make a tester it has already, for example from another app. That one can join the group.
      const known = conflict(error) ? await findTester() : undefined;
      if (!known) throw error;
      await change(client, `/v1/betaGroups/${encodeURIComponent(String(group.id))}/relationships/betaTesters`, [{ type: "betaTesters", id: known.id }]);
    });
  } catch (error) {
    if (internal && conflict(error)) throw new AccessError("apple_refused", `${sentence(error)} ${usersOnly}`, error);
    throw error;
  }
  let added: Row | undefined;
  const result = await done(async () => (added = await inGroup()) !== undefined, `Added ${email} to ${where}.`);
  if (!added) return { ...result, summary: `${result.summary} Not ready: no invitation was sent yet. Running it again sends it.`, ready: false };
  const ready = hasApp(added);
  return { ...result, summary: `${result.summary} ${ready ? "Ready: they have the app in TestFlight." : await invite(added)}`, ready };
}

const ACCEPT = "the app shows in their TestFlight only after they open Apple's email on their device and accept.";
const hasApp = (tester: Row) => ["ACCEPTED", "INSTALLED"].includes(String(attributes(tester).state));

/** Sends one change. When Apple's answer is lost, it may have gone through, and running it again is safe. */
async function change(client: AppStoreConnectClient, path: string, data: unknown): Promise<void> {
  try {
    await client.request({ method: "POST", path, body: { data } });
  } catch (error) {
    if (refused(error)) throw new AccessError("apple_refused", sentence(error), error);
    throw new Error(`${sentence(error)} It may have gone through. Run it again: it changes nothing that is already done.`, { cause: error });
  }
}

const refused = (error: unknown) => error instanceof AppStoreConnectError && error.status >= 400 && error.status < 500 && error.status !== 429;
const conflict = (error: unknown) => error instanceof AccessError && [409, 422].includes((error.cause as AppStoreConnectError).status);
const sentence = (error: unknown) => `${(error as Error).message.replace(/\.$/, "")}.`;

/** Apple has accepted the change by now, so a check that fails or doesn't show it yet is no failure. */
async function done(check: () => Promise<boolean>, summary: string): Promise<AccessResult> {
  const confirmed = await check().catch(() => false);
  return { state: "done", summary: confirmed ? summary : `${summary} Apple accepted the change, but its list doesn't confirm it yet. Run it again in a minute to check.`, confirmed };
}

export async function enableCapabilityFromConfig({ configPath, baseUrl, ...input }: EnableCapabilityInput & ConfigInput): Promise<AccessResult> {
  return enableCapability(await clientFrom(configPath, baseUrl), input);
}

export async function addTesterFromConfig({ configPath, baseUrl, ...input }: AddTesterInput & ConfigInput): Promise<TesterResult> {
  return addTester(await clientFrom(configPath, baseUrl), input);
}

async function clientFrom(configPath: string, baseUrl: string | undefined): Promise<AppStoreConnectClient> {
  return createAppStoreConnectClient({ auth: await loadAscAuth(configPath), baseUrl, retry: { attempts: 4 } });
}
