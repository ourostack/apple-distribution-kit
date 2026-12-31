// What .github/workflows/testflight.yml asks of git, GitHub and Apple, around ship.sh:
//   pick                              the commit of main to send and its What to Test, in the step's outputs, or the reason there is none
//   felt <commit>                     whether Ouro Feel passed on the commit in this run, in the step's outputs
//   settings <settings> <bundle id>   the app's version, team and entitlements file, from xcodebuild's settings
//   number                            the next build number
//   held-back                         stops when a TestFlight group gets every build, which would be before Ouro Feel has passed
//   entitlements <settings> <folder>  puts back what an unsigned archive lost
//   out <build>                       once Ouro Feel has passed on the commit, waits for Apple, gives the build to the app's internal testers, and marks its commit
//   ended                             says on the commit why a try didn't get out: something failed, or it got no answer
//   tags                              adds to this clone the testflight/ tags GitHub refused, for app-store/action.yml
// Each try leaves a "TestFlight" status on its commit, and a build that's out leaves the tag testflight/<build> too.
// GitHub can refuse the tag on a commit behind main, so the status is what counts.
// A run that sent nothing says which kind it was in a notice's title. ourostack/.github's tools/waiting/waiting.mjs has the words.
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as rest } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { NO_NOTES, whatToTest } from "./notes.mjs";

const HELD = "distribution/testflight-held.txt";
const run = (command, ...args) => execFileSync(command, args, { encoding: "utf8", maxBuffer: 1e8 }).trim();
const gh = (...args) => JSON.parse(run("gh", "api", ...args));
const repo = process.env.GITHUB_REPOSITORY;
const tell = (text) => { console.log(text); appendFileSync(process.env.GITHUB_STEP_SUMMARY ?? "/dev/null", `${text}\n`); };
/** Says in a notice, which GitHub shows on the run and gives by API, what kind of run this was. */
const call = (kind, text) => { tell(text); console.log(`::notice title=${kind}::${text.replace(/\s+/g, " ")}`); };

/**
 * What failed in a run that sent nothing, or nothing if it got no answer: a job whose Mac never came has no steps, and one
 * made after that only passes it on, unless a fresh Mac then passed the phone. A fresh Mac that failed the phone is an answer.
 */
export function whatFailed(jobs) {
  const passedAgain = jobs.some(({ name, conclusion }) => conclusion === "success" && name.includes(", on a fresh runner"));
  const lost = !passedAgain && jobs.filter(({ conclusion, steps }) => conclusion === "cancelled" && !steps?.length).map((job) => job.completed_at).sort()[0];
  return jobs.find(({ name, conclusion, steps, created_at }) => ["failure", "timed_out"].includes(conclusion) && steps?.length && (name.includes(", on a fresh runner") || !(lost && created_at >= lost)))?.name;
}

/**
 * Whether Ouro Feel passed on the commit: it said so, or the fresh Mac's own job did. A first Mac whose simulator broke
 * ends as a success that tested nothing, so its job alone doesn't count.
 */
export const feelPassed = (said, jobs, sha) => said === "true" || jobs.some(({ name, conclusion }) => conclusion === "success" && name.endsWith(` on iPhone Duo, on a fresh runner at ${sha}`));

/**
 * The newest commit of main whose checks all passed, when its app differs from the last build that went out.
 * commits: main's, newest first. out: those a build came from. passed(sha), changed(a, b) and tries(sha) ask git and GitHub.
 */
export function choose({ commits, out, passed, changed, tries }) {
  const last = commits.findIndex((sha) => out.has(sha));
  const sha = (last < 0 ? commits : commits.slice(0, last)).find(passed);
  if (!sha) return { why: "no commit after the last build has passed its checks" };
  if (last >= 0 && !changed(commits[last], sha)) return { why: "nothing the app is built from has changed since the last build" };
  if (tries(sha) >= 2) return { why: `${sha} was tried twice and didn't get out, so it waits for the next change. To try it again, run this workflow by hand` };
  return { sha, since: commits[last], why: "it passed its checks, and its app is new" };
}

const status = (sha, state, description) => run("gh", "api", `repos/${repo}/statuses/${sha}`, "--silent", "-f", "context=TestFlight", "-f", `state=${state}`, "-f", `description=${description}`,
  "-f", `target_url=${process.env.GITHUB_SERVER_URL}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}`);

