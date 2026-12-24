import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createCli } from "../src/cli-core.js";
import { missingPermissions } from "../src/signed-app.js";

const PUSH = { "aps-environment": "production" };
type Said = Record<string, unknown> | undefined;

/** A Mac's own tools over a made-up .ipa: what its signature, profile and entitlements file say. */
function mac({ signed, profile, file, app = "Example.app" }: { signed?: Said; profile?: Said; file?: Said; app?: string }) {
  const ran: string[] = [];
  const plist = (value: Said) => ({ exitCode: value ? 0 : 1, stdout: JSON.stringify(value), stderr: "" });
  return {
    ran,
    execute: async (argv: string[]) => {
      ran.push(argv[0]!);
      if (argv[0] === "gh") return { exitCode: 0, stdout: '{"name":"Feel / Example on iPhone Duo","conclusion":"success"}', stderr: "" };
      if (argv[0] === "unzip") await mkdir(join(argv.at(-1)!, "Payload", app), { recursive: true });
      if (argv[0] === "plutil") return plist(argv.at(-1)!.endsWith("signed.plist") ? signed : argv.at(-1)!.endsWith("profile.plist") ? profile : file);
      return { exitCode: 0, stdout: "", stderr: "" };
    }
  };
}

describe("a signed app keeps its permissions", () => {
  it("misses push that its profile allows and its signature lacks", async () => {
    expect(await missingPermissions("A.ipa", undefined, mac({ signed: {}, profile: PUSH }).execute)).toEqual(["aps-environment"]);
    expect(await missingPermissions("A.ipa", undefined, mac({ signed: PUSH, profile: PUSH }).execute)).toEqual([]);
    expect(await missingPermissions("A.ipa", undefined, mac({ signed: {}, profile: {} }).execute)).toEqual([]);
  });

  it("misses whatever the entitlements file asks for, each once", async () => {
    const file = { ...PUSH, "com.apple.developer.applesignin": ["Default"] };
    expect(await missingPermissions("A.ipa", "A.entitlements", mac({ signed: {}, profile: PUSH, file }).execute)).toEqual(Object.keys(file));
    await expect(missingPermissions("A.ipa", "A.entitlements", mac({ signed: {} }).execute)).rejects.toThrow("Could not read the entitlements file A.entitlements");
  });

  it("leaves what it can't read, and a Mac package, to Apple's own checks", async () => {
    expect(await missingPermissions("A.ipa", undefined, mac({ profile: PUSH }).execute)).toEqual([]);
    expect(await missingPermissions("A.ipa", undefined, mac({ signed: {}, profile: PUSH, app: "notes" }).execute)).toEqual([]);
    expect(await missingPermissions("A.ipa", undefined, async () => ({ exitCode: 9, stdout: "", stderr: "" }))).toEqual([]);
    const pkg = mac({});
    expect(await missingPermissions("A.pkg", undefined, pkg.execute)).toEqual([]);
    expect(pkg.ran).toEqual([]);
  });

  it("sends nothing to Apple when a permission is missing", async () => {
    const upload = async (tools: ReturnType<typeof mac>, kind: string) => {
      const out: string[] = [];
      const cli = createCli({ stdout: (s) => out.push(s), stderr: (s) => out.push(s) }, { executeXcodeCommand: tools.execute });
      const code = await cli(["--json", "xcode", "run", "--kind", kind, "--mode", "apply", "--package-path", "A.ipa", "--platform", "ios", "--api-key", "KEY", "--api-issuer", "issuer", "--why", "a test"]);
      return { code, said: out.join("") };
    };
    for (const kind of ["altool-upload", "altool-validate"]) {
      const bad = mac({ signed: {}, profile: PUSH });
      const { code, said } = await upload(bad, kind);
      expect(code).not.toBe(0);
      expect(said).toContain("permission_missing");
      expect(said).toContain("aps-environment");
      expect(bad.ran).not.toContain("xcrun");
    }
    const good = mac({ signed: PUSH, profile: PUSH });
    expect((await upload(good, "altool-upload")).code).toBe(0);
    expect(good.ran).toContain("xcrun");
  });
});
