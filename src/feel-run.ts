import type { RawCommandResult } from "./xcode-runner.js";

/**
 * Why the iPhone app in this checkout can't go to TestFlight yet: Ouro Feel has not passed on its exact commit, on an
 * iPhone Duo folded shut and every other phone it ran on. Undefined when it has. It reads the job names of
 * ouro-ui-apple's feel-phones.yml ("Poopalz on iPhone Duo"), which fails when an app's tests never ran a Feel check.
 */
export async function missingFeelRun(execute: (argv: string[]) => Promise<RawCommandResult>): Promise<string | undefined> {
  const head = await execute(["git", "rev-parse", "HEAD"]);
  if (head.exitCode !== 0) return "Run this in the app's checkout, so its commit can be read.";
  const sha = head.stdout.trim();
  const changed = await execute(["git", "status", "--porcelain", "--untracked-files=no"]);
  if (changed.stdout.trim()) return "This checkout has changes that are not in a commit, so no Ouro Feel run covers what would be sent.";
  const runs = await execute(["gh", "api", "--paginate", `repos/{owner}/{repo}/commits/${sha}/check-runs?per_page=100`, "--jq", ".check_runs[] | {name, conclusion} | tojson"]);
  if (runs.exitCode !== 0) return `GitHub did not say what ran on ${sha}. Give gh a token that can read this repository's checks (GH_TOKEN in Actions, with checks: read).`;
  const phones = runs.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { name: string; conclusion: string | null })
    .filter(({ name }) => / on iPhone /.test(name));
  const failed = phones.filter(({ conclusion }) => conclusion === "failure" || conclusion === "timed_out").map(({ name }) => name);
  if (failed.length) return `Ouro Feel failed on ${sha}: ${failed.join(", ")}.`;
  if (!phones.some(({ name, conclusion }) => name.includes(" on iPhone Duo") && conclusion === "success")) {
    return `Ouro Feel has not run on an iPhone Duo at ${sha}. Call ourostack/ouro-ui-apple's feel-phones.yml on this commit, with the iPhone Duo in its phones, and wait for it to pass.`;
  }
  return undefined;
}
