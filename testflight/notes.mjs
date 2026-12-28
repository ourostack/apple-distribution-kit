// TestFlight's What to Test, from the notes an app's pull requests add to whats-new/. docs/manual.md, "Tell testers
// what's new", says how to write one. lane.mjs writes it for each build, and action.yml here checks a pull request's note.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const FOLDER = "whats-new";
const ALWAYS = "distribution/what-to-test.txt";
const NOTHING = "Nothing to see.";
const LONGEST = 200;
// App Store Connect takes 4,000 characters.
const LIMIT = 4000;
const git = (...args) => execFileSync("git", ["-c", "core.quotePath=false", ...args], { encoding: "utf8", maxBuffer: 1e8, stdio: ["ignore", "pipe", "pipe"] }).trim();
const linesOf = (text) => text.split("\n").filter(Boolean);
const isNote = (path) => /^whats-new\/[^/]+\.md$/.test(path) && path !== `${FOLDER}/README.md`;

/** The notes in one commit: each one's path, and the id git gives its words. */
const notesIn = (commit) => new Map(linesOf(git("ls-tree", "-r", commit, "--", `${FOLDER}/`)).map((line) => line.split("\t")).map(([about, path]) => [path, about.split(" ")[2]]).filter(([path]) => isNote(path)));
const has = (commit, path) => git("ls-tree", commit, "--", path) !== "";

/** fresh: notes added since the last build. lately: older ones, for a tester who missed a build. Newest first. always: what every build says. */
export function compose({ fresh, lately = [], always = "" }) {
  const said = (older) => [
    ...(fresh.length ? ["New in this build:", ...fresh.map((note) => `• ${note}`)] : ["Nothing new to try in this build."]),
    ...(older.length ? ["", "Also new lately:", ...older.map((note) => `• ${note}`)] : []),
    ...(always.trim() ? ["", always.trim()] : [])
  ].join("\n");
  const older = [...lately];
  while (older.length && said(older).length > LIMIT) older.pop();
  return said(older).slice(0, LIMIT);
}

/**
 * What to Test for a build of the commit sha, when testers last got one of the commit since, or none yet. It compares
 * the two commits' files, so it makes no difference how many commits a pull request landed as. Needs the whole history.
 */
export function whatToTest(sha, since) {
  const always = has(sha, ALWAYS) ? git("show", `${sha}:${ALWAYS}`) : "";
  // An app that has no notes yet can't say what's new, and must not say that nothing is.
  if (!has(sha, FOLDER)) return { text: always.slice(0, LIMIT), notes: false };
  const now = notesIn(sha);
  const before = since ? notesIn(since) : new Map();
  const words = new Set(before.values());
  const added = new Map();
  let when = 0;
  for (const line of linesOf(git("log", "--first-parent", "--diff-filter=A", "--no-renames", "--name-only", "--format=@%ct", sha, "--", `${FOLDER}/`))) {
    if (line.startsWith("@")) when = Number(line.slice(1));
    else if (!added.has(line)) added.set(line, when);
  }
  const at = (path) => added.get(path) ?? 0;
  const notes = [...now].map(([path, id]) => ({ path, text: git("show", id), old: before.has(path) || words.has(id) }))
    .filter(({ text }) => text && text !== NOTHING).sort((a, b) => at(b.path) - at(a.path));
  const recent = Number(git("log", "-1", "--format=%ct", sha)) - 14 * 86_400;
  return {
    text: compose({ always, fresh: notes.filter(({ old }) => !old).map(({ text }) => text), lately: notes.filter(({ old, path }) => old && at(path) > recent).slice(0, 3).map(({ text }) => text) }),
    notes: true
  };
}

/** What stops testers from reading a note at a glance. */
export function problems(path, text) {
  if (text === NOTHING) return [];
  return [
    [!text, "is empty"],
    [text.includes("\n"), "has more than one line"],
    [text.length > LONGEST, `has ${text.length} characters, and ${LONGEST} is the most`],
    [/https?:\/\/|\]\(|[`*_<>]|^[#-]/.test(text), "has a link or Markdown, which TestFlight shows as typed"]
  ].flatMap(([wrong, what]) => (wrong ? [`${path} ${what}.`] : []));
}

/** Checks the merge commit GitHub makes for a pull request: a change to the app adds a note, and each new or edited note reads well. */
function check(app) {
  const changed = (...args) => linesOf(git("diff", "--name-only", "--no-renames", ...args));
  try { git("rev-parse", "--verify", "HEAD^1"); } catch { throw new Error("The commit before this one isn't here. Give actions/checkout fetch-depth: 2."); }
  const touched = changed("--diff-filter=AM", "HEAD^1", "HEAD", "--", `${FOLDER}/`).filter(isNote);
  const found = touched.flatMap((path) => problems(path, git("show", `HEAD:${path}`)));
  const inApp = changed("HEAD^1", "HEAD", "--", ...app, ":!*.md");
  if (inApp.length && !changed("--diff-filter=A", "HEAD^1", "HEAD", "--", `${FOLDER}/`).some(isNote)) {
    found.push(`This changes the app (${inApp[0]}${inApp.length > 1 ? ` and ${inApp.length - 1} more` : ""}) and tells testers nothing. Add ${FOLDER}/<what-changed>.md with one line: what's new, then where to find it. If nobody could notice, the line is "${NOTHING}"`);
  }
  for (const problem of found) console.log(`::error::${problem}`);
  if (found.length) process.exit(1);
  console.log(touched.length ? `Testers will read: ${touched.map((path) => git("show", `HEAD:${path}`)).join(" ")}` : "Nothing here needs a note for testers.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const app = (process.env.APP ?? "").split(/\s+/).filter(Boolean);
    if (process.argv[2] !== "check" || !app.length) throw new Error("Use: APP=\"<the app's folders>\" node notes.mjs check");
    check(app);
  } catch (error) { console.log(`::error::${(error.stderr?.trim() || error.message).replace(/\s+/g, " ")}`); process.exit(1); }
}