/** The builds that the newest commits of main say are out, by commit. */
function markedBuilds(head) {
  const [owner, name] = repo.split("/");
  const { nodes } = gh("graphql", "-f", `query={ repository(owner: "${owner}", name: "${name}") { object(oid: "${head}") { ... on Commit { history(first: 100) { nodes { oid status { context(name: "TestFlight") { state description } } } } } } } }`).data.repository.object.history;
  return new Map(nodes.flatMap(({ oid, status }) => {
    const build = status?.context?.state === "SUCCESS" && status.context.description?.match(/^Build ([\d.]+) is on TestFlight/)?.[1];
    return build ? [[oid, build]] : [];
  }));
}

/** The newest commits of main that a build came from. */
function sentCommits(commits) {
  const tagged = run("git", "for-each-ref", "--format=%(objectname) %(*objectname)", "refs/tags/testflight/").split("\n").map((line) => line.split(" ").filter(Boolean).at(-1));
  return new Set([...tagged, ...markedBuilds(commits[0]).keys()]);
}

/** One target of the project as xcodebuild describes it, with $(NAME) in its entitlements filled in. */
const appOf = (settings, bundleId) => {
  const found = settings.map(({ buildSettings }) => buildSettings).find((target) => target.PRODUCT_BUNDLE_IDENTIFIER === bundleId);
  if (!found) throw new Error(`No target of the project has the bundle id ${bundleId}.`);
  return found;
};
export const expand = (text, settings) => text.replace(/\$[({](\w+)[)}]/g, (whole, name) => (/^(App|Team)IdentifierPrefix$/.test(name) ? `${settings.DEVELOPMENT_TEAM}.` : settings[name] ?? whole));
/** What testers read under What to Test, for one build. Apple takes 4,000 characters. */
export const notesFor = (build, locale, text) => ({
  method: "POST", path: "/v1/betaBuildLocalizations",
  body: { data: { type: "betaBuildLocalizations", attributes: { locale, whatsNew: text.trim().slice(0, 4000) }, relationships: { build: { data: { type: "builds", id: build } } } } }
});
/** Why a build can't go to Apple before Ouro Feel has passed on it: these groups would get it from Apple at once. */
export const getsEveryBuild = (groups) => {
  const names = groups.filter(({ attributes }) => attributes.hasAccessToAllBuilds).map(({ attributes }) => attributes.name);
  return names.length ? `Nothing was sent: Apple gives every build to ${names.join(" and ")}, so its testers would get this one before Ouro Feel has passed. In App Store Connect, make a group without automatic distribution, move the testers there and delete this one.` : undefined;
};
/**
 * The number after every build Apple has or is being sent. A build shows up as an upload first, and its run can end before
 * Apple lists it as a build. Exporting an app without sending it leaves an upload that waits forever, which counts for nothing.
 */
export const nextNumber = (builds, uploads) => Math.max(0, ...[
  ...builds.map(({ attributes }) => attributes.version),
  ...uploads.filter(({ attributes }) => attributes.state?.state !== "AWAITING_UPLOAD").map(({ attributes }) => attributes.cfBundleVersion)
].map((number) => Number.parseInt(number, 10)).filter(Number.isFinite)) + 1;
const entitlementsOf = ({ CODE_SIGN_ENTITLEMENTS: file, SRCROOT }) => (file ? join(SRCROOT, file) : "");

async function apple() {
  const { createAppStoreConnectClient, loadAscAuth } = await import("../dist/asc.js");
  const client = createAppStoreConnectClient({ auth: await loadAscAuth(process.env.APPLE_DISTRIBUTION_KIT_CONFIG), retry: { attempts: 5 } });
  const { data } = await client.get("/v1/apps", { "filter[bundleId]": process.env.BUNDLE_ID });
  const app = data.find(({ attributes }) => attributes.bundleId === process.env.BUNDLE_ID);
  if (!app) throw new Error(`App Store Connect has no app ${process.env.BUNDLE_ID}. Create it there first.`);
  return { client, app: app.id };
}
/** Asks every half minute until there is an answer, for up to an hour. */
async function until(what, ask) {
  for (let n = 0; n < 120; n++) {
    const answer = await ask();
    if (answer) return answer;
    await rest(30_000);
  }
  throw new Error(`Waited an hour for ${what}.`);
}

