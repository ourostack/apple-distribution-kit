import type { RawCommandResult } from "./xcode-runner.js";

/**
 * Why the iPhone app in this checkout can't go to TestFlight yet: Ouro Feel has not passed on its exact commit, on an
 * iPhone Duo folded shut and every other phone it ran on. Undefined when it has. It reads the job names of
 * ouro-ui-apple's feel-phones.yml ("Poopalz on iPhone Duo"), which fails when an app's tests never ran a Feel check.
 * A job given a commit to test says so (" at <commit>"): GitHub files it under main's newest commit, whatever it tested.
 */
export async function missingFeelRun(execute: (argv: string[]) => Promise<RawCommandResult>, run = process.env.GITHUB_RUN_ID): Promise<string | undefined> {
  const head = await execute(["git", "rev-parse", "HEAD"]);
  if (head.exitCode !== 0) return "Run this in the app's checkout, so its commit can be read.";
  const sha = head.stdout.trim();
  const changed = await execute(["git", "status", "--porcelain", "--untracked-files=no"]);
  const files = changed.stdout.split("\n").filter(Boolean).map((line) => line.slice(3));
  if (files.length) return `This checkout has changes that are not in a commit, so no Ouro Feel run covers what would be sent: ${files.join(", ")}.`;
  const read = (path: string, list: string) => execute(["gh", "api", "--paginate", `repos/{owner}/{repo}/${path}?per_page=100`, "--jq", `.${list}[] | {name, conclusion} | tojson`]);
  const answers = [await read(`commits/${sha}/check-runs`, "check_runs"), ...(run ? [await read(`actions/runs/${run}/jobs`, "jobs")] : [])];
  if (answers.some(({ exitCode }) => exitCode !== 0)) return `GitHub did not say what ran on ${sha}. Give gh a token that can read this repository's checks and runs (GH_TOKEN in Actions, with checks: read and actions: read).`;
  const [onCommit, inRun = []] = answers.map(({ stdout }) => stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { name: string; conclusion: string | null }));
  const phones = [...onCommit!.filter(({ name }) => !/ at \S+$/.test(name)), ...onCommit!.concat(inRun).filter(({ name }) => name.endsWith(` at ${sha}`))]
    .filter(({ name }) => / on iPhone /.test(name));
  const failed = phones.filter(({ conclusion }) => conclusion === "failure" || conclusion === "timed_out").map(({ name }) => name);
  if (failed.length) return `Ouro Feel failed on ${sha}: ${failed.join(", ")}.`;
  if (!phones.some(({ name, conclusion }) => name.includes(" on iPhone Duo") && conclusion === "success")) {
    return `Ouro Feel has not run on an iPhone Duo at ${sha}. Call ourostack/ouro-ui-apple's feel-phones.yml on this commit, with the iPhone Duo in its phones, and wait for it to pass.`;
  }
  return undefined;
}
