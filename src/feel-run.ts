import type { RawCommandResult } from "./xcode-runner.js";

type Execute = (argv: string[]) => Promise<RawCommandResult>;

/** The commit this checkout is exactly, or why no Ouro Feel run could cover what is built from it. */
export async function exactCommit(execute: Execute): Promise<{ sha: string } | { why: string }> {
  const head = await execute(["git", "rev-parse", "HEAD"]);
  if (head.exitCode !== 0) return { why: "Run this in the app's checkout, so its commit can be read." };
  const changed = await execute(["git", "status", "--porcelain", "--untracked-files=no"]);
  const files = changed.stdout.split("\n").filter(Boolean).map((line) => line.slice(3));
  if (files.length) return { why: `This checkout has changes that are not in a commit, so no Ouro Feel run covers what would be sent: ${files.join(", ")}.` };
  return { sha: head.stdout.trim() };
}

/**
 * Why the iPhone app in this checkout can't go to TestFlight yet: Ouro Feel has not passed on its exact commit, on an
 * iPhone Duo folded shut and every other phone it ran on. Undefined when it has. It reads the job names of
 * ouro-ui-apple's feel-phones.yml ("Poopalz on iPhone Duo"), which fails when an app's tests never ran a Feel check.
 * A job given a commit to test says so (" at <commit>"): GitHub files it under main's newest commit, whatever it tested.
 * Each phone goes by its newest result, whichever run it's from. `warn` is told of a failure that a newer pass overtook,
 * because a check that fails and then passes can be a fault that comes and goes.
 */
export async function missingFeelRun(execute: Execute, run = process.env.GITHUB_RUN_ID, warn: (text: string) => void = () => {}): Promise<string | undefined> {
  const commit = await exactCommit(execute);
  if ("why" in commit) return commit.why;
  const { sha } = commit;
  const read = (path: string, list: string) => execute(["gh", "api", "--paginate", `repos/{owner}/{repo}/${path}?per_page=100`, "--jq", `.${list}[] | {name, conclusion, completed_at} | tojson`]);
  const answers = [await read(`commits/${sha}/check-runs`, "check_runs"), ...(run ? [await read(`actions/runs/${run}/jobs`, "jobs")] : [])];
  if (answers.some(({ exitCode }) => exitCode !== 0)) return `GitHub did not say what ran on ${sha}. Give gh a token that can read this repository's checks and runs (GH_TOKEN in Actions, with checks: read and actions: read).`;
  const [onCommit, inRun = []] = answers.map(({ stdout }) => stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { name: string; conclusion: string | null; completed_at: string | null }));
  const phones = [...onCommit!.filter(({ name }) => !/ at \S+$/.test(name)), ...onCommit!.concat(inRun).filter(({ name }) => name.endsWith(` at ${sha}`))]
    .filter(({ name, conclusion }) => / on iPhone /.test(name) && ["success", "failure", "timed_out"].includes(conclusion!))
    .map((check) => ({ ...check, phone: check.name.replace(/^.* \/ /, "").replace(/ at \S+$/, "").replace(/, on a fresh runner$/, "") }))
    .sort((a, b) => a.completed_at!.localeCompare(b.completed_at!));
  const newest = new Map(phones.map((check) => [check.phone, check]));
  const failed = [...newest.values()].filter(({ conclusion }) => conclusion !== "success").map(({ name }) => name);
  if (failed.length) return `Ouro Feel failed on ${sha}: ${failed.join(", ")}.`;
  const overtaken = phones.filter(({ conclusion }) => conclusion !== "success").map(({ name, completed_at }) => `${name} (${completed_at})`);
  if (overtaken.length) warn(`Ouro Feel failed on ${sha} and passed when it ran again, so this may be a fault that comes and goes: ${overtaken.join(", ")}.`);
  if (![...newest.keys()].some((phone) => phone.includes(" on iPhone Duo"))) {
    return `Ouro Feel has not run on an iPhone Duo at ${sha}. Call ourostack/ouro-ui-apple's feel-phones.yml on this commit, with the iPhone Duo in its phones, and wait for it to pass.`;
  }
  return undefined;
}
