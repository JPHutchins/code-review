import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { cpSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot } from "./test-util.js";

const SCRIPT = join(repoRoot, "scripts/release.py");
const DECLARED = "0.1.0-alpha.1";
const NEXT = "0.1.0-alpha.2";
const FIXTURES = "test/fixtures/published-help";

const ciRuns = (...conclusions: readonly (string | null)[]): string =>
  JSON.stringify({
    check_runs: conclusions.map((conclusion) => ({ status: "in_progress", conclusion })),
  });

// The git configuration is hostile to a release that relies on the defaults, and gh colors its
// JSON when it is told to. gh is asked last, so `meanwhile` acts between the checks and the push.
const REPOSITORIES = `
mkdir bin && cat > bin/gh <<'GH'
#!/bin/sh
asked=$(echo "$*" | sed -n 's|^api repos/{owner}/{repo}/commits/\\(.*\\)/check-runs?check_name=ci$|\\1|p')
[ -f ../ci.json ] && git -C ../origin.git cat-file -e "$asked^{commit}" || { echo "HTTP 422" >&2; exit 1; }
[ "$CLICOLOR_FORCE" = 0 ] || printf '\\033[m'
cat ../ci.json
[ ! -f ../meanwhile ] || sh -e ../meanwhile >&2
GH
chmod +x bin/gh
ln -s "$(uv python find --no-project '>=3.12')" bin/python3
echo '${ciRuns("success")}' > ci.json
printf 'What changed: no skip-checks: true. \\r\\n\\n#1 is fixed.\\n' > 'release notes.md'
git config --global user.name Releaser && git config --global user.email releaser@example.com
git config --global push.followTags true && git config --global tag.gpgSign true
git init --quiet --bare --initial-branch=main origin.git
git clone --quiet origin.git checkout
cd checkout
git remote set-url origin ../origin.git
mkdir -p ${FIXTURES}
echo help > ${FIXTURES}/post-alpha.1.txt
echo '{"version":"${DECLARED}"}' > package.json
git add . && git commit --quiet --message first
git tag --no-sign v0.1.0-alpha.0
git push --quiet origin main
`;

const bump = (version = NEXT): string => `echo '{"version":"${version}"}' > checkout/package.json
echo help > checkout/${FIXTURES}/post-alpha.2.txt\n`;

/** The steps between `check` and `publish`. */
const stage = (version = NEXT): string =>
  `${bump(version)}(cd checkout/test; python3 ${SCRIPT} stage)\n`;

const MOVE_MAIN = "cd origin.git; git branch -qf main $(git commit-tree -p main -m x main^{tree})";
const TAG_ON_GITHUB = `git -C origin.git tag --no-sign v${NEXT} main`;
const meanwhile = (script: string): string => `cat > meanwhile <<'EOF'\n${script}\nEOF\n`;
const REFUSE_THE_TAG =
  "cd origin.git/hooks; printf '#!/bin/sh\\nexpr $1 : .*main\\n' > update; chmod +x update";
const BRACKETED = ["[skip ci]", "[ci skip]", "[no ci]", "[skip actions]", "[actions skip]"];
const MARKERS_AT_LINE_START = ["[Skip CI]", "skip-checks:true", "skip-checks: true"];
const addToNotes = (line: string): string => `echo '\n${line}\n${line}' >> 'release notes.md'`;
const THEIRS_BEHIND_A_BRANCH = `git commit -qm theirs; git switch -qc x
git remote add fork ../fork.git; git config branch.x.remote fork`;
const LOSE_GITHUB = "git -C checkout remote set-url origin ../no/origin.git";

let root: string;
let template: string;

const environment = (): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  PATH: `${join(root, "bin")}:${process.env["PATH"] ?? ""}`,
  GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ALLOW_PROTOCOL: "file",
  GIT_EDITOR: "false",
  CLICOLOR_FORCE: "1",
});

const sh = (script: string): string =>
  execFileSync("sh", ["-ec", script], {
    cwd: root,
    env: environment(),
    encoding: "utf-8",
    stdio: "pipe",
  });

const release = (step: "check" | "publish", version = NEXT): SpawnSyncReturns<string> =>
  spawnSync("python3", [SCRIPT, step, version, "../release notes.md"], {
    cwd: join(root, "checkout/test"),
    env: environment(),
    encoding: "utf-8",
  });

const onGitHub = (): string => sh("git ls-remote --heads --tags origin.git");

