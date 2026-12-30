#!/usr/bin/env python3
"""The parts of `camas release` around the tasks: refuse, record what is checked, publish that."""

import json
import os
import re
import subprocess
import sys
from collections.abc import Iterator
from pathlib import Path
from typing import NamedTuple, assert_never

NUMBER = r"(?:0|[1-9][0-9]*)"
VERSION = re.compile(rf"{NUMBER}\.{NUMBER}\.{NUMBER}-alpha\.{NUMBER}(?:-rc\.{NUMBER})?")
SKIP_MARKER = re.compile(
    r"\[(?:skip ci|ci skip|no ci|skip actions|actions skip)\]|^skip-checks: *true", re.I | re.M
)
MAIN = "refs/heads/main"
STAGED = "refs/release/staged"
FIXTURES = "test/fixtures/published-help"
PUT_BACK = (
    "To go back, dropping tracked and staged changes and new help fixtures, but no commits:\n"
    f"  git reset --hard && git clean -fd -- :/{FIXTURES} && git update-ref -d {STAGED}"
)
FOLLOW = "git fetch origin --tags --force && git switch main && git merge origin/main"


def main() -> None:
    os.chdir(git("rev-parse", "--show-toplevel").removesuffix("\n"))
    match sys.argv[1:]:
        case ["check", version, notes]:
            check(version, Path(notes), git("rev-parse", "HEAD").strip())
        case ["stage"]:
            stage()
        case ["publish", version, notes]:
            publish(version, Path(notes), git("rev-parse", "HEAD").strip())
        case _:
            raise SystemExit("usage: release.py check|publish <version> <notes file> | stage")


class WrongForm(NamedTuple):
    version: str


class PackageDeclares(NamedTuple):
    found: str
    wanted: str


class NotOnMain(NamedTuple):
    branch: str


class CheckoutChanged(NamedTuple):
    changes: str


class NotStaged(NamedTuple):
    ref: str


class MainDiffers(NamedTuple):
    here: str
    on_github: str


class NoAnswerFromGitHub(NamedTuple):
    error: str


class TagExists(NamedTuple):
    tag: str
    where: str


class CiNotPassed(NamedTuple):
    commit: str
    found: str


class NoNotes(NamedTuple):
    path: Path


class SkipsTheWorkflow(NamedTuple):
    marker: str


type Refusal = (
    WrongForm
    | PackageDeclares
    | NotOnMain
    | CheckoutChanged
    | NotStaged
    | MainDiffers
    | NoAnswerFromGitHub
    | TagExists
    | CiNotPassed
    | NoNotes
    | SkipsTheWorkflow
)


def check(version: str, notes: Path, head: str) -> None:
    text = written(notes)
    if refused := (*before_the_bump(version, head), *refusals(version, notes, text, head)):
        raise SystemExit("\n".join((*map(explained, refused), "nothing was changed")))
    print(f"v{version} can be released. Until the push, nothing is released. {PUT_BACK}")


def stage() -> None:
    git("add", "--update")
    git("add", FIXTURES)
    git("update-ref", STAGED, git("write-tree").strip())
    print(f"staged the release. {PUT_BACK}")


def publish(version: str, notes: Path, head: str) -> None:
    text, tree = written(notes), git("for-each-ref", "--format=%(objectname)", STAGED).strip()
    if refused := (*since_stage(version, tree), *refusals(version, notes, text, head)):
        raise SystemExit("\n".join((*map(explained, refused), f"nothing was pushed. {PUT_BACK}")))
    tag, message = f"v{version}", f"chore(release): v{version}\n\n{text}"
    commit = git("commit-tree", tree, "-p", head, stdin=message, on_failure=PUT_BACK).strip()
    refs = (f"{commit}:{MAIN}", f"{commit}:refs/tags/{tag}")
    git("push", "--atomic", "--no-follow-tags", "origin", *refs, on_failure=PUT_BACK)
    subprocess.run(("git", "update-ref", "-d", STAGED))
    released = f"{tag} is released, but not here: {FOLLOW}"
    git("update-ref", MAIN, commit, head, on_failure=released)
    git("tag", "--no-sign", tag, commit, on_failure=released)
    print(f"{tag} is released: release.yaml publishes it to npm")


def written(notes: Path) -> str:
    return git("stripspace", stdin=os.fsdecode(notes.read_bytes())) if notes.is_file() else ""


def before_the_bump(version: str, head: str) -> Iterator[Refusal]:
    if version == (declared := declared_in(head)):
        yield PackageDeclares(declared, version)
    if changes := changes_since_commit():
        yield CheckoutChanged("\n".join(changes))


