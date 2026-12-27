import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { AppStoreConnectClient } from "../src/asc.js";
import { executeTestFlightRequests, type TestFlightRequest } from "../src/testflight.js";

const lane = fileURLToPath(new URL("../testflight/lane.mjs", import.meta.url));
type Job = { name: string; conclusion: string | null; steps: object[]; created_at: string; completed_at: string | null };
// Loaded by path, because it's plain JavaScript that the workflow runs as it is.
const { choose, expand, notesFor, whatFailed } = (await import(lane)) as {
  choose: (input: { commits: string[]; out: Set<string>; passed: (sha: string) => boolean; changed: (a: string, b: string) => boolean; tries: (sha: string) => number }) => { sha?: string; why: string };
  expand: (text: string, settings: Record<string, string>) => string;
  notesFor: (build: string, locale: string, text: string) => TestFlightRequest;
  whatFailed: (jobs: Job[]) => string | undefined;
};
const pick = (more: Partial<Parameters<typeof choose>[0]> = {}) => choose({ commits: ["c", "b", "a"], out: new Set(["a"]), passed: () => true, changed: () => true, tries: () => 0, ...more });

/** Runs `lane.mjs pick` in a made-up repository, with a stand-in for gh. */
async function runPick(answers: { runs?: string[]; statuses?: { context: string; state: string }[]; marked?: string[]; jobs?: Job[] }, { event = "schedule", held = false, step = "pick" } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "adk-lane-"));
  const env: NodeJS.ProcessEnv = { ...process.env, GITHUB_REPOSITORY: "o/r", GITHUB_EVENT_NAME: event, GITHUB_RUN_ID: "7", MAIN: "main", GITHUB_OUTPUT: join(dir, "out"), GITHUB_STEP_SUMMARY: join(dir, "summary"), APP: "App project.yml", CHECKS: "ci.yml", PATH: `${dir}/bin:${process.env.PATH}`,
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
  await file("jobs", { jobs: answers.jobs ?? [] });
  await file("graphql", { data: { repository: { object: { history: { nodes: (answers.marked ?? []).map((name) => ({ oid: named[name], status: { context: { state: "SUCCESS", description: "Build 5 is on TestFlight" } } })) } } } } });
  await writeFile(join(dir, "bin/gh"), `#!/bin/sh\necho "$*" >> "${dir}/asked"\ncase "$*" in *graphql*) cat "${dir}/graphql.json" ;; *actions/workflows*) cat "${dir}/runs.json" ;; *actions/runs/7/jobs*) cat "${dir}/jobs.json" ;; *commits/*/statuses*) cat "${dir}/statuses.json" ;; esac\n`);
  await chmod(join(dir, "bin/gh"), 0o755);
  const said = await run("node", [lane, step, ...(step === "ended" ? [second] : [])]);
  const tags = await run("git", ["tag", "--list", "--format=%(refname:short) %(objectname)"]);
  const read = (name: string) => readFile(join(dir, name), "utf8").catch(() => "");
  return { said, tags, sha: (await read("out")).trim().replace("sha=", ""), asked: await read("asked"), ...named } as { said: string; tags: string; sha: string; asked: string; first: string; docs: string; second: string };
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
    expect(whatFailed([picked, job("Send it to testers", "timed_out", 9)])).toBe("Send it to testers");
    // The job after the phone that never came only passes that on.
    expect(whatFailed(noMac)).toBeUndefined();
    expect(whatFailed([picked, job("Send it to testers", "cancelled", 9)])).toBeUndefined();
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
    const out = await runPick({ statuses: [{ context: "TestFlight", state: "success" }, ...pending], jobs: [picked, job("Send it to testers", "failure", 9)] }, { step: "ended" });
    expect(out.asked).not.toContain("--silent");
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