const inCheckout = (): string =>
  sh("cd checkout; git for-each-ref; git status --porcelain --branch; git diff HEAD");

const putBackAsTold = (output: string): string =>
  sh(`cd checkout/test\n${output.split("\n").find((line) => line.startsWith("  git reset"))!}`);

beforeAll(() => {
  template = root = mkdtempSync(join(tmpdir(), "release-"));
  sh(REPOSITORIES);
  return () => rm(template, { recursive: true, force: true });
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "release-"));
  cpSync(template, root, { recursive: true });
  return () => rm(root, { recursive: true, force: true });
});

describe("release.py check", () => {
  it.each([NEXT, `${NEXT}-rc.0`])("accepts %s from a clean, synced, green main", (version) => {
    expect(release("check", version)).toMatchObject({ status: 0, stderr: "" });
  });

  const wrongForms = ["0.1.0", `v${NEXT}`, "0.1.0-alpha.02", "0.1.0-beta.2", `${NEXT}-rc`, ""];
  it.each([DECLARED, "0.1.0-alpha.*", ...wrongForms])("refuses the version %j", (version) => {
    const { status, stderr } = release("check", version);
    expect(status).toBe(1);
    expect(stderr).toContain(version);
    expect(stderr.trim().split("\n")).toHaveLength(2);
  });

  it.each([
    ["another branch", "on side", "git -C checkout switch --quiet --create side"],
    ["a detached HEAD", "a detached HEAD", "git -C checkout switch --quiet --detach"],
    ["a staged file", "new.ts", "cd checkout; touch new.ts; git add new.ts"],
    ["a changed file", "alpha.1.txt", `echo x > checkout/${FIXTURES}/post-alpha.1.txt`],
    ["an untracked file", "stray.txt", "touch checkout/stray.txt"],
    ["a commit GitHub lacks", "on GitHub is at", "git -C checkout commit -q --allow-empty -m x"],
    ["a commit only GitHub has", "on GitHub is at", MOVE_MAIN],
    ["the tag here", "exists in this checkout", `git -C checkout tag --no-sign v${NEXT}`],
    ["the tag on GitHub alone", "exists on GitHub", TAG_ON_GITHUB],
    ["a failed ci", "failure", `echo '${ciRuns("failure")}' > ci.json`],
    ["one failed ci of two", "failure", `echo '${ciRuns("success", "failure")}' > ci.json`],
    ["a running ci", "in_progress", `echo '${ciRuns(null)}' > ci.json`],
    ["no ci", "no ci check", `echo '${ciRuns()}' > ci.json`],
    ["an error from gh", "422", "rm ci.json"],
    ["no answer from GitHub", "on GitHub: fatal:", LOSE_GITHUB],
    ["no notes", "release notes.md", "rm release*"],
    ["blank notes", "release notes.md", "echo ' ' > 'release notes.md'"],
    ...BRACKETED.map((mark) => [`notes with ${mark}`, mark, addToNotes(`fix: ${mark} too`)]),
    ...MARKERS_AT_LINE_START.map((mark) => [`notes with ${mark}`, mark, addToNotes(mark)]),
  ])("refuses %s, names it, and changes nothing", (_, named, plant) => {
    sh(plant);
    const before = onGitHub() + inCheckout();
    const { status, stderr } = release("check");
    expect(status).toBe(1);
    expect(stderr).toContain(named);
    expect(stderr).not.toContain("Traceback");
    expect(stderr).not.toMatch(/^(.+)\n(?:.*\n)*\1$/m);
    expect(onGitHub() + inCheckout()).toBe(before);
  });

  it("names every refusal that applies at once", () => {
    sh("git -C checkout switch -qc side; touch checkout/stray.txt; rm ci.json release*");
    const { stderr } = release("check");
    const named = ["on side", "stray.txt", "422", "release notes.md"];
    expect(named.filter((it) => !stderr.includes(it))).toEqual([]);
  });
});

