import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RawCommandResult } from "./xcode-runner.js";

const PUSH = "aps-environment";

/**
 * The permissions an app asks for that its signature lacks, read from the .ipa itself. An archive made unsigned loses its
 * entitlements, and an export signs without them and says nothing: the app installs, and no notification ever reaches it.
 *
 * It asks for what `entitlements` lists, and always for push when its own provisioning profile allows it. Only the main app
 * is read: an extension rightly has fewer. A file that can't be read is left for Apple's own checks.
 */
export async function missingPermissions(
  packagePath: string,
  entitlements: string | undefined,
  execute: (argv: string[]) => Promise<RawCommandResult>
): Promise<string[]> {
  if (!packagePath.endsWith(".ipa")) return [];
  const folder = await mkdtemp(join(tmpdir(), "signed-app-"));
  const read = async (file: string, ...at: string[]): Promise<Record<string, unknown> | undefined> => {
    const said = await execute(["plutil", ...(at.length ? ["-extract", ...at, "json"] : ["-convert", "json"]), "-o", "-", file]);
    return said.exitCode === 0 ? (JSON.parse(said.stdout) as Record<string, unknown>) : undefined;
  };
  try {
    await execute(["unzip", "-q", packagePath, "Payload/*", "-d", folder]);
    const payload = join(folder, "Payload");
    const name = (await readdir(payload).catch(() => [])).find((entry) => entry.endsWith(".app"));
    if (!name) return [];
    const app = join(payload, name);
    const signature = join(folder, "signed.plist");
    const profile = join(folder, "profile.plist");
    await execute(["codesign", "-d", "--entitlements", signature, "--xml", app]);
    await execute(["security", "cms", "-D", "-i", join(app, "embedded.mobileprovision"), "-o", profile]);
    const signed = await read(signature);
    if (!signed) return [];
    const allowed = (await read(profile, "Entitlements")) ?? {};
    const wanted = entitlements ? await read(entitlements) : {};
    if (!wanted) throw new Error(`Could not read the entitlements file ${entitlements}`);
    return [...new Set([...Object.keys(wanted), ...(PUSH in allowed ? [PUSH] : [])])].filter((key) => !(key in signed));
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