const does = {
  pick() {
    if (existsSync(HELD)) return call("Nothing to do", `No build: ${HELD} holds them. ${readFileSync(HELD, "utf8").trim()}`);
    const byHand = process.env.GITHUB_EVENT_NAME === "workflow_dispatch";
    const commits = run("git", "rev-list", "--first-parent", "-n", "300", "HEAD").split("\n");
    const green = process.env.CHECKS.split(/\s+/).filter(Boolean).map((file) =>
      new Set(gh(`repos/${repo}/actions/workflows/${file}/runs?branch=${run("git", "branch", "--show-current")}&event=push&status=success&per_page=100`).workflow_runs.map(({ head_sha }) => head_sha)));
    const { sha, since, why } = choose({
      commits, out: sentCommits(commits), passed: (sha) => green.every((passed) => passed.has(sha)),
      changed: (a, b) => run("git", "diff", "--name-only", a, b, "--", ...process.env.APP.split(/\s+/).filter(Boolean), ":!*.md") !== "",
      // Counted when a try starts, so one whose Mac died counts too.
      tries: (sha) => (byHand ? 0 : gh(`repos/${repo}/commits/${sha}/statuses?per_page=100`).filter(({ context, state }) => context === "TestFlight" && state === "pending").length)
    });
    if (!sha) return call("Nothing to do", `No build: ${why}.`);
    status(sha, "pending", "On its way to TestFlight");
    let text = NO_NOTES, warning = "";
    // A problem with the notes is no reason to keep the build from testers.
    try { ({ text, warning } = whatToTest(sha, since)); } catch (error) { warning = `Reading the notes failed: ${(error.stderr || error.message).trim().replace(/\s+/g, " ")}.`; }
    const end = randomUUID();
    appendFileSync(process.env.GITHUB_OUTPUT, `sha=${sha}\nwhat-to-test<<${end}\n${text}\n${end}\n`);
    tell(`Sending ${sha}: ${why}.`);
    tell(`\nWhat to Test:\n\n${text}`);
    if (warning) console.log(`::warning title=Testers can't see what's new::${warning} See the kit's manual, "Tell testers what's new".`);
  },
  felt(sha) {
    const said = process.env.SAID;
    const passed = feelPassed(said, said === "true" ? [] : gh(`repos/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}/jobs?per_page=100`).jobs, sha);
    tell(`Ouro Feel ${passed ? "passed" : "didn't pass"} on ${sha}${passed && said !== "true" ? ", on a fresh Mac after the first one never came" : ""}.`);
    if (passed) appendFileSync(process.env.GITHUB_OUTPUT, "passed=true\n");
  },
  ended(sha) {
    // The build may be out although a later step failed, and then its commit goes on saying so.
    if (gh(`repos/${repo}/commits/${sha}/statuses?per_page=100`).find(({ context }) => context === "TestFlight")?.state === "success") return;
    const failed = whatFailed(gh(`repos/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}/jobs?per_page=100`).jobs);
    if (failed) return status(sha, "failure", `Not sent: ${failed} failed`.slice(0, 140));
    status(sha, "error", "Not sent: no Mac came, or it was stopped");
    call("No answer", `${sha} wasn't sent: no Mac came, or the run was stopped. Nothing failed.`);
  },
  tags() {
    for (const [sha, build] of markedBuilds(run("git", "rev-parse", process.env.MAIN))) {
      if (!run("git", "tag", "--list", `testflight/${build}`)) run("git", "tag", `testflight/${build}`, sha);
    }
  },
  settings(file, bundleId) {
    const app = appOf(JSON.parse(readFileSync(file, "utf8")), bundleId);
    if (!app.DEVELOPMENT_TEAM || !app.MARKETING_VERSION) throw new Error("The app's target needs DEVELOPMENT_TEAM and MARKETING_VERSION.");
    console.log(JSON.stringify({ version: app.MARKETING_VERSION, team: app.DEVELOPMENT_TEAM, entitlements: entitlementsOf(app) }));
  },
  async number() {
    const { client, app } = await apple();
    const { data } = await client.get("/v1/builds", { "filter[app]": app, sort: "-uploadedDate", limit: "200", "fields[builds]": "version" });
    const uploads = await client.get(`/v1/apps/${app}/buildUploads`, { sort: "-uploadedDate", limit: "200" });
    console.log(nextNumber(data, uploads.data));
  },
  async "held-back"() {
    const { client, app } = await apple();
    const why = getsEveryBuild((await client.get("/v1/betaGroups", { "filter[app]": app, limit: "200" })).data);
    if (why) throw new Error(why);
  },
  entitlements(file, folder) {
    const targets = JSON.parse(readFileSync(file, "utf8")).map(({ buildSettings }) => buildSettings);
    // The ones inside an app are signed before it.
    const bundles = run("find", folder, "-name", "*.app", "-o", "-name", "*.appex").split("\n").sort((a, b) => b.length - a.length);
    for (const bundle of bundles) {
      const id = run("plutil", "-extract", "CFBundleIdentifier", "raw", "-o", "-", join(bundle, "Info.plist"));
      const target = targets.find((one) => one.PRODUCT_BUNDLE_IDENTIFIER === id);
      const own = target ? entitlementsOf(target) : "";
      if (!own) continue;
      const filled = join(mkdtempSync(join(tmpdir(), "entitlements-")), "app.entitlements");
      writeFileSync(filled, expand(readFileSync(own, "utf8"), target));
      run("codesign", "-f", "-s", "-", "--entitlements", filled, bundle);
    }
  },
  async out(build) {
    // Apple has the build already, and this is what keeps it from people.
    const { missingFeelRun } = await import("../dist/feel-run.js");
    const why = await missingFeelRun(async ([command, ...args]) => {
      const { status, stdout, stderr } = spawnSync(command, args, { encoding: "utf8", maxBuffer: 1e8 });
      return { exitCode: status ?? 1, stdout: stdout ?? "", stderr: stderr ?? "" };
    }, undefined, (text) => console.log(`::warning::${text}`));
    if (why) throw new Error(`${why} Nobody was given build ${build}.`);
    const { client, app } = await apple();
    const { giveToTesters } = await import("../dist/app-store-release.js");
    const id = await until("Apple to process the build", async () => {
      const [found] = (await client.get("/v1/builds", { "filter[app]": app, "filter[version]": build, "filter[preReleaseVersion.platform]": "IOS" })).data;
      if (["FAILED", "INVALID"].includes(found?.attributes.processingState)) throw new Error(`Apple says build ${build} is ${found.attributes.processingState}.`);
      return found?.attributes.processingState === "VALID" && found.id;
    });
    const words = process.env.WHAT_TO_TEST?.trim() || NO_NOTES;
    // Before testers have the build. A problem with its notes is no reason to keep it from them.
    try {
      const { executeTestFlightRequests } = await import("../dist/testflight.js");
      const { attributes } = (await client.get(`/v1/apps/${app}`)).data;
      const { takenOut } = await executeTestFlightRequests({ client, requests: [notesFor(id, attributes.primaryLocale, words)] });
      console.log(`Testers can read What to Test${takenOut ? `, without ${takenOut.join(" ")}, which Apple refused` : ""}.`);
    } catch (error) { console.log(`::warning::Build ${build}'s What to Test wasn't taken, so testers may read the build before's: ${error.message.replace(/\s+/g, " ")}`); }
    await giveToTesters(client, { bundleId: process.env.BUNDLE_ID, platform: "IOS", builds: [build] });
    const groups = (await client.get("/v1/betaGroups", { "filter[app]": app, limit: "200" })).data.filter(({ attributes }) => attributes.isInternalGroup);
    if (!groups.length) console.log(`::warning::The app has no internal TestFlight group, so nobody can install build ${build}. Make one in App Store Connect.`);
    else await until("Apple to let testers install the build", async () => {
      const state = (await client.get(`/v1/builds/${id}/buildBetaDetail`)).data.attributes.internalBuildState;
      if (state === "MISSING_EXPORT_COMPLIANCE") throw new Error("Apple asks whether the app uses encryption. Put ITSAppUsesNonExemptEncryption in its Info.plist.");
      return state === "IN_BETA_TESTING";
    });
    const sha = run("git", "rev-parse", "HEAD");
    status(sha, "success", `Build ${build} is on TestFlight`);
    try { run("gh", "api", `repos/${repo}/git/refs`, "--silent", "-f", `ref=refs/tags/testflight/${build}`, "-f", `sha=${sha}`); } catch { console.log(`GitHub refused the tag testflight/${build}, so the commit's status is what says it.`); }
    tell(groups.length ? `Build ${build} is with ${groups.map(({ attributes }) => attributes.name).join(" and ")}, from ${sha}.` : `Apple has build ${build}, from ${sha}.`);
  }
};
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { await does[process.argv[2]](...process.argv.slice(3)); } catch (error) { console.error(`error: ${error.stderr?.trim() || error.message}`); process.exit(1); }
}