describe("release.py publish", () => {
  const ELSEWHERE = `git switch -qc side; touch new.ts; git add .; git commit -qm x --no-gpg-sign
touch newer.ts; git add .; echo changed > '../release notes.md'`;
  it.each([
    [NEXT, "", ""],
    [`${NEXT}-rc.0`, "", ""],
    [NEXT, ", whatever another session does meanwhile", meanwhile(ELSEWHERE)],
  ])("pushes %s as one commit, and its tag%s", (version, _, plant) => {
    const before = sh("git -C checkout rev-parse main");
    sh(`${stage(version)}git -C checkout tag --no-sign -am x unrelated
git config --global commit.gpgSign true; git config --global gpg.program false\n${plant}`);
    expect(release("publish", version).status).toBe(0);

    const commit = sh("cd checkout; [ ! -e .git/refs/release/staged ]; git rev-parse main").trim();
    expect(onGitHub()).toBe(`${commit}\trefs/heads/main\n${commit}\trefs/tags/v${version}\n`);
    expect(sh(`git -C checkout rev-parse main~ v${version}`)).toBe(`${before}${commit}\n`);
    expect(sh("git -C origin.git log -1 --format=%B main").trim()).toBe(
      `chore(release): v${version}\n\nWhat changed: no skip-checks: true.\n\n#1 is fixed.`,
    );
    expect(sh("git -C origin.git diff --name-only main~ main")).toBe(
      `package.json\n${FIXTURES}/post-alpha.2.txt\n`,
    );
  });

  it.each([
    ["the refusal of the tag by GitHub", "git push failed", REFUSE_THE_TAG],
    ["a hook", "nope", "cd checkout/.git/hooks; echo 'echo nope; false' >pre-push; chmod +x *"],
    ["a commit that fails", "git commit-tree failed", "git config --global user.name ''"],
    ["missing notes", "release notes.md", "rm release*"],
    ["notes with a skip marker", "[skip ci]", addToNotes("[skip ci]")],
    ["a ci that has failed since", "failure", `echo '${ciRuns("failure")}' > ci.json`],
    ["a main that has moved on GitHub", "on GitHub is at", MOVE_MAIN],
    ["a tag that has appeared on GitHub", "exists on GitHub", TAG_ON_GITHUB],
    ["no answer from GitHub", "on GitHub: fatal:", LOSE_GITHUB],
    ["an edit", "alpha.1.txt", `echo x >> checkout/${FIXTURES}/post-alpha.1.txt`],
    ["a staged edit", "new.ts", "cd checkout; touch new.ts; git add new.ts"],
    ["a new file", "stray.txt", `touch checkout/${FIXTURES}/stray.txt`],
    ["another version", "declares 0.1.0-alpha.3", stage("0.1.0-alpha.3")],
  ])("pushes nothing on %s, and says how to put the checkout back", (_, named, plant) => {
    const before = inCheckout();
    sh(stage() + plant);
    const there = onGitHub();
    const { status, stderr } = release("publish");
    expect(status).toBe(1);
    expect(stderr).toContain(named);
    expect(onGitHub()).toBe(there);
    putBackAsTold(stderr);
    expect(inCheckout()).toBe(before);
  });

  it("refuses for the missing stage alone when nothing was staged", () => {
    const { status, stderr } = release("publish");
    expect([status, onGitHub()]).toEqual([1, expect.not.stringContaining(NEXT)]);
    expect(stderr.split("\nnothing was pushed")[0]).toMatch(/^.*release\.py stage.*$/);
  });

  it.each([
    [1, "main has moved here", "theirs", "git commit -q --allow-empty -m theirs"],
    [1, "main has moved here behind a branch", "theirs", THEIRS_BEHIND_A_BRANCH],
    [1, "the tag has appeared here", NEXT, `git tag --no-sign v${NEXT}`],
    [0, "stage's record is stuck", NEXT, "touch .git/refs/release/staged.lock"],
  ])("exits with %i when it has released but %s", (code, _, subject, plant) => {
    sh(stage() + meanwhile(plant));
    const { status, stderr } = release("publish");
    expect(status).toBe(code);
    expect(sh("git -C checkout log -1 --format=%s main")).toContain(subject);
    sh(`cd checkout; ${stderr.split(`v${NEXT} is released, but not here: `)[1] ?? ""}
git merge-base --is-ancestor v${NEXT} main`);
    expect(onGitHub()).toContain(sh(`git -C checkout rev-parse v${NEXT}`).trim());
  });

  it.each([
    ["check", (): string => release("check").stdout + sh(bump())],
    ["stage", (): string => sh(stage())],
  ])("is preceded by the way back that %s prints for a step after it", (_, stepsThatPrint) => {
    const before = inCheckout();
    putBackAsTold(stepsThatPrint());
    expect(inCheckout()).toBe(before);
  });
});
