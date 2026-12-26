import { describe, expect, it } from "vitest";
import { createCli } from "../src/cli-core.js";
import { missingFeelRun } from "../src/feel-run.js";

const SHA = "3c1f8921f9ffc5c833eaafb59dca7a99c6deea10";
type Check = [name: string, conclusion: string | null];

/** A checkout at SHA, and what GitHub says ran on it. */
function machine(checks: Check[] | undefined, { dirty = "", git = true, jobs = [] as Check[] } = {}) {
  const ran: string[][] = [];
  const said = (stdout: string, exitCode = 0) => ({ exitCode, stdout, stderr: "" });
  return {
    ran,
    execute: async (argv: string[]) => {
      ran.push(argv);
      if (argv[0] === "git") return argv.includes("status") ? said(dirty) : said(`${SHA}\n`, git ? 0 : 128);
      if (argv[0] === "gh") return checks ? said((argv.join(" ").includes("/jobs") ? jobs : checks).map(([name, conclusion]) => JSON.stringify({ name, conclusion })).join("\n")) : said("", 1);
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
    const upload = async (mac: ReturnType<typeof machine>, kind: string, platform: string) => {
      const out: string[] = [];
      const cli = createCli({ stdout: (s) => out.push(s), stderr: (s) => out.push(s) }, { executeXcodeCommand: mac.execute });
      const code = await cli(["--json", "xcode", "run", "--kind", kind, "--mode", "apply", "--package-path", platform === "ios" ? "A.ipa" : "A.pkg", "--platform", platform, "--api-key", "KEY", "--api-issuer", "issuer", "--why", "a test"]);
      return { code, said: out.join(""), sent: mac.ran.some((argv) => argv[0] === "xcrun") };
    };
    const refused = await upload(machine([]), "altool-upload", "ios");
    expect(refused).toMatchObject({ sent: false, said: expect.stringContaining("feel_not_run") });
    expect(refused.code).not.toBe(0);
    expect(await upload(machine([DUO]), "altool-upload", "ios")).toMatchObject({ code: 0, sent: true });
    expect(await upload(machine([]), "altool-validate", "ios")).toMatchObject({ sent: true });
    expect(await upload(machine([]), "altool-upload", "macos")).toMatchObject({ sent: true });
  });
});
