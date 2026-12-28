import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createCli } from "../src/cli-core.js";
import { behindLine, updateKit, UpdateError } from "../src/update.js";

const identity = ["-c", "user.name=a", "-c", "user.email=a@example.com"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", [...identity, ...args], { cwd, encoding: "utf8" }).trim();

/** Stands in for TypeScript: the built command says what the source says. A source of "broken" doesn't start. */
const compiler = `import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
mkdirSync("dist", { recursive: true });
const says = readFileSync("src/cli.ts", "utf8").trim();
if (says === "blocked") mkdirSync("../old/dist/in-the-way", { recursive: true });
if (says === "unreadable") { console.log("src/cli.ts: error TS1005"); process.exit(2); }
writeFileSync("dist/cli.js", says === "broken" ? "process.exit(1)" : "console.log(" + JSON.stringify(says) + ")");`;
const packages = vi.fn((folder: string) => {
  mkdirSync(join(folder, "node_modules/typescript/bin"), { recursive: true });
  writeFileSync(join(folder, "node_modules/typescript/bin/tsc"), compiler);
  writeFileSync(join(folder, "node_modules/typescript/package.json"), '{"type":"module"}');
});

/** A made-up kit on GitHub, and a clone of it installed on a Mac. */
function kit() {
  packages.mockClear();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "adk-update-")));
  const github = join(dir, "github");
  const root = join(dir, "clone");
  mkdirSync(github);
  git(github, "init", "-qb", "main");
  const land = (files: Record<string, string>) => {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(github, file)), { recursive: true });
      writeFileSync(join(github, file), text);
    }
    git(github, "add", "-A");
    git(github, "commit", "-qm", "change");
    return git(github, "rev-parse", "HEAD");
  };
  land({ "src/cli.ts": "one", "package.json": "{}", "package-lock.json": "1", "tsconfig.json": "{}", ".gitignore": "dist\nnode_modules\n/.update/\n" });
  git(dir, "clone", "-q", github, root);
  const says = () => execFileSync(process.execPath, [join(root, "dist/cli.js")], { encoding: "utf8" }).trim();
  return { github, root, land, says, update: () => updateKit(root, packages) };
}

const refusal = (work: () => unknown) => {
  try {
    work();
  } catch (error) {
    return error as UpdateError;
  }
  throw new Error("It should have refused.");
};

