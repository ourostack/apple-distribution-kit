import { describe, expect, it } from "vitest";
import { createCli } from "../src/cli-core.js";
import { missingFeelRun } from "../src/feel-run.js";

const SHA = "3c1f8921f9ffc5c833eaafb59dca7a99c6deea10";
type Check = [name: string, conclusion: string | null, completed_at?: string];

/** A checkout at SHA, and what GitHub says ran on it. */
function machine(checks: Check[] | undefined, { dirty = "", git = true, jobs = [] as Check[] } = {}) {
  const ran: string[][] = [];
  const said = (stdout: string, exitCode = 0) => ({ exitCode, stdout, stderr: "" });
  return {
    ran,
    execute: async (argv: string[]) => {
      ran.push(argv);
      if (argv[0] === "git") return argv.includes("status") ? said(dirty) : said(`${SHA}\n`, git ? 0 : 128);
      if (argv[0] === "gh") return checks ? said((argv.join(" ").includes("/jobs") ? jobs : checks).map(([name, conclusion, completed_at = "2026-12-26T18:00:00Z"]) => JSON.stringify({ name, conclusion, completed_at: conclusion && completed_at })).join("\n")) : said("", 1);
      return said("");
    }
  };
}

const DUO: Check = ["Ouro Feel / Poopalz on iPhone Duo", "success"];

describe("an iPhone build goes up only after Ouro Feel passed on its commit", () => {
  it("passes when the folded Duo and every other phone passed", async () => {
    const mac = machine([DUO, ["Ouro Feel / Poopalz on iPhone Air", "success"], ["CI / Lint", "failure"]]);
    expect(await missingFeelRun(mac.execute)).toBeUndefined();
    expect(mac.ran.find((argv) => argv[0] === "gh")!.join(" ")).toContain(`commits/${SHA}/check-runs`);
  });

  it("names what is missing", async () => {
    expect(await missingFeelRun(machine([["CI / Lint", "success"]]).execute)).toContain("has not run on an iPhone Duo");
    expect(await missingFeelRun(machine([["Ouro Feel / Poopalz on iPhone Duo", null]]).execute)).toContain("has not run on an iPhone Duo");
    expect(await missingFeelRun(machine([DUO, ["Ouro Feel / Poopalz on iPhone Air", "failure"]]).execute)).toContain("Poopalz on iPhone Air");
  });

  it("counts a phone that passed on a fresh runner", async () => {
    expect(await missingFeelRun(machine([["Feel / A on iPhone Duo, on a fresh runner", "success"]]).execute)).toBeUndefined();
  });

  it("goes by each phone's newest result, and names a failure that a newer pass overtook", async () => {
    // Poopalz 69445d2, 26 December 2026: the test Mac lost GitHub at 20:27, and the next run passed at 20:48.
    const lost: Check = [`Ouro Feel / Poopalz on iPhone Duo, on a fresh runner at ${SHA}`, "failure", "2026-12-26T20:27:04Z"];
    const again: Check = [`Ouro Feel / Poopalz on iPhone Duo at ${SHA}`, "success", "2026-12-26T20:48:00Z"];
    const warned: string[] = [];
    const ask = (checks: Check[], jobs: Check[]) => missingFeelRun(machine(checks, { jobs }).execute, "52004091971", (text) => warned.push(text));
    expect(await ask([lost], [again])).toBeUndefined();
    expect(warned).toEqual([expect.stringContaining(`${lost[0]} (2026-12-26T20:27:04Z)`)]);
    expect(await missingFeelRun(machine([lost, again]).execute)).toBeUndefined();
    // A newer failure still blocks, whatever order GitHub lists them in, and so does a phone nobody tried again.
    expect(await ask([[again[0], "timed_out", "2026-12-26T21:00:00Z"], again], [])).toContain("Ouro Feel failed");
    expect(await ask([lost, [`Feel / Poopalz on iPhone Air at ${SHA}`, "failure"]], [again])).toContain("iPhone Air");
    // A run that's still going, or was stopped, says nothing yet.
    expect(await ask([lost, [again[0], null], [again[0], "cancelled", "2026-12-26T21:00:00Z"]], [])).toContain("Ouro Feel failed");
  });

  it("counts a run for this commit wherever GitHub filed it, and never one for another", async () => {
    const at = (sha: string): Check => [`Feel / A on iPhone Duo at ${sha}`, "success"], other = "f".repeat(40);
    expect(await missingFeelRun(machine([], { jobs: [at(SHA)] }).execute, "7")).toBeUndefined();
    expect(await missingFeelRun(machine([at(SHA)]).execute, "")).toBeUndefined();
    expect(await missingFeelRun(machine([at(other), at("main")], { jobs: [at(other), DUO] }).execute, "7")).toContain("has not run on an iPhone Duo");
    expect(await missingFeelRun(machine([DUO], { jobs: [[`Feel / A on iPhone Air at ${SHA}`, "failure"]] }).execute, "7")).toContain("iPhone Air");
  });

  it("refuses what it can't tie to a commit", async () => {
    expect(await missingFeelRun(machine([DUO], { dirty: " M App.swift\nM  Package.resolved\n" }).execute)).toMatch(/changes that are not in a commit.*: App\.swift, Package\.resolved\.$/);
    expect(await missingFeelRun(machine([DUO], { git: false }).execute)).toContain("Run this in the app's checkout");
    expect(await missingFeelRun(machine(undefined).execute)).toContain("GitHub did not say");
  });

  it("sends nothing to Apple without one, and asks only of iPhone uploads", async () => {
    const upload = async (mac: ReturnType<typeof machine>, kind: string, platform: string, ...more: string[]) => {
      const out: string[] = [];
      const cli = createCli({ stdout: (s) => out.push(s), stderr: (s) => out.push(s) }, { executeXcodeCommand: mac.execute });
      const code = await cli(["--json", "xcode", "run", "--kind", kind, "--mode", "apply", "--package-path", platform === "ios" ? "A.ipa" : "A.pkg", "--platform", platform, "--api-key", "KEY", "--api-issuer", "issuer", "--why", "a test", ...more]);
      return { code, said: out.join(""), sent: mac.ran.some((argv) => argv[0] === "xcrun") };
    };
    const refused = await upload(machine([]), "altool-upload", "ios");
    expect(refused).toMatchObject({ sent: false, said: expect.stringContaining("feel_not_run") });
    expect(refused.code).not.toBe(0);
    expect(await upload(machine([DUO]), "altool-upload", "ios")).toMatchObject({ code: 0, sent: true });
    const retried = await upload(machine([["Poopalz on iPhone Duo", "failure", "2026-12-26T17:00:00Z"], DUO]), "altool-upload", "ios");
    expect(retried).toMatchObject({ code: 0, sent: true, said: expect.stringContaining("Warning: Ouro Feel failed") });
    expect(await upload(machine([]), "altool-validate", "ios")).toMatchObject({ sent: true });
    expect(await upload(machine([]), "altool-upload", "macos")).toMatchObject({ sent: true });
    // The TestFlight workflow uploads beside Ouro Feel, and asks before it gives the build to anyone.
    expect(await upload(machine([]), "altool-upload", "ios", "--feel-later")).toMatchObject({ code: 0, sent: true });
    expect(await upload(machine([], { dirty: " M App.swift\n" }), "altool-upload", "ios", "--feel-later")).toMatchObject({ sent: false, said: expect.stringContaining("not in a commit") });
    expect(await upload(machine([]), "altool-upload", "macos", "--feel-later")).toMatchObject({ code: 2, sent: false });
  });
});
