import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../app-store/run.sh", import.meta.url));

/** Runs the action's script with a made-up kit and gh, and returns what it asked of them. */
async function runAction(input: { answers: { result?: object; error?: object }[]; issues?: object[]; lastRun?: string }) {
  const directory = await mkdtemp(join(tmpdir(), "adk-action-"));
  const calls = join(directory, "calls");
  await writeFile(calls, "");
  for (const [index, answer] of input.answers.entries()) await writeFile(join(directory, `answer-${index}`), JSON.stringify(answer));
  await writeFile(join(directory, "issues"), JSON.stringify(input.issues ?? []));
  await writeFile(join(directory, "listing.json"), JSON.stringify({ version: { whatsNew: ["One", "Two"] } }));
  const tool = async (name: string, body: string) => {
    await writeFile(join(directory, name), `#!/usr/bin/env bash\nprintf '%s\\n' "${name} $*" >> "${calls}"\n${body}\n`);
    await chmod(join(directory, name), 0o755);
  };
  await tool("kit", `n=$(grep -c '^kit store' "${calls}"); f="${directory}/answer-$((n - 1))"; cat "$f"; ! grep -q '"error"' "$f"`);
  await tool("gh", `case "$1 $2" in "issue list") cat "${directory}/issues" ;; "run list") echo "${input.lastRun ?? "completed success"}" ;; esac`);
  const env = {
    PATH: `${directory}:${process.env.PATH}`, KIT: join(directory, "kit"), BUNDLE_ID: "app.example", PLATFORMS: "IOS", LISTING: join(directory, "listing.json"),
    TESTFLIGHT_WORKFLOW: "testflight.yml", GITHUB_REPOSITORY: "example/app", ASC_KEY_ID: "K", ASC_ISSUER_ID: "I", ASC_KEY_BASE64: "a2V5"
  };
  const output = await new Promise<string>((resolve, reject) => execFile(script, { env }, (error, stdout, stderr) => (error ? reject(new Error(stdout + stderr)) : resolve(stdout))));
  const asked = await readFile(calls, "utf8");
  await rm(directory, { recursive: true });
  return { output, asked };
}
const rejected = { result: { state: "rejected", summary: "Rejected.", version: "1.1", submittedDate: "D1" } };
const submitted = { result: { state: "submitted", summary: "1.1 (20) is waiting for review." } };
const rejection = (state: string) => ({ number: 7, state, title: "App Review rejected IOS 1.1", body: "<!-- app-review IOS 1.1 D1 -->" });

describe("the App Store action", () => {
  it("sends the build with the listing's What's New and says what happened", async () => {
    const { output, asked } = await runAction({ answers: [submitted] });
    expect(output).toContain("IOS: 1.1 (20) is waiting for review.");
    expect(asked).toContain("--whats-new One\nTwo --json");
    expect(asked).not.toContain("issue create");
  });

  it("turns a rejection into one issue, holds while it is open, and submits again once it closes", async () => {
    const fresh = await runAction({ answers: [rejected] });
    expect(fresh.asked).toMatch(/issue create .*App Review rejected IOS 1\.1 --body <!-- app-review IOS 1\.1 D1 -->/);
    const held = await runAction({ answers: [rejected], issues: [rejection("OPEN")] });
    expect(held.asked).not.toMatch(/issue create|--rejection-handled/);
    const handled = await runAction({ answers: [rejected, submitted], issues: [rejection("CLOSED")] });
    expect(handled.asked).toContain("--rejection-handled");
    expect(handled.output).toContain("waiting for review");
  });

  it("files one issue for a release that can't be sent, and closes it when it works again", async () => {
    const stuck = { number: 9, state: "OPEN", title: "App Store release is stuck (IOS)", body: "" };
    const failed = { error: { message: "A screenshot is missing" } };
    expect((await runAction({ answers: [failed] })).asked).toMatch(/issue create[\s\S]*> A screenshot is missing/);
    expect((await runAction({ answers: [failed], issues: [stuck] })).asked).not.toContain("issue create");
    expect((await runAction({ answers: [submitted], issues: [stuck] })).asked).toContain("issue close 9");
  });

  it("builds again for a fresh version number, but not after a failed build", async () => {
    const needsBuild = { result: { state: "needs-build", summary: "Build again." } };
    expect((await runAction({ answers: [needsBuild] })).asked).toContain("workflow run testflight.yml");
    expect((await runAction({ answers: [needsBuild], lastRun: "completed failure" })).asked).not.toContain("workflow run");
  });
});
