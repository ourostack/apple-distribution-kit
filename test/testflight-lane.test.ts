import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { AppStoreConnectClient } from "../src/asc.js";
import { executeTestFlightRequests, type TestFlightRequest } from "../src/testflight.js";

const lane = fileURLToPath(new URL("../testflight/lane.mjs", import.meta.url));
type Job = { name: string; conclusion: string | null; steps: object[]; created_at: string; completed_at: string | null };
// Loaded by path, because it's plain JavaScript that the workflow runs as it is.
const { choose, expand, getsEveryBuild, nextNumber, notesFor, whatFailed } = (await import(lane)) as {
  choose: (input: { commits: string[]; out: Set<string>; passed: (sha: string) => boolean; changed: (a: string, b: string) => boolean; tries: (sha: string) => number }) => { sha?: string; why: string };
  expand: (text: string, settings: Record<string, string>) => string;
  notesFor: (build: string, locale: string, text: string) => TestFlightRequest;
  whatFailed: (jobs: Job[]) => string | undefined;
  nextNumber: (builds: { attributes: { version: string } }[], uploads: { attributes: { cfBundleVersion: string; state: { state: string } } }[]) => number;
  getsEveryBuild: (groups: { attributes: { name: string; hasAccessToAllBuilds?: boolean | null } }[]) => string | undefined;
};
const pick = (more: Partial<Parameters<typeof choose>[0]> = {}) => choose({ commits: ["c", "b", "a"], out: new Set(["a"]), passed: () => true, changed: () => true, tries: () => 0, ...more });

/** Runs `lane.mjs pick` in a made-up repository, with a stand-in for gh. */
async function runPick(answers: { runs?: string[]; statuses?: { context: string; state: string }[]; marked?: string[]; jobs?: Job[] }, { event = "schedule", held = false, step = "pick", said: answer = "" } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "adk-lane-"));
  const env: NodeJS.ProcessEnv = { ...process.env, GITHUB_REPOSITORY: "o/r", GITHUB_EVENT_NAME: event, GITHUB_RUN_ID: "7", SAID: answer, MAIN: "main", GITHUB_OUTPUT: join(dir, "out"), GITHUB_STEP_SUMMARY: join(dir, "summary"), APP: "App project.yml", CHECKS: "ci.yml", PATH: `${dir}/bin:${process.env.PATH}`,
    GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@example.com" };
  const run = (command: string, args: string[]) => new Promise<string>((done, fail) => execFile(command, args, { cwd: dir, env }, (error, stdout, stderr) => (error ? fail(new Error(stderr)) : done(stdout.trim()))));
  const commit = async (file: string) => { await writeFile(join(dir, file), `${Math.random()}`); await run("git", ["add", file]); await run("git", ["commit", "-qm", file]); return run("git", ["rev-parse", "HEAD"]); };
  await run("git", ["init", "-qb", "main"]);
  await run("mkdir", ["-p", "App", "bin", "distribution"]);
  const first = await commit("App/One.swift");
  await run("git", ["tag", "testflight/4"]);
  const docs = await commit("App/README.md");
  const second = await commit("App/Two.swift");
  if (held) await commit("distribution/testflight-held.txt");
  const named: Record<string, string> = { first, docs, second };
  const file = async (name: string, value: unknown) => writeFile(join(dir, `${name}.json`), JSON.stringify(value));
  await file("runs", { workflow_runs: (answers.runs ?? ["first", "docs", "second"]).map((name) => ({ head_sha: named[name] })) });
  await file("statuses", answers.statuses ?? []);
  await file("jobs", { jobs: (answers.jobs ?? []).map((job) => ({ ...job, name: job.name.replace("SECOND", second) })) });
  await file("graphql", { data: { repository: { object: { history: { nodes: (answers.marked ?? []).map((name) => ({ oid: named[name], status: { context: { state: "SUCCESS", description: "Build 5 is on TestFlight" } } })) } } } } });
  await writeFile(join(dir, "bin/gh"), `#!/bin/sh\necho "$*" >> "${dir}/asked"\ncase "$*" in *graphql*) cat "${dir}/graphql.json" ;; *actions/workflows*) cat "${dir}/runs.json" ;; *actions/runs/7/jobs*) cat "${dir}/jobs.json" ;; *commits/*/statuses*) cat "${dir}/statuses.json" ;; esac\n`);
  await chmod(join(dir, "bin/gh"), 0o755);
  const said = await run("node", [lane, step, ...(["ended", "felt"].includes(step) ? [second] : [])]);
  const tags = await run("git", ["tag", "--list", "--format=%(refname:short) %(objectname)"]);
  const read = (name: string) => readFile(join(dir, name), "utf8").catch(() => "");
  return { said, tags, passed: (await read("out")).includes("passed=true"), sha: /^sha=(.*)$/m.exec(await read("out"))?.[1] ?? "", asked: await read("asked"), ...named } as { said: string; tags: string; passed: boolean; sha: string; asked: string; first: string; docs: string; second: string };
}

