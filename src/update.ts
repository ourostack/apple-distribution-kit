import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT } from "./exit-codes.js";

/** Why an update left the kit as it was, and the exit code that says so. */
export class UpdateError extends Error {
  constructor(readonly code: string, readonly exit: number, message: string) {
    super(message);
  }
}

export interface UpdateResult {
  updated: boolean;
  /** The commit of the kit's main branch that this copy now runs. */
  commit: string;
  summary: string;
}

const MINUTE = 60_000;
/** The commit the built command came from. */
const BUILT_FROM = join("dist", ".built-from");
/** What decides whether main's command differs from the built one. */
const PACKAGES = ["package.json", "package-lock.json"];
const SOURCES = [...PACKAGES, "src", "tsconfig.json"];

function run(command: string, args: string[], cwd: string, timeout = 60 * MINUTE): string {
  // Inside a Git hook, GIT_DIR points at the caller's repository, so none of Git's own settings are passed on.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  return execFileSync(command, args, { cwd, timeout, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...env, GIT_TERMINAL_PROMPT: "0" } }).trim();
}

const git = (root: string, args: string[], timeout?: number) => run("git", ["-c", "core.hooksPath=/dev/null", ...args], root, timeout);

function succeeds(work: () => unknown): boolean {
  try {
    work();
    return true;
  } catch {
    return false;
  }
}

/** What a failed command said. TypeScript says it on stdout, which the error's own message leaves out. */
const why = (error: unknown) => `${(error as Error).message}\n${(error as { stdout?: string }).stdout ?? ""}`.trim();

const contents = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim() : undefined);
const knownMain = (root: string) => join(root, ".git", "apple-distribution-kit-main");

/** Only a clone on main is kept current. A worktree, whose `.git` is a file, or another branch is someone's work. */
function followsMain(root: string): boolean {
  const dir = join(root, ".git");
  return existsSync(dir) && statSync(dir).isDirectory() && contents(join(dir, "HEAD")) === "ref: refs/heads/main";
}

function installPackages(folder: string): void {
  // --ignore-scripts: the kit's own `prepare` would build it here with every type checked again.
  run("npm", ["ci", "--ignore-scripts", "--prefer-offline", "--maxsockets=4", "--no-audit", "--no-fund", "--loglevel=error"], folder);
}

/** Takes the lock, or refuses while another update holds it. One whose owner died, or is older than any update can run, is taken over. */
function lock(root: string): () => void {
  const file = join(root, ".git", "apple-distribution-kit-update.lock");
  const holder = contents(file);
  if (holder && succeeds(() => process.kill(Number(holder), 0)) && Date.now() - statSync(file).mtimeMs < 240 * MINUTE) {
    throw new UpdateError("update_running", EXIT.unavailable, "Another update of the kit is running. Try again in a few minutes.");
  }
  rmSync(file, { force: true });
  writeFileSync(file, String(process.pid), { flag: "wx" });
  return () => rmSync(file, { force: true });
}

/**
 * Brings the kit's clone at `root` to the newest main. The new version is built beside the old one and takes its place
 * only once it starts, so a download or build that fails leaves the command working.
 */
