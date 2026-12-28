import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../app-store/run.sh", import.meta.url));

/** Runs the action's script with a made-up kit and gh, and returns what it asked of them. */
async function runAction(input: { answers: { result?: object; error?: object }[]; issues?: object[]; tags?: string; fixedTags?: string; closedBy?: string; issuesFail?: boolean; longReviews?: object[]; longReviewsFail?: string; shallow?: boolean; noListing?: boolean; ownListings?: boolean; env?: Record<string, string> }) {
  const directory = await mkdtemp(join(tmpdir(), "adk-action-"));
  const calls = join(directory, "calls");
  await writeFile(calls, "");
  for (const [index, answer] of input.answers.entries()) await writeFile(join(directory, `answer-${index}`), JSON.stringify(answer));
  await writeFile(join(directory, "issues"), JSON.stringify(input.issues ?? []));
  await writeFile(join(directory, "long-reviews"), JSON.stringify(input.longReviews ?? []));
  if (!input.noListing) await writeFile(join(directory, "listing.json"), JSON.stringify({ version: { versionString: "1.1", whatsNew: ["One", "Two"] } }));
  const tool = async (name: string, body: string) => {
    await writeFile(join(directory, name), `#!/usr/bin/env bash\nprintf '%s\\n' "${name} $*" >> "${calls}"\n${body}\n`);
    await chmod(join(directory, name), 0o755);
  };
  await tool("kit", `own=$(sed -n 's/.*--build-listings \\([^ ]*\\).*/\\1/p' <<< "$*"); [[ -z "$own" ]] || echo "own listings: $(ls "$own")" >> "${calls}"; m=$(sed -n 's/.*--privacy-manifests \\([^ ]*\\).*/\\1/p' <<< "$*"); echo "collects: $(cat "$m"/*)" >> "${calls}"; n=$(grep -c '^kit store' "${calls}"); f="${directory}/answer-$((n - 1))"; cat "$f"; ! grep -q '"error"' "$f"`);
  await tool("gh", `${input.longReviewsFail ? `case "$*" in *${input.longReviewsFail}*) exit 1 ;; esac; ` : ""}case "$*" in "issue list "*"--label long-review --state all"*) cat "${directory}/long-reviews"; exit ;; esac; case "$1 $2" in "issue list") ${input.issuesFail ? "exit 1" : `cat "${directory}/issues"`} ;; "api graphql") echo "${input.closedBy ?? ""}" ;; esac`);
  await tool("git", `case "$*" in rev-parse*) echo ${input.shallow ?? false} ;; *ls-tree*testflight/20) printf 'App/PrivacyInfo.xcprivacy\\nREADME.md\\n' ;; *ls-tree*) ;; "show testflight/20:App/PrivacyInfo.xcprivacy") echo "<dict/>" ;; show*) ${input.ownListings ? `case "$2" in testflight/20:*) echo '{"version":{}}' ;; *) exit 128 ;; esac` : "exit 128"} ;; *cat-file*unknown*) exit 1 ;; *cat-file*) ;; *--contains*) printf '%b' "${input.fixedTags ?? ""}" ;; *) printf '%b' "${input.tags ?? "testflight/9\\ntestflight/20\\ntestflight/old-3\\n"}" ;; esac`);
  const env = {
    PATH: `${directory}:${process.env.PATH}`, KIT: join(directory, "kit"), BUNDLE_ID: "app.example", PLATFORMS: "IOS", LISTING: join(directory, "listing.json"),
    BUILD_TAGS: "testflight/", MAIN: "origin/main", GITHUB_REPOSITORY: "example/app", ASC_KEY_ID: "K", ASC_ISSUER_ID: "I", ASC_KEY_BASE64: "a2V5", ...input.env
  };
  const output = await new Promise<string>((resolve, reject) => execFile(script, { env }, (error, stdout, stderr) => (error ? reject(new Error(stdout + stderr)) : resolve(stdout))));
  const asked = await readFile(calls, "utf8");
  await rm(directory, { recursive: true });
  return { output, asked };
}
const rejected = { result: { state: "rejected", summary: "Rejected.", version: "1.1" } };
const submitted = { result: { state: "submitted", summary: "1.1 (20) is waiting for review." } };
const rejection = (state: string, ...labels: string[]) => ({
  number: 7, state, title: "App Review rejected IOS 1.1", body: "<!-- app-review IOS -->", labels: labels.map((name) => ({ name }))
});