describe("the TestFlight workflow sends each green change of the app once", { timeout: 60_000 }, () => {
  it("takes the newest commit that passed, and none that is out already", () => {
    expect(pick().sha).toBe("c");
    expect(pick({ passed: (sha) => sha !== "c" }).sha).toBe("b");
    expect(pick({ passed: (sha) => sha === "a" }).why).toContain("no commit after the last build has passed");
    expect(pick({ changed: () => false }).why).toContain("nothing the app is built from");
    expect(pick({ tries: () => 2 }).why).toContain("tried twice");
    // The first build of a new app: nothing is out, so there is nothing to compare with.
    expect(pick({ out: new Set(), changed: () => false }).sha).toBe("c");
  });

  it("asks git and GitHub, and marks the commit before it builds", async () => {
    const sent = await runPick({});
    expect(sent.sha).toBe(sent.second);
    expect(sent.asked).toContain(`statuses/${sent.second} --silent -f context=TestFlight -f state=pending`);
    // Only words changed since the tagged build.
    expect(await runPick({ runs: ["first", "docs"] })).toMatchObject({ sha: "", said: expect.stringContaining("nothing the app is built from") });
    // GitHub refused the tag, and the commit's status still says it's out.
    expect(await runPick({ marked: ["second"] })).toMatchObject({ sha: "" });
    const { tags, first, second } = await runPick({ marked: ["second"] }, { step: "tags" });
    expect(tags).toBe(`testflight/4 ${first}\ntestflight/5 ${second}`);
  });

  it("stops after two tries, until someone runs it by hand", async () => {
    const twice = { statuses: [{ context: "TestFlight", state: "pending" }, { context: "TestFlight", state: "pending" }, { context: "CI", state: "pending" }] };
    expect((await runPick(twice)).sha).toBe("");
    expect((await runPick(twice, { event: "workflow_dispatch" })).sha).not.toBe("");
  });

  it("says in the run's own notice that there was nothing to do", async () => {
    expect((await runPick({ runs: ["first", "docs"] })).said).toContain("::notice title=Nothing to do::No build: nothing the app is built from");
    expect((await runPick({}, { held: true })).said).toContain("::notice title=Nothing to do::No build: distribution/testflight-held.txt holds them");
    expect((await runPick({})).said).not.toContain("::notice");
  });

  const job = (name: string, conclusion: string | null, steps = 1, created = "10:00", completed = "10:30"): Job => ({ name, conclusion, steps: Array.from({ length: steps }, () => ({})), created_at: created, completed_at: conclusion && completed });
  const picked = job("Which commit is ready?", "success", 5);
  const noMac = [picked, job("Ouro Feel / iPhone Duo", "cancelled", 0), job("Ouro Feel / Result", "failure", 3, "10:31", "10:32"), job("Say why it didn't go out", null)];

  it("tells a try that failed from one that got no Mac", () => {
    expect(whatFailed([picked, job("Ouro Feel / iPhone Duo", "failure", 9)])).toBe("Ouro Feel / iPhone Duo");
    expect(whatFailed([picked, job("Build it and send it to Apple", "timed_out", 9)])).toBe("Build it and send it to Apple");
    // The job after the phone that never came only passes that on.
    expect(whatFailed(noMac)).toBeUndefined();
    expect(whatFailed([picked, job("Build it and send it to Apple", "cancelled", 9)])).toBeUndefined();
    // Once a fresh Mac passed that phone, the upload's own failure is what stopped the build.
    // A fresh Mac that failed the phone answers for it, also when it's the build that got no Mac.
    expect(whatFailed([...noMac.filter(({ conclusion }) => conclusion !== "failure"), job("Ouro Feel / iPhone Duo, on a fresh runner at b", "failure", 9, "10:31", "10:50")])).toBe("Ouro Feel / iPhone Duo, on a fresh runner at b");
    expect(whatFailed([...noMac.filter(({ conclusion }) => conclusion !== "failure"), job("Ouro Feel / iPhone Duo, on a fresh runner at b", "success", 9, "10:31", "10:50"), job("Build it and send it to Apple", "failure", 9, "10:51", "11:00")])).toBe("Build it and send it to Apple");
  });

  it("says on the commit why a try didn't go out", async () => {
    const pending = [{ context: "TestFlight", state: "pending" }];
    const failed = await runPick({ statuses: pending, jobs: [picked, job("Ouro Feel / iPhone Duo", "failure", 9)] }, { step: "ended" });
    expect(failed.asked).toContain(`statuses/${failed.second} --silent -f context=TestFlight -f state=failure -f description=Not sent: Ouro Feel / iPhone Duo failed`);
    expect(failed.said).not.toContain("::notice");
    const lost = await runPick({ statuses: pending, jobs: noMac }, { step: "ended" });
    expect(lost.asked).toContain("state=error -f description=Not sent: no Mac came, or it was stopped");
    expect(lost.said).toContain(`::notice title=No answer::${lost.second} wasn't sent`);
    // The build went out before a later step failed.
    const out = await runPick({ statuses: [{ context: "TestFlight", state: "success" }, ...pending], jobs: [picked, job("Build it and send it to Apple", "failure", 9)] }, { step: "ended" });
    expect(out.asked).not.toContain("--silent");
  });

  it("sends a build whose phone never got a Mac and passed on a fresh one, and none Ouro Feel didn't pass", async () => {
    const felt = async (said: string, ...jobs: Job[]) => (await runPick({ jobs: [picked, ...jobs] }, { step: "felt", said })).passed;
    const first = (conclusion: string) => job("TestFlight / Ouro Feel / App on iPhone Duo at SECOND", conclusion, 0);
    const fresh = (conclusion: string, sha = "SECOND") => job(`TestFlight / Ouro Feel / App on iPhone Duo, on a fresh runner at ${sha}`, conclusion);
    expect(await felt("true")).toBe(true);
    expect(await felt("", first("abandoned"), fresh("success"))).toBe(true);
    expect(await felt("false", first("failure"), fresh("failure"))).toBe(false);
    expect(await felt("", first("abandoned"), fresh("cancelled"))).toBe(false);
    expect(await felt("", first("abandoned"), fresh("success", "b".repeat(40)))).toBe(false);
    // A first Mac whose simulator broke ends as a success that tested nothing.
    expect(await felt("", first("success"))).toBe(false);

    // A name misspelled between Ouro Feel and the upload reads as empty, and no build is ever sent.
    const workflow = await readFile(new URL("../.github/workflows/testflight.yml", import.meta.url), "utf8");
    expect(workflow).toContain('SAID: "${{ needs.feel.outputs.passed }}"');
    expect(workflow).toContain('outputs: { passed: "${{ steps.felt.outputs.passed }}" }');
    // The build starts beside Ouro Feel, and testers wait for both.
    expect(workflow).toContain("needs: pick\n    if: ${{ !cancelled() && (!inputs.send || needs.pick.outputs.sha != '') }}");
    expect(workflow).toMatch(/needs: \[pick, felt, build\]\n.*\n    if: always\(\) && needs\.felt\.outputs\.passed == 'true' && needs\.build\.result == 'success'/);
    expect(workflow).toContain('run: sh "$TESTED_PACKAGES" check "$RUNNER_TEMP/built.xcworkspace"');
    const ship = await readFile(new URL("../testflight/ship.sh", import.meta.url), "utf8");
    expect(ship.indexOf("held-back")).toBeGreaterThan(0);
    expect(ship.indexOf("held-back")).toBeLessThan(ship.indexOf("--feel-later"));
    expect(workflow.match(/lane\.mjs out /g)).toHaveLength(1);
  });

  it("never gives two builds one number", () => {
    const build = (version: string) => ({ attributes: { version } });
    const upload = (cfBundleVersion: string, state: string) => ({ attributes: { cfBundleVersion, state: { state } } });
    expect(nextNumber([], [])).toBe(1);
    expect(nextNumber([build("19"), build("18")], [upload("19", "COMPLETE")])).toBe(20);
    // One whose tests failed, before Apple lists it as a build.
    expect(nextNumber([build("19")], [upload("20", "PROCESSING")])).toBe(21);
    // Signed and never sent.
    expect(nextNumber([build("19")], [upload("20", "AWAITING_UPLOAD")])).toBe(20);
  });
  it("gives no tester a build Ouro Feel hasn't passed", async () => {
    const group = (name: string, hasAccessToAllBuilds?: boolean | null) => ({ attributes: { name, hasAccessToAllBuilds } });
    expect(getsEveryBuild([group("Internal", false), group("Outside", null)])).toBeUndefined();
    expect(getsEveryBuild([group("Internal", false), group("Everyone", true)])).toContain("every build to Everyone,");
    // Asked again on the way out, so nothing but the workflow's own order has to hold.
    const folder = await mkdtemp(join(tmpdir(), "adk-out-"));
    const env = { ...process.env, PATH: `${join(folder, ".git/bin")}:${process.env.PATH}` };
    const run = (command: string, ...args: string[]) => new Promise<string>((done) => execFile(command, args, { cwd: folder, env }, (_error, stdout, stderr) => done(stdout + stderr)));
    await run("git", "init", "-q");
    await run("git", "-c", "user.name=a", "-c", "user.email=a@example.com", "commit", "-q", "--allow-empty", "-m", "app");
    await mkdir(join(folder, ".git/bin"));
    await writeFile(join(folder, ".git/bin/gh"), "#!/bin/sh\n");
    await chmod(join(folder, ".git/bin/gh"), 0o755);
    expect(await run("node", lane, "out", "9")).toMatch(/Ouro Feel has not run on an iPhone Duo at .*Nobody was given build 9\./);
  });
  it("sends nothing while the app's repository says builds are held", async () => {
    expect(await runPick({}, { event: "workflow_dispatch", held: true })).toMatchObject({ sha: "", said: expect.stringContaining("distribution/testflight-held.txt holds them") });
  });

  it("fills in an entitlements file's names as Xcode would", () => {
    expect(expand("$(AppIdentifierPrefix)a ${PRODUCT_BUNDLE_IDENTIFIER} $(UNKNOWN)", { DEVELOPMENT_TEAM: "T", PRODUCT_BUNDLE_IDENTIFIER: "b" })).toBe("T.a b $(UNKNOWN)");
  });

  it("writes What to Test over what Apple copied from the build before", async () => {
    const sent: unknown[] = [];
    const client = {
      get: async () => ({ data: [{ id: "old", type: "betaBuildLocalizations", attributes: { locale: "en-US" } }] }),
      request: async (request: unknown) => { sent.push(request); return {}; }
    } as unknown as AppStoreConnectClient;
    await executeTestFlightRequests({ client, requests: [notesFor("b", "en-US", "Fold the phone.\n")] });
    expect(sent).toEqual([{ method: "PATCH", path: "/v1/betaBuildLocalizations/old", body: { data: { type: "betaBuildLocalizations", id: "old", attributes: { whatsNew: "Fold the phone." } } } }]);
  });
});