export function updateKit(root: string, install: (folder: string) => void = installPackages): UpdateResult {
  if (!followsMain(root)) {
    throw new UpdateError("not_a_clone", EXIT.usage, `The kit at ${root} isn't a clone on the main branch, so there is nothing to update. Install it as the README's quick start says.`);
  }
  const unlock = lock(root);
  const side = join(root, ".update");
  const next = join(side, "kit");
  const clear = () => {
    rmSync(side, { recursive: true, force: true });
    git(root, ["worktree", "prune"]);
  };
  try {
    try {
      git(root, ["fetch", "-q", "origin", "main"], 10 * MINUTE);
    } catch (error) {
      throw new UpdateError("no_answer", EXIT.unavailable, `The newest kit couldn't be fetched, so the one you have was kept. Try again later. ${why(error)}`);
    }
    const main = git(root, ["rev-parse", "FETCH_HEAD"]);
    const built = contents(join(root, BUILT_FROM));
    const own = git(root, ["status", "--porcelain", "--untracked-files=no"])
      || !succeeds(() => git(root, ["merge-base", "--is-ancestor", "HEAD", main]))
      // A dry run of the merge, which fails when an untracked file sits where main has one.
      || !succeeds(() => git(root, ["read-tree", "-n", "-m", "-u", "HEAD", main]));
    if (own) {
      throw new UpdateError("own_changes", EXIT.error, `The kit at ${root} has changes of its own, so it was left alone. Move them to a branch in another folder, then run this again.`);
    }
    writeFileSync(knownMain(root), main);
    const short = main.slice(0, 7);
    if (built === main) return { updated: false, commit: main, summary: `The kit is already up to date, at ${short}.` };

    const same = (paths: string[]) => built !== undefined && succeeds(() => git(root, ["diff", "--quiet", built, main, "--", ...paths]));
    if (same(SOURCES)) {
      git(root, ["merge", "-q", "--ff-only", main]);
      writeFileSync(join(root, BUILT_FROM), main);
      return { updated: true, commit: main, summary: `Updated the kit to ${short}. Its commands are the same.` };
    }

    clear();
    git(root, ["worktree", "add", "-q", "--detach", next, main]);
    const samePackages = same(PACKAGES) && existsSync(join(root, "node_modules", "typescript"));
    try {
      if (samePackages) symlinkSync(join(root, "node_modules"), join(next, "node_modules"));
      else install(next);
      // GitHub checked the types before this reached main. Checking them again took over 45 minutes on a busy Mac.
      run(process.execPath, [join("node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.json", "--noCheck"], next);
      run("chmod", ["755", join("dist", "cli.js")], next);
      run(process.execPath, [join("dist", "cli.js"), "--version"], next);
    } catch (error) {
      throw new UpdateError("build_failed", EXIT.error, `The newest kit didn't build here, so the one you have was kept. ${why(error)}`);
    }
    writeFileSync(join(next, BUILT_FROM), main);

    git(root, ["merge", "-q", "--ff-only", main]);
    const old = join(side, "old");
    mkdirSync(old, { recursive: true });
    const undo: Array<() => void> = [];
    const move = (folder: string, from: string, to: string) => {
      renameSync(join(from, folder), join(to, folder));
      undo.unshift(() => renameSync(join(to, folder), join(from, folder)));
    };
    try {
      for (const folder of samePackages ? ["dist"] : ["node_modules", "dist"]) {
        if (existsSync(join(root, folder))) move(folder, root, old);
        move(folder, next, root);
      }
    } catch (error) {
      for (const back of undo) back();
      throw new UpdateError("not_swapped", EXIT.error, `The newest kit couldn't be put in place, so the one you have was kept. ${why(error)}`);
    }
    return { updated: true, commit: main, summary: `Updated the kit to ${short}. \`apple-distribution-kit --help\` lists what it can do now.` };
  } finally {
    clear();
    unlock();
  }
}

/**
 * What to tell someone whose kit is older than main, or undefined. It asks GitHub at most hourly, and always when
 * `refused` says a command line was just turned down, which is how a kit that is behind usually shows.
 */
export function behindLine(root: string, refused: boolean, env: NodeJS.ProcessEnv = process.env): string | undefined {
  try {
    if (env.CI || !followsMain(root)) return undefined;
    const file = knownMain(root);
    let main = contents(file);
    if (refused || main === undefined || Date.now() - statSync(file).mtimeMs > 60 * MINUTE) {
      succeeds(() => {
        main = git(root, ["ls-remote", "origin", "refs/heads/main"], 5_000).split(/\s/)[0];
      });
      // Written even with no answer, so a Mac that is offline waits for GitHub once an hour, not on every command.
      writeFileSync(file, main ?? "");
    }
    const built = contents(join(root, BUILT_FROM)) ?? git(root, ["rev-parse", "HEAD"]);
    if (!main || main === built || succeeds(() => git(root, ["merge-base", "--is-ancestor", main!, built]))) return undefined;
    return "This copy of apple-distribution-kit is behind its main branch, so a command or flag you were told about may be missing. Run `apple-distribution-kit update`, then try again.";
  } catch {
    // A kit that can't be looked at, such as a read-only one, still runs its commands.
    return undefined;
  }
}