def since_stage(version: str, tree: str) -> Iterator[Refusal]:
    if not tree:
        yield NotStaged(STAGED)
        return
    if version != (declared := declared_in(tree)):
        yield PackageDeclares(declared, version)
    unstaged = (line for line in changes_since_commit() if line[1] != " ")
    if changes := (*unstaged, *git("diff", "--cached", "--name-only", tree).splitlines()):
        yield CheckoutChanged("\n".join(changes))


def refusals(version: str, notes: Path, text: str, head: str) -> Iterator[Refusal]:
    tag = f"refs/tags/v{version}"
    if VERSION.fullmatch(version) is None:
        yield WrongForm(version)
    if (branch := git("branch", "--show-current").strip()) != "main":
        yield NotOnMain(branch or "a detached HEAD")
    if tag in git("for-each-ref", "--format=%(refname)", "refs/tags").splitlines():
        yield TagExists(f"v{version}", "in this checkout")
    match refs_on_github(tag):
        case NoAnswerFromGitHub() as refusal:
            yield refusal
        case on_github:
            if (main_there := on_github.get(MAIN, "no commit")) != head:
                yield MainDiffers(head, main_there)
            if tag in on_github:
                yield TagExists(f"v{version}", "on GitHub")
    if (conclusions := ci_conclusions(head)) != {"success"}:
        yield CiNotPassed(head, ", ".join(sorted(conclusions)) or "no ci check")
    if not text:
        yield NoNotes(notes)
    yield from map(SkipsTheWorkflow, dict.fromkeys(SKIP_MARKER.findall(text)))


def declared_in(tree: str) -> str:
    return str(json.loads(git("show", f"{tree}:package.json"))["version"])


def changes_since_commit() -> list[str]:
    return git("status", "--porcelain", "--untracked-files=normal").splitlines()


def refs_on_github(tag: str) -> dict[str, str] | NoAnswerFromGitHub:
    answer = asked("git", "ls-remote", "origin", MAIN, tag)
    if answer.returncode != 0:
        return NoAnswerFromGitHub(answer.stderr.strip())
    return {name: commit for commit, name in map(str.split, answer.stdout.splitlines())}


def ci_conclusions(head: str) -> frozenset[str]:
    answer = asked("gh", "api", f"repos/{{owner}}/{{repo}}/commits/{head}/check-runs?check_name=ci")
    if answer.returncode != 0:
        return frozenset({answer.stderr.strip()})
    runs = json.loads(answer.stdout)["check_runs"]
    return frozenset(run["conclusion"] or run["status"] for run in runs)


def asked(*command: str) -> subprocess.CompletedProcess[str]:
    env = {**os.environ, "CLICOLOR_FORCE": "0"}
    return subprocess.run(command, capture_output=True, encoding="utf-8", env=env)


def explained(refusal: Refusal) -> str:
    match refusal:
        case WrongForm(version):
            return f"{version!r} is not of the form 0.1.0-alpha.77 or 0.1.0-alpha.77-rc.0"
        case PackageDeclares(found, new):
            return f"package.json declares {found}{' already' if found == new else ', not ' + new}"
        case NotOnMain(branch):
            return f"on {branch}, not main"
        case CheckoutChanged(changes):
            return f"the checkout has changes:\n{changes}"
        case NotStaged(ref):
            return f"there is no {ref}: `release.py stage` makes it before the full check"
        case MainDiffers(here, on_github):
            return f"this checkout is at {here}, but main on GitHub is at {on_github}"
        case NoAnswerFromGitHub(error):
            return f"git could not read main and the tags on GitHub: {error}"
        case TagExists(tag, where):
            return f"tag {tag} already exists {where}"
        case CiNotPassed(commit, found):
            return f"ci has not passed on {commit}: {found}"
        case NoNotes(path):
            return f"{path} is missing or empty: it holds the release notes"
        case SkipsTheWorkflow(marker):
            return f"the notes hold {marker!r}, which makes GitHub skip release.yaml"
        case _:
            assert_never(refusal)


def git(*arguments: str, stdin: str = "", on_failure: str = "") -> str:
    done = subprocess.run(("git", *arguments), input=os.fsencode(stdin), stdout=subprocess.PIPE)
    if done.returncode != 0:
        sys.exit(f"{os.fsdecode(done.stdout)}git {arguments[0]} failed. {on_failure}".rstrip())
    return os.fsdecode(done.stdout)


if __name__ == "__main__":
    main()