/** A made-up app's repository. pull() lands a pull request as one commit for each set of files; null deletes a file. */
async function appRepository() {
  const dir = await mkdtemp(join(tmpdir(), "adk-notes-"));
  const env: NodeJS.ProcessEnv = { ...process.env, GITHUB_REPOSITORY: "o/r", GITHUB_EVENT_NAME: "schedule", GITHUB_OUTPUT: join(dir, ".git/out"), GITHUB_STEP_SUMMARY: join(dir, ".git/summary"), APP: "App", CHECKS: "ci.yml", PATH: `${dir}/.git/bin:${process.env.PATH}`,
    GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@example.com" };
  let day = 0;
  const run = (command: string, ...args: string[]) => new Promise<string>((done, fail) => execFile(command, args, { cwd: dir, env: { ...env, GIT_COMMITTER_DATE: `2026-12-${String(day + 1).padStart(2, "0")}T12:00:00Z` } }, (error, stdout, stderr) => (error ? fail(new Error(stderr + stdout)) : done(stdout.trim()))));
  await run("git", "init", "-qb", "main");
  await mkdir(join(dir, ".git/bin"));
  const pull = async (...commits: Record<string, string | null>[]) => {
    for (const files of commits) {
      day += 1;
      for (const [file, text] of Object.entries(files)) {
        await mkdir(join(dir, file, ".."), { recursive: true });
        await (text === null ? rm(join(dir, file)) : writeFile(join(dir, file), text));
      }
      await run("git", "add", "-A");
      await run("git", "commit", "-qm", "change");
    }
  };
  /** Sends main's newest commit as the workflow does, and gives what testers would read. */
  const build = async (number: number) => {
    const shas = (await run("git", "rev-list", "HEAD")).split("\n");
    await writeFile(join(dir, ".git/runs"), JSON.stringify({ workflow_runs: shas.map((head_sha) => ({ head_sha })) }));
    await writeFile(join(dir, ".git/marked"), JSON.stringify({ data: { repository: { object: { history: { nodes: [] } } } } }));
    await writeFile(join(dir, ".git/bin/gh"), `#!/bin/sh\ncase "$*" in *graphql*) cat .git/marked ;; *actions/workflows*) cat .git/runs ;; *) echo "[]" ;; esac\n`);
    await chmod(join(dir, ".git/bin/gh"), 0o755);
    await writeFile(join(dir, ".git/out"), "");
    const said = await run("node", lane, "pick");
    await run("git", "tag", `testflight/${number}`);
    const [, , text] = (await readFile(join(dir, ".git/out"), "utf8")).match(/what-to-test<<(.+)\n([\s\S]*)\n\1\n/) ?? [];
    return { text, said };
  };
  const check = () => run("node", fileURLToPath(new URL("../testflight/notes.mjs", import.meta.url)), "check").then((said) => ({ ok: true, said }), (error: Error) => ({ ok: false, said: error.message }));
  return { pull, build, check };
}

describe("What to Test says what's new in each build", { timeout: 60_000 }, () => {
  it("lists every pull request since the last build, however many commits it landed as", async () => {
    const app = await appRepository();
    await app.pull({ "App/a": "1", "whats-new/first.md": "The app is here. Open it.\n", "whats-new/README.md": "How to write one.", "distribution/what-to-test.txt": "Try the remote.\n" });
    expect((await app.build(1)).text).toBe("New in this build:\n• The app is here. Open it.\n\nTry the remote.");

    await app.pull({ "App/b": "1", "whats-new/big.md": "Play is bigger. It's below the pad." }, { "App/b": "2" }, { "App/b": "3" });
    await app.pull({ "App/c": "1", "whats-new/sound.md": "Taps click. Turn it off in Settings." });
    const second = await app.build(2);
    expect(second.text).toBe("New in this build:\n• Taps click. Turn it off in Settings.\n• Play is bigger. It's below the pad.\n\nAlso new lately:\n• The app is here. Open it.\n\nTry the remote.");

    // A renamed note and one nobody could notice are not news.
    await app.pull({ "App/d": "1", "whats-new/inside.md": "Nothing to see.\n", "whats-new/big.md": null, "whats-new/bigger.md": "Play is bigger. It's below the pad." });
    expect((await app.build(3)).text).toMatch(/^Nothing new to try in this build\.\n\nAlso new lately:\n/);

    // A change nobody wrote a note for is not one with nothing to see.
    await app.pull({ "App/e": "1" });
    expect(await app.build(4)).toMatchObject({ text: expect.stringMatching(/^This build came without notes\.\n/), said: expect.stringContaining("No note came with this build") });

    // The same words about another change are news again.
    await app.pull({ "App/f": "1", "whats-new/sound-again.md": "Taps click. Turn it off in Settings." });
    expect((await app.build(5)).text).toMatch(/^New in this build:\n• Taps click\. Turn it off in Settings\.\n\nAlso/);
  });

  it("goes from the job that picks the commit to the one that sends the build", async () => {
    const workflow = await readFile(new URL("../.github/workflows/testflight.yml", import.meta.url), "utf8");
    expect(workflow).toContain('what-to-test: "${{ steps.pick.outputs.what-to-test }}"');
    expect(workflow).toContain('WHAT_TO_TEST: "${{ needs.pick.outputs.what-to-test }}"');
  });

  it("claims nothing for an app that keeps no notes, and warns", async () => {
    const app = await appRepository();
    await app.pull({ "App/a": "1", "distribution/what-to-test.txt": "Try the remote.\n" });
    expect(await app.build(1)).toMatchObject({ text: "Try the remote.", said: expect.stringContaining("no whats-new/ folder") });
  });

  it("keeps the new notes when Apple's 4,000 characters run out", async () => {
    const { compose } = (await import(fileURLToPath(new URL("../testflight/notes.mjs", import.meta.url)))) as { compose: (input: { fresh: string[]; lately: string[]; always: string }) => string };
    const text = compose({ fresh: ["new"], lately: ["old".repeat(100)], always: "a".repeat(3900) });
    expect(text).toHaveLength("New in this build:\n• new\n\n".length + 3900);
  });

  it("asks a pull request that changes the app for a note testers can read", async () => {
    const app = await appRepository();
    await app.pull({ "App/a": "1" });
    await app.pull({ "App/a": "2" });
    expect(await app.check()).toMatchObject({ ok: false, said: expect.stringContaining("tells testers nothing") });
    await app.pull({ "App/a": "3", "whats-new/a.md": "Play is bigger. It's below the pad.\n" });
    expect((await app.check()).ok).toBe(true);
    // Editing an old note tells testers nothing new.
    await app.pull({ "App/a": "4", "whats-new/a.md": "Play is much bigger." });
    expect((await app.check()).ok).toBe(false);
    await app.pull({ "App/a": "5", "whats-new/b.md": "nothing to see" });
    expect((await app.check()).ok).toBe(true);
    await app.pull({ "App/a": "6", "whats-new/c.md": "**Bold**, see https://example.com" });
    expect(await app.check()).toMatchObject({ ok: false, said: expect.stringContaining("Markdown") });
    await app.pull({ "App/a": "7", "whats-new/d.md": "Text is bigger. Turn it off in Settings > Text." });
    expect((await app.check()).ok).toBe(true);
    await app.pull({ "project.yml": "1", "App/README.md": "words" });
    expect((await app.check()).ok).toBe(true);
  });
});
