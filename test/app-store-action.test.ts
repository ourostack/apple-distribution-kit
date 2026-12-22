import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../app-store/run.sh", import.meta.url));

/** Runs the action's script with a made-up kit and gh, and returns what it asked of them. */
async function runAction(input: { answers: { result?: object; error?: object }[]; issues?: object[]; tags?: string; issuesFail?: boolean }) {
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
  await tool("gh", `case "$1 $2" in "issue list") ${input.issuesFail ? "exit 1" : `cat "${directory}/issues"`} ;; esac`);
  await tool("git", `printf '%b' "${input.tags ?? "testflight/build-9\\ntestflight/build-20\\n"}"`);
  const env = {
    PATH: `${directory}:${process.env.PATH}`, KIT: join(directory, "kit"), BUNDLE_ID: "app.example", PLATFORMS: "IOS", LISTING: join(directory, "listing.json"),
    BUILD_TAGS: "testflight/", MAIN: "origin/main", GITHUB_REPOSITORY: "example/app", ASC_KEY_ID: "K", ASC_ISSUER_ID: "I", ASC_KEY_BASE64: "a2V5"
  };
  const output = await new Promise<string>((resolve, reject) => execFile(script, { env }, (error, stdout, stderr) => (error ? reject(new Error(stdout + stderr)) : resolve(stdout))));
  const asked = await readFile(calls, "utf8");
  await rm(directory, { recursive: true });
  return { output, asked };
}
const rejected = { result: { state: "rejected", summary: "Rejected.", version: "1.1", build: "B1" } };
const submitted = { result: { state: "submitted", summary: "1.1 (20) is waiting for review." } };
const rejection = (state: string, ...labels: string[]) => ({
  number: 7, state, title: "App Review rejected IOS 1.1", body: "<!-- app-review IOS 1.1 B1 -->", closedAt: "2026-12-22T15:00:00Z", labels: labels.map((name) => ({ name }))
});

// Each test starts several shells, which a loaded machine is slow to do.
describe("the App Store action", { timeout: 60_000 }, () => {
  it("sends a build tagged on main with the listing's What's New, and says what happened", async () => {
    const { output, asked } = await runAction({ answers: [submitted] });
    expect(output).toContain("IOS: 1.1 (20) is waiting for review.");
    expect(asked).toContain("git tag --merged origin/main --list testflight/*");
    expect(asked).toContain("--builds 9,20 ");
    expect(asked).toContain("--whats-new One\nTwo --json");
    expect(asked).not.toContain("issue create");
  });

  it("stops with the reason when no build is tagged, or when it can't read the issues", async () => {
    await expect(runAction({ answers: [submitted], tags: "" })).rejects.toThrow(/No testflight\/<build number> tag on origin\/main/);
    await expect(runAction({ answers: [submitted], issuesFail: true })).rejects.toThrow();
  });

  it("turns a rejection into one issue and holds while it is open", async () => {
    expect((await runAction({ answers: [rejected] })).asked).toMatch(/issue create .*App Review rejected IOS 1\.1 --body <!-- app-review IOS 1\.1 B1 -->/);
    expect((await runAction({ answers: [rejected], issues: [rejection("OPEN")] })).asked).not.toMatch(/issue create|--rejection-handled/);
  });

  it("sends again once the issue closes, and never reuses an answer for a second rejection", async () => {
    const handled = await runAction({ answers: [rejected, submitted], issues: [rejection("CLOSED")] });
    expect(handled.asked).toContain("--rejection-handled 2026-12-22T15:00:00Z --json");
    expect(handled.asked).toContain("issue edit 7 -R example/app --add-label resubmitted");
    expect((await runAction({ answers: [rejected, submitted], issues: [rejection("CLOSED", "same-build")] })).asked).toContain("--same-build");
    const waiting = await runAction({ answers: [rejected, rejected], issues: [rejection("CLOSED")] });
    expect(waiting.asked).not.toMatch(/issue (create|edit)/);
    const again = await runAction({ answers: [rejected], issues: [rejection("CLOSED", "resubmitted")] });
    expect(again.asked).toContain("issue create");
    expect(again.asked).not.toContain("--rejection-handled");
  });

  it("files one issue for a release that can't be sent, and closes it when it works again", async () => {
    const stuck = { number: 9, state: "OPEN", title: "App Store release is stuck (IOS)", body: "", labels: [] };
    const failed = { error: { message: "A screenshot is missing" } };
    expect((await runAction({ answers: [failed] })).asked).toMatch(/issue create[\s\S]*> A screenshot is missing/);
    expect((await runAction({ answers: [{ result: { state: "needs-build", summary: "Build again." } }] })).asked).toMatch(/issue create[\s\S]*> Build again\./);
    expect((await runAction({ answers: [failed], issues: [stuck] })).asked).not.toContain("issue create");
    expect((await runAction({ answers: [submitted], issues: [stuck] })).asked).toContain("issue close 9");
  });
});
