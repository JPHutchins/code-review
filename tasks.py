# /// script
# requires-python = ">=3.14"
# dependencies = ["camas[mcp]==0.1.36"]
# ///
"""Project tasks for code-review — a deterministic commenter for agentic PR review."""

import sys
from pathlib import Path

from camas import Claude, Command, Config, Parallel, Param, Task, run_cli

format_check = Task("npx prettier --check .", help="check formatting with prettier")
lint = Task("npx eslint src/", help="lint with eslint + typescript-eslint")
typecheck = Task("npx tsc --noEmit", help="static type-check with TypeScript")
test = Task("npx vitest run", help="run the vitest test suite")
build = Task("npx tsup", help="bundle with tsup (ESM, sourcemaps)")

_bump_version_argv = (sys.executable, "scripts/bump_version.py")
bump_version = Task(
    _bump_version_argv,
    help="derive every version surface from one version: `camas bump_version -- 0.1.0-alpha.61` "
    "(the drift guard src/version-pins.test.ts is the backstop for any surface it misses)",
)
capture_help = Task(
    (sys.executable, "scripts/capture_help.py"),
    help="capture the published-help fixtures from the freshly built dist (run after `camas build`)",
)

_workflow_yamls = tuple(
    str(p)
    for d in (Path("examples/workflows"), Path(".github/workflows"))
    for p in sorted(d.glob("*.y*ml"))
)
actionlint = Task(
    ("uvx", "--from", "actionlint-py", "actionlint", *_workflow_yamls),
    when=("examples/workflows", ".github/workflows"),
    help="lint GitHub Actions workflow YAML (examples + repo workflows)",
)

autofix = Task(
    "npx prettier --write {paths}",
    mutates=True,
    paths=".",
    help="format changed files with prettier",
)

checks = Parallel(
    format_check,
    lint,
    typecheck,
    test,
    actionlint,
    help="all read-only checks in parallel",
)

ci = Parallel(checks, build, help="full CI pipeline")

release = Command(
    (sys.executable, "scripts/release.py", "check", "{version}", "{notes}"),
    (*_bump_version_argv, "{version}"),
    build,
    capture_help,
    (sys.executable, "scripts/release.py", "stage"),
    "uv run tasks.py ci",
    (sys.executable, "scripts/release.py", "publish", "{version}", "{notes}"),
    params={
        "version": Param(str, help="the version to release, such as 0.1.0-alpha.77"),
        "notes": Param(
            str,
            help="the release notes: a file outside the checkout, by absolute path or from its root",
        ),
    },
    help="from a clean, synced, green main: bump every version surface, check, commit, tag and push",
)

_ = Config(
    default_task=ci,
    agent=Claude(fix=autofix, check=checks),
)

if __name__ == "__main__":
    run_cli(globals())