// Each test starts several shells, which a loaded machine is slow to do.
describe("the App Store action", { timeout: 60_000 }, () => {
  it("sends a build tagged on main with the listing's What's New, and says what happened", async () => {
    const { output, asked } = await runAction({ answers: [submitted] });
    expect(output).toContain("IOS: 1.1 (20) is waiting for review.");
    expect(asked).toContain("git tag --merged origin/main --list testflight/*");
    expect(asked).toContain("--builds 9,20 ");
    expect(asked).toMatch(/--listing \S+\/listing\.json --privacy-manifests \S+ --build-listings \S+ --json/);
    expect(asked).not.toContain("issue create");
  });

  it("gives the kit each build's own listing, and only today's once a rejection is answered", async () => {
    const { asked } = await runAction({ answers: [submitted], ownListings: true });
    expect(asked).toMatch(/--listing \S+ --privacy-manifests \S+ --build-listings \S+ --json/);
    expect(asked).toContain("own listings: 20.json");
    expect(asked).toContain("collects: <dict/>");
    // The second is a resend that stopped half way: Apple no longer calls the version rejected.
    for (const answers of [[rejected, submitted], [submitted]]) {
      const answered = await runAction({ answers, issues: [rejection("CLOSED")], ownListings: true });
      expect(answered.asked).toContain("--listing ");
      expect(answered.asked).not.toContain("--build-listings");
    }
  });

  it("sends the whole listing and its screenshots only when asked, and says which pictures stayed", async () => {
    expect((await runAction({ answers: [submitted] })).asked).not.toMatch(/whole-listing|screenshots/);
    const left = { result: { ...submitted.result, picturesLeftAlone: ["APP_DESKTOP"] } };
    const { output, asked } = await runAction({ answers: [left], env: { WHOLE_LISTING: "true", SCREENSHOTS: "/some/pictures" } });
    expect(asked).toMatch(/kit store release .*--screenshots \/some\/pictures --whole-listing /);
    expect(output).toContain("::warning::");
  });

  it("previews the listing for each platform without sending anything, and fails when it can't", async () => {
    const env = { PREVIEW: "true", PLATFORMS: "IOS MAC_OS", SCREENSHOTS: "/some/pictures" };
    const same = { result: { summary: "The same." } };
    const { output, asked } = await runAction({ answers: [same, same], env });
    expect(asked).toMatch(/kit store preview-listing .*--platform IOS .*--screenshots \/some\/pictures/);
    expect(asked).toContain("--platform MAC_OS");
    expect(asked).not.toMatch(/store release|gh /);
    expect(output).toContain("MAC_OS: ");
    await expect(runAction({ answers: [{ error: { message: "Apple is down" } }], env })).rejects.toThrow();
  });

  it("warns when What's New is the plain line, and sends without a listing when the app has none", async () => {
    const plain = { result: { state: "submitted", summary: "1.1 (20) is waiting for review. What's New reads the plain line in en-US.", plainWhatsNew: ["en-US"] } };
    const { output, asked } = await runAction({ answers: [plain], noListing: true });
    expect(output).toContain("::warning::IOS: 1.1 (20) is waiting for review. What's New reads the plain line in en-US.");
    expect(asked).not.toContain("--listing");
    expect((await runAction({ answers: [submitted] })).output).not.toContain("::warning::");
    expect((await runAction({ answers: [{ result: { ...submitted.result, takenOut: ["💪"] } }] })).output).toContain("::warning::");
    expect((await runAction({ answers: [{ result: { ...submitted.result, notGivenToTesters: "refused" } }] })).output).toContain("::warning::");
  });

  it("sends no build when none is tagged, and stops without the history or the issues", async () => {
    await expect(runAction({ answers: [submitted], shallow: true })).rejects.toThrow(/fetch-depth: 0/);
    expect((await runAction({ answers: [submitted], tags: "" })).asked).toContain("--builds 0 ");
    await expect(runAction({ answers: [submitted], issuesFail: true })).rejects.toThrow();
  });

  it("turns a rejection into one issue and holds while it is open", async () => {
    expect((await runAction({ answers: [rejected] })).asked).toMatch(/issue create .*App Review rejected IOS 1\.1 --body <!-- app-review IOS -->/);
    expect((await runAction({ answers: [rejected], issues: [rejection("OPEN")] })).asked).not.toMatch(/issue create|--rejection-handled/);
  });

  it("has a first version's rejection say to check the privacy answers, which nothing compares yet", async () => {
    const body = async (privacyToCheck?: string[]) => (await runAction({ answers: [{ result: { ...rejected.result, privacyToCheck } }] })).asked;
    expect(await body(["Name (linked to the person)", "Photos or Videos (linked to the person)"])).toMatch(/Connect's\.\n\n {3}Then check the privacy answers yourself\..*now declares: Name \(linked to the person\), Photos or Videos \(linked to the person\)\.\n3\. Close/);
    expect(await body([])).toMatch(/Then check the privacy answers yourself\..*will be sent\.\n3\. Close/);
    expect(await body()).not.toContain("privacy answers");
  });

  it("sends the newest build when the issue is closed by hand", async () => {
    const { asked } = await runAction({ answers: [rejected, submitted], issues: [rejection("CLOSED")] });
    expect(asked).toMatch(/--builds 9,20 [\s\S]*--rejection-handled --json/);
    expect(asked).toContain("issue edit 7 -R example/app --add-label resubmitted");
  });

  it("sends only builds that contain the pull request that closed the issue", async () => {
    const fixed = await runAction({ answers: [rejected, submitted], issues: [rejection("CLOSED")], closedBy: "abc123", fixedTags: "testflight/20\\n" });
    expect(fixed.asked).toMatch(/--builds 20 [\s\S]*--rejection-handled/);
    const notBuiltYet = await runAction({ answers: [rejected, rejected], issues: [rejection("CLOSED")], closedBy: "abc123" });
    expect(notBuiltYet.asked).toMatch(/--builds 0 [\s\S]*--rejection-handled/);
    expect(notBuiltYet.asked).not.toMatch(/issue (create|edit)/);
    const unreadable = await runAction({ answers: [rejected, rejected], issues: [rejection("CLOSED")], closedBy: "unknown", fixedTags: "testflight/20\\n" });
    expect(unreadable.asked).toMatch(/--builds 0 /);
  });

  it("finishes a first version's resend that stopped half way, when Apple no longer calls it rejected", async () => {
    const unfinished = { result: { state: "not-approved-yet", summary: "Nothing was sent." } };
    const { asked } = await runAction({ answers: [unfinished, submitted], issues: [rejection("CLOSED")] });
    expect(asked).toMatch(/--builds 9,20 [\s\S]*--first --rejection-handled --json/);
    expect(asked).toContain("--add-label resubmitted");
    // Nothing went out, so the issue still answers for the build that will.
    const held = await runAction({ answers: [unfinished, { result: { state: "held", summary: "Nothing was sent." } }], issues: [rejection("CLOSED")], closedBy: "abc123" });
    expect(held.asked).toMatch(/--builds 0 [\s\S]*--first --rejection-handled/);
    expect(held.asked).not.toContain("--add-label");
    const quiet = await runAction({ answers: [unfinished], issues: [rejection("CLOSED", "resubmitted")] });
    expect(quiet.asked).not.toMatch(/--first|issue (create|edit)/);
  });

  it("never reuses an answer for a second rejection, and closes an issue answered in App Store Connect", async () => {
    const again = await runAction({ answers: [rejected], issues: [rejection("CLOSED", "resubmitted")] });
    expect(again.asked).toContain("issue create");
    expect(again.asked).not.toContain("--rejection-handled");
    const byHand = await runAction({ answers: [submitted], issues: [rejection("OPEN")] });
    expect(byHand.asked).toMatch(/issue edit 7 .*resubmitted[\s\S]*issue close 7/);
  });

  it("tells an agent once about a review that takes much longer than normal, without holding releases", async () => {
    const longReview = { version: "1.3.2", submitted: "2026-12-24T05:43:41Z", submission: "sub-1", waited: "3 days", normal: "Apple says so.", waiting: "1.3.5 (184)" };
    const left = { state: "under-review", version: "1.3.2", summary: "1.3.2 is IN_REVIEW, so it was left alone." };
    const late = { result: { ...left, longReview } };
    const told = (state: string, submitted = longReview.submitted) => ({ number: 12, state, title: "", labels: [], body: `<!-- long-review IOS 1.3.2 ${submitted} -->\nWords` });
    const { asked } = await runAction({ answers: [late] });
    expect(asked).toMatch(/issue create -R example\/app --label long-review --title .*IOS 1\.3\.2 --body <!-- long-review IOS 1\.3\.2 2026-12-24T05:43:41Z -->\n.*3 days before.*Apple says so\.\n\nBuild 1\.3\.5 \(184\) waits behind it[\s\S]*submission ID is sub-1\./);
    expect(asked).not.toMatch(/label (create )?app-review -R|--label app-review --title/);
    for (const state of ["OPEN", "CLOSED"]) expect((await runAction({ answers: [late], longReviews: [told(state)] })).asked).not.toMatch(/issue (create|close)/);
    // A fresh review tells nobody, and ends the issue about the last one.
    const fresh = (await runAction({ answers: [{ result: left }], longReviews: [told("OPEN")] })).asked;
    expect(fresh).toContain("issue close 12 ");
    expect(fresh).not.toContain("issue create");
    expect((await runAction({ answers: [late], longReviews: [told("OPEN", "2026-12-20T00:00:00Z")] })).asked).toMatch(/issue close 12 [\s\S]*issue create/);
    // Not knowing is no reason to say it is over.
    const unknown = await runAction({ answers: [{ result: { ...left, reviewNotChecked: "Apple is down" } }], longReviews: [told("OPEN")] });
    expect(unknown.asked).not.toMatch(/issue (create|close)/);
    expect(unknown.output).toContain("::warning::");
    expect((await runAction({ answers: [{ error: { message: "Apple is down" } }], longReviews: [told("OPEN")] })).asked).not.toContain("gh issue close");
    // Another platform's review is another issue, and a notice GitHub refuses holds up neither platform.
    const both = { answers: [late, submitted], longReviews: [{ ...told("OPEN"), number: 13, body: "<!-- long-review MAC_OS 1.3.2 2026-12-24T05:43:41Z -->" }], env: { PLATFORMS: "IOS MAC_OS" } };
    expect((await runAction(both)).asked).toMatch(/issue create .*IOS 1\.3\.2[\s\S]*issue close 13/);
    for (const longReviewsFail of ["issue list*long-review", "label create", "issue create", "issue close"]) {
      const { output } = await runAction({ ...both, longReviewsFail: longReviewsFail.replace(" ", "\\ ") });
      expect(output).toContain("::warning::GitHub refused");
      expect(output).toContain("MAC_OS: 1.1 (20) is waiting for review.");
    }
  });

  it("files one issue for a release that can't be sent, and closes it when it works again", async () => {
    const stuck = { number: 9, state: "OPEN", title: "App Store release is stuck (IOS)", body: "", labels: [] };
    const failed = { error: { message: "A screenshot is missing" } };
    expect((await runAction({ answers: [failed] })).asked).toMatch(/issue create[\s\S]*> A screenshot is missing/);
    expect((await runAction({ answers: [{ result: { state: "needs-build", summary: "Build again." } }] })).asked).toMatch(/issue create[\s\S]*> Build again\./);
    const still = (await runAction({ answers: [failed], issues: [stuck] })).asked;
    expect(still).not.toContain("issue create");
    expect(still).toMatch(/issue edit 9 [\s\S]*> A screenshot is missing/);
    expect((await runAction({ answers: [submitted], issues: [stuck] })).asked).toContain("issue close 9");
  });
});