describe("updating an installed kit", { timeout: 60_000 }, () => {
  it("brings the command to the newest main, and installs packages only when they changed", () => {
    const { update, land, says, root } = kit();
    expect(update().updated).toBe(true);
    expect(says()).toBe("one");

    const two = land({ "src/cli.ts": "two" });
    expect(update()).toMatchObject({ updated: true, commit: two });
    expect(says()).toBe("two");
    expect(packages).toHaveBeenCalledTimes(1);

    land({ "package-lock.json": "2", "src/cli.ts": "three" });
    update();
    expect(says()).toBe("three");
    expect(packages).toHaveBeenCalledTimes(2);

    // Someone cleared the packages, so they are installed again.
    rmSync(join(root, "node_modules"), { recursive: true });
    land({ "src/cli.ts": "four" });
    update();
    expect(says()).toBe("four");
    expect(packages).toHaveBeenCalledTimes(3);

    const words = land({ "README.md": "words" });
    expect(update()).toMatchObject({ updated: true, summary: expect.stringContaining("commands are the same") });
    expect(git(root, "rev-parse", "HEAD")).toBe(words);
    expect(update()).toMatchObject({ updated: false, commit: words });
    expect(existsSync(join(root, ".update"))).toBe(false);
    expect(git(root, "worktree", "list").split("\n")).toHaveLength(1);
  });

  it("keeps the working command when the new one doesn't start or GitHub doesn't answer", () => {
    const { update, land, says, root, github } = kit();
    update();
    land({ "src/cli.ts": "broken" });
    expect(refusal(update)).toMatchObject({ code: "build_failed", exit: 1 });
    expect(says()).toBe("one");

    land({ "src/cli.ts": "unreadable" });
    expect(refusal(update).message).toContain("error TS1005");
    land({ "src/cli.ts": "blocked", "package-lock.json": "2" });
    expect(refusal(update)).toMatchObject({ code: "not_swapped", exit: 1 });
    expect(says()).toBe("one");
    expect(existsSync(join(root, "node_modules/typescript"))).toBe(true);

    land({ "src/cli.ts": "mended" });
    git(root, "remote", "set-url", "origin", `${github}-gone`);
    expect(refusal(update)).toMatchObject({ code: "no_answer", exit: 5 });
    expect(says()).toBe("one");
    git(root, "remote", "set-url", "origin", github);
    update();
    expect(says()).toBe("mended");
  });

  it("leaves someone's own work alone", () => {
    const { update, land, root } = kit();
    writeFileSync(join(root, "src/cli.ts"), "mine");
    expect(refusal(update).code).toBe("own_changes");
    git(root, "checkout", "-q", "src/cli.ts");
    land({ "src/new.ts": "theirs" });
    writeFileSync(join(root, "src/new.ts"), "mine");
    expect(refusal(update).code).toBe("own_changes");
    expect(readFileSync(join(root, "src/new.ts"), "utf8")).toBe("mine");
    rmSync(join(root, "src/new.ts"));
    writeFileSync(join(root, "src/cli.ts"), "mine");
    git(root, "commit", "-qam", "mine");
    expect(refusal(update).code).toBe("own_changes");
    git(root, "checkout", "-qb", "topic");
    expect(refusal(update)).toMatchObject({ code: "not_a_clone", exit: 2 });
    expect(readFileSync(join(root, "src/cli.ts"), "utf8")).toBe("mine");
  });

  it("lets one update run at a time, and takes over from one that died", () => {
    const { update, root } = kit();
    const lock = join(root, ".git/apple-distribution-kit-update.lock");
    writeFileSync(lock, String(process.pid));
    expect(refusal(update)).toMatchObject({ code: "update_running", exit: 5 });
    expect(existsSync(lock)).toBe(true);
    const yesterday = new Date(Date.now() - 86_400_000);
    utimesSync(lock, yesterday, yesterday);
    expect(update().updated).toBe(true);
    expect(existsSync(lock)).toBe(false);
  });

  it("installs with npm", () => {
    const { root } = kit();
    const bin = join(root, "../bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "npm"), `#!/bin/sh\necho "$*" >> "${bin}/asked"\nexit 1\n`);
    chmodSync(join(bin, "npm"), 0o755);
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    try {
      expect(refusal(() => updateKit(root)).code).toBe("build_failed");
    } finally {
      vi.unstubAllEnvs();
    }
    expect(readFileSync(join(bin, "asked"), "utf8")).toContain("ci --ignore-scripts");
  });
});

describe("a kit that is behind says so", { timeout: 60_000 }, () => {
  it("asks GitHub at most hourly, and at once when a command was refused", () => {
    const { update, land, root } = kit();
    update();
    expect(behindLine(root, false, {})).toBeUndefined();
    land({ "src/cli.ts": "two" });
    // Asked less than an hour ago, and nothing was refused.
    expect(behindLine(root, false, {})).toBeUndefined();
    expect(behindLine(root, true, { CI: "true" })).toBeUndefined();
    expect(behindLine(root, true, {})).toContain("Run `apple-distribution-kit update`");
    expect(behindLine(root, false, {})).toContain("behind");
    update();
    expect(behindLine(root, true, {})).toBeUndefined();
  });

  it("speaks for a clone someone built by hand, and never for a worktree, a branch or a Mac that is offline", () => {
    const { land, root, github } = kit();
    expect(behindLine(root, false, {})).toBeUndefined();
    land({ "src/cli.ts": "two" });
    expect(behindLine(root, true, {})).toContain("behind");
    git(root, "pull", "-q");
    expect(behindLine(root, false, {})).toBeUndefined();
    land({ "src/cli.ts": "three" });
    git(root, "remote", "set-url", "origin", `${github}-gone`);
    rmSync(join(root, ".git/apple-distribution-kit-main"));
    expect(behindLine(root, true, {})).toBeUndefined();
    git(root, "remote", "set-url", "origin", github);
    git(root, "worktree", "add", "-q", join(root, "../work"));
    expect(behindLine(join(root, "../work"), true, {})).toBeUndefined();
    git(root, "checkout", "-qb", "topic");
    expect(behindLine(root, true, {})).toBeUndefined();
    expect(readdirSync(join(root, ".git"))).toContain("apple-distribution-kit-main");
  });

  it("stays quiet when the kit's folder can't be read as a clone", () => {
    const dir = mkdtempSync(join(tmpdir(), "adk-broken-"));
    mkdirSync(join(dir, ".git"));
    writeFileSync(join(dir, ".git/HEAD"), "ref: refs/heads/main\n");
    expect(behindLine(dir, true, {})).toBeUndefined();
  });
});

describe("the update command", () => {
  async function command(update: () => ReturnType<typeof updateKit>, ...argv: string[]) {
    let stdout = "";
    let stderr = "";
    const exit = await createCli({ stdout: (chunk) => (stdout += chunk), stderr: (chunk) => (stderr += chunk) }, { updateKit: update })(["update", ...argv]);
    return { exit, stdout, stderr };
  }

  it("says what it did, and why it couldn't", async () => {
    const result = { updated: true, commit: "abc", summary: "Updated the kit to abc." };
    expect(await command(() => result)).toEqual({ exit: 0, stdout: "Updated the kit to abc.\n", stderr: "" });
    expect(JSON.parse((await command(() => result, "--json")).stdout)).toEqual({ ok: true, result });
    expect(await command(() => { throw new UpdateError("no_answer", 5, "GitHub didn't answer."); })).toMatchObject({ exit: 5, stderr: "GitHub didn't answer.\n" });
    const surprise = await command(() => { throw new Error("No space left."); }, "--json");
    expect([surprise.exit, JSON.parse(surprise.stdout).error.code]).toEqual([1, "update_failed"]);
  });
});
