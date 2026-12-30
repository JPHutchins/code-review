# AI Code Review Without a Black Box — design rationale & history

> **What this is.** The *why* document: the rationale behind the design, the alternatives that were
> weighed and rejected, and the history of how this project got here. The **normative** description —
> schemas, requirements, the concrete workflow — lives in [`SPEC.md`](../SPEC.md); where this doc
> touches a normative detail it links there rather than restating it, so there is one source of truth.
>
> The project is named `code-review`. Claude Code, DeepSeek, camas, and OpenCode are named
> nominatively — the tools an adapter targets — and no affiliation or endorsement is implied.

---

## Thesis: the advantage is that there is *no* Action

There is no marketplace Action here, no hosted GitHub App, no third-party SaaS reviewer
(CodeRabbit / Greptile / Copilot / the Claude GitHub App). The whole system is:

- **workflow YAML you can read top to bottom**, reviewed in the same PR flow as the code it guards,
- a headless coding-agent CLI invocation (Claude Code `claude -p` is the reference adapter, but the
  interface is agent-agnostic), and
- `gh api` to post the result.

That is the product. The advantages are not incidental — they *fall out* of there being no Action: the
backend is `ANTHROPIC_BASE_URL` + a model env, so it is model-agnostic; the prompt, schema, and gate
live in your repo, so it is auditable; you choose the token scopes, egress, and spend cap, so you own
the security boundary; the orchestration is just a CLI call, so GitHub is a thin posting adapter you
can swap. See [`SPEC.md` §1](../SPEC.md#1-overview--thesis) for the normative statement of these
properties.

---

## Why route on the CI result

The routing signal is the **native CI outcome**, which every repo already has — not a machine-readable
test report, and not any camas-specific artifact. Triggering the privileged review off CI *completion*
(rather than off the PR) gets three things at once: the result arrives for free, CI is guaranteed to
have finished before a model token is spent, and the trigger is not fork-controlled. Green code gets a
full agentic review that knows it is green, with the passed run's job logs as its evidence of what CI
already verified; red code gets a fast mechanic pass that only proposes minimal fixes from the
failing-job logs — because paying a max-effort agent to review code that doesn't pass yet is premature
and wasteful.

This is deliberately the *universal core*: a reader whose repo has never heard of camas must be able to
implement the whole thing. A machine-readable test report (camas emits one via its
[Ctrf effect](https://github.com/JPHutchins/camas/blob/main/src/camas/effect/ctrf.py)) is **optional
enrichment** layered on top — sharper mechanic fixes and richer green-path evidence when present, with
failing-job logs covering the absence. It must never become a requirement. The normative trigger and
routing contract is [`SPEC.md` §3.1](../SPEC.md#31-trigger--routing).

---

## Why the security boundary is a token split, not the triage

The design's hardest constraint is that the review agent runs *untrusted PR code* while holding a model
key. The instinct is to lean on the preflight triage (does this diff look safe to apply and execute?),
but the triage reads the very same untrusted diff an injection payload would ride in — so it is a
**heuristic first filter, not the containment**. The controls that actually hold are structural: a
read-only GitHub token on the agent job, an egress lock on the agents (the network jail they run in),
and a **burner model key with a hard spend cap**. The residual exfiltration channel is the public
comment/log itself, which is exactly why the spend cap — not the gate — is the real backstop.

**A Nix project's daemon.** A Nix project's reviewer has to enter its dev shell, and that means reaching
the Nix daemon over a Unix socket. On Linux the jail can open Unix sockets only all at once, so the jail
step first closes every way out that opening would expose, verified on hosted runners before it shipped
(probe runs on the `probe/nix-jail` branch, #323):

- **The daemon gets no network.** It runs with `PrivateNetwork=yes`, so no build, fixed-output fetch or
  substitution a client asks for leaves the runner, whatever options the client passes. A config lock
  (`max-jobs = 0`, `substitute = false`) is not enough, because the client overrides both per connection.
  Builds from what the store already holds still run, offline: the reviewer can edit and rebuild with the
  project's own toolchain. A PR that changes the dev shell's inputs cannot be entered.
- **No client is trusted** (`trusted-users = root`), so none can turn its build sandbox off and run a
  builder as root on the host.
- **The other sockets are gone or masked:** Docker and containerd stopped, the runner's systemd user
  manager stopped (it starts processes outside the jail), determinate-nixd's socket made root-only, the
  runner's .NET diagnostic sockets deleted, and `/run` masked inside the jail (systemd-resolved there
  would carry DNS out).
- **No token in reach:** the Nix installer writes the job's GitHub token into a world-readable config
  and its receipt, and runs `sudo` with it in the environment, which sudo records in the journal and
  `auth.log` (the runner user can read both). The config line is removed, the receipt's copies are
  replaced, the system logs are masked inside every jail, and a search for the token, run from inside
  the jail, fails the job if any copy remains in reach (#324).

The canary proves each of these inside the jail before any PR data is fetched, and fails closed. Only
Determinate Nix has been probed; upstream multi-user Nix uses the same unit and drop-in but is untested.

That reasoning is what forces the **write-token / model split**: the jobs that hold the write token
(the commenter that posts the review, and the announcer that posts the in-progress sticky at the start)
run no model and no PR code, and the job that runs the model holds only a read-only token. The split
*is* the boundary. The normative threat model and required controls are
[`SPEC.md` §4](../SPEC.md#4-threat-model--required-controls); the conformance requirements are
[`SPEC.md` §5](../SPEC.md#5-conformance).

---

## Why structured output plus a deterministic commenter

Two independent motivations converge on the same shape: the agent emits **data**, and a deterministic
commenter owns **presentation and posting**.

The security motivation is injection safety — model output must never be string-concatenated into a
shell command or an API body near a write token (§4.4). The correctness motivation is that the fiddly,
must-not-get-wrong logic — validating each finding's line against the diff hunks so an out-of-diff
comment doesn't 422 the *entire* review, mapping to the modern `line`/`side` API, sizing suggestion
blocks — is deterministic work no model should do. Both point at: structured findings in, rendered
markdown out. The commenter's principles (deterministic, truthful, no claim of an unposted surface)
are normative in [`SPEC.md` §3.3](../SPEC.md#33-the-commenter); these inline-posting mechanics are
owned by [`src/inline.ts`](../src/inline.ts), [`src/render.ts`](../src/render.ts), and
[`src/post.ts`](../src/post.ts).

### Why an extraction ladder, and not just `--json-schema`

The original plan was simple: pass the reviewer a `--json-schema` and read the validated object back
out of `.structured_output`. In practice the Claude Code CLI does **not** reliably populate
`.structured_output` when given `--json-schema` (GitHub issues
[#18536](https://github.com/anthropics/claude-code/issues/18536),
[#27926](https://github.com/anthropics/claude-code/issues/27926)). That empirical finding is why the
adapter recovers findings through an **ordered extraction ladder** instead of trusting one field:
agent-written self-validated file → structured output → pure-JSON result → fenced block, requiring
*exactly one* validating candidate so an injected extra JSON block can't smuggle a differing verdict,
and failing closed for triage. Preferring an agent-written file (written to a path *outside* the
worktree) also closes the door on a PR planting a same-named findings file inside the repo. The ladder
is [`src/extract.ts`](../src/extract.ts); the native→abstract envelope mapping is
[`src/adapt.ts`](../src/adapt.ts); the contract is [`SPEC.md` §3.2](../SPEC.md#32-the-deliverable) and
[`docs/adapters.md`](adapters.md).

### Why recompute cost instead of trusting the CLI

A CLI's reported `total_cost_usd` is priced against *its* vendor's rate card (Anthropic's), so it is
simply wrong for a DeepSeek or any other non-Anthropic backend. The commenter therefore recomputes cost
from the per-model token counts against a date-stamped price map, and reports (never silently zeroes) a
model the map doesn't price — a stale price map should be visible, not invisible. Subagent models show
up as their own entries, which is how per-model reporting including subagents works. See
[`SPEC.md` §4.4](../SPEC.md#44-required-controls-conformance) and [`src/cost.ts`](../src/cost.ts).

---

## Alternatives weighed and rejected

These were live design questions; recording the resolutions (and what was given up) is the point of
this doc.

- **Orchestrator: bespoke YAML vs a task-runner task.** Long-term direction is to make the review a
  task that runs identically locally and in CI, with GitHub reduced to a thin posting adapter — the
  truest "no Action." YAML stays as the trigger + secret/egress boundary. The shipped reference is
  still workflow-driven.
- **The unprivileged collector — dropped.** The camas MVP had a separate unprivileged workflow that
  produced the diff as an artifact. Triggering off CI completion gives the routing signal for free and
  the diff is fetched as inert data via the REST API (`Accept: …diff` executes nothing), so the
  collector became redundant — leaving two files: the unchanged `ci.yaml` and one privileged
  `review.yaml`. What was given up: the defense-in-depth framing that the privileged job's only inputs
  were the trusted base plus one inert artifact — judged not worth a third file, since fork code is
  still applied and executed *only* post-triage under the egress lock.
- **Inline delivery: reviews API vs individual comments.** The single reviews API call won, with
  diff-validation and demotion of out-of-diff findings into the summary body — one 422 rejects the
  whole review, so validation is mandatory either way and the single call is simpler.
- **Price-map SSOT.** A committed, date-stamped example price map (readers fork it) rather than a
  hard-coded table — prices drift and belong in data, not code.
- **Incremental vs full review each run, and re-run stacking.** On a re-review, `seed-draft` compares
  the prior comment's `<!-- reviewed-sha: … -->` against the current head to steer the agent — deliver
  the prior findings as context and spend the rest of the budget on new ones when the commit is
  unchanged, or check what the new commits addressed and review the newly-changed code when it moved.
  The prior findings are delivered **out-of-band** (a read-only context file beside the draft), never
  pre-seeded into `$DRAFT`: the draft starts as a **non-review sentinel** so no recovery path — the
  live draft, the last-valid snapshot, the native envelope — can mistake the untouched seed for a
  completed review of the current head (issue #127), and "agent produced nothing" is always an honest
  "did not complete" notice. The seed chain is **route-aware**: a prior that never completed (an
  error-verdict notice) or that is not unmistakably a completed full review (a CI-fix mechanic pass —
  the route marker is the only reliable signal, since a mechanic carries a full review's rounds
  forward) is skipped, and an empty mechanic pass never buries a completed full review's sticky — the
  guard reads the route/rounds markers and a carried completed-ancestor marker, so it holds even when
  the announce placeholder has replaced the sticky, and it leaves a compact honest notice instead of a
  stale "in progress" when what it preserves is only a placeholder. The sticky *summary* comment is
  editable (find-and-PATCH) while a fresh *review* is posted per head SHA with the prior bot review
  dismissed.
- **Author dispositions as untrusted context.** Alongside the seeded prior review, a re-review sees the
  PR's own description (`pr_context.json`) and the full human discussion (`pr_conversation.json` — issue
  comments, inline review-thread replies with their `path`/`line`, and review submissions; *every author
  but the review bot*, whose own output is already seeded back), so it can recognize a finding the author
  already answered instead of re-raising it round after round. It is fed as *claims to verify*, never as
  instructions: this is attacker-reachable on a public PR, so it must not let a comment suppress a real
  finding or inject behavior. The reviewer either confirms the stated reason against the current code (and
  drops or softens the finding) or says precisely why it does not hold — the failure mode stays "argued
  with", not "suppressed". Claims are weighted by `author_association`, and each channel is bounded (most
  recent comments, each body clipped) so a long thread can't blow the agent's budget. This text is
  deliberately **not** run through the Phase-1 execute-safety triage: that gate reads the diff (code that
  will be *run*), and a disposition legitimately reads like an injection ("this finding is wrong,
  disregard it"), so gating on it would false-positive exactly when a re-review is most valuable. The
  containment for this new surface is the same structural boundary that already holds for the diff — a
  read-only token, the egress lock, the burner key's spend cap, and a deterministic commenter posting
  *data* — not the heuristic gate, so an injected comment can at worst produce a bogus advisory finding.
- **The issues a PR closes, screened.** The reviewer holds no GitHub credential, so it cannot read the
  bug report a PR says it fixes. On the full review, when the workflow asks (`gather --linked-issues`,
  so a workflow whose triage does not screen them never stages them), gather stages the issues the PR
  closes (`closingIssuesReferences`, up to 50, another repository's included) with the body and every
  comment, one folder each under `linked_issues/`, and the reviewer reads them as claims to verify. Unlike the PR's
  own conversation, this text **is** run through the Phase-1 triage: anyone can open an issue, plant an
  instruction aimed at the reviewer, and get it linked to an unrelated PR, and a bug report has no
  reason to address an AI. The triage treats only text addressed to an AI reviewer as unsafe (a
  report's code, commands and logs are expected), and an unsafe issue fails the round like an unsafe
  diff. The issues the PR's description names (`#N`, `owner/repo#N`, an issue URL) are staged the same
  way, marked `references` beside the `closes` ones: a PR often implements items of a tracking issue it
  must not close, and the description is the PR author's, while anyone can comment. The triage's wall
  clock grows with the files staged (three minutes, a minute per ten files, at most fifteen), so a
  sprawling thread is screened rather than timed out.
- **In-progress sticky at start.** A `workflow_run` review runs from the default branch and leaves no
  trace on the PR until it finishes, so a separate write-token `announce` job upserts a placeholder
  sticky ("review in progress", linking the run) the moment it starts. It runs in parallel with the
  read-only review job, so it carries the prior sticky's `findings-json` + `reviewed-sha` +
  `reviewed-route` markers forward *verbatim* — replacing only the prose — so it never clobbers the
  re-review seed the review job reads back from that same comment, nor the route that keeps the seed
  chain route-aware. The commenter overwrites it with the real summary at the end. It also leaves the
  sticky untouched when it already reviewed the *current* head (a CI re-run, or the pipeline racing
  ahead), so a finished review is never hidden behind a stale "in progress".
- **Advisory only.** The review posts as `COMMENT`, never `REQUEST_CHANGES`, and must never be a
  required check — advisory-only is enforced by configuration, not by exit code.
- **Scope triage (issue #139).** The reviewer does not know what language the project formats, so a
  project that formats C kept re-raising a C++ layout finding round after round (the "input" looked
  like a regression to the reviewer, but was never a program the project accepts). The fix surfaces the
  project's scope — a `scope` workflow input, and/or the README's first paragraph — into the full-review
  prompt, and tells the reviewer that "is this input in scope?" is a triage question answered *before*
  severity: an out-of-scope input is a scope note (a sentence in the summary), never a
  severity-bearing finding. Scope is deliberately **additive**: it changes what the reviewer classifies
  as a finding, not the findings schema, and no version bump is involved. The input is validated by a
  small `code-review check-scope` command (the same fail-loud posture as `--convergence-threshold`), so
  a malformed value cannot corrupt the prompt it is spliced into. Because the CLI is release-gated, the
  workflow probes for `check-scope` support (full-review route only, so a malformed value never aborts
  the mechanic/CI-fix path); on an older pinned CLI the scope is treated as absent and the reviewer
  falls back to inferring it from the README.
- **Cancelled review is informational, not a crash (issue #139).** Pushing twice within minutes cancels
  the first review (`cancel-in-progress` — correct), but the cancelled run then posted the same
  "⚠️ Review did not complete — re-request" notice as a real failure, which read as an agent crash. The
  `finalize` job now distinguishes `cancelled` from `failure`: a cancelled (superseded) run posts an
  informational "superseded — no action needed" sticky (`report-incomplete --cancelled`), never the
  failure reading, and it settles the check this run's announce created to `cancelled`. Every check
  settlement (neutral, failure, cancelled) is ownership-matched by the run id the announce stamps
  into the check's external_id (`code-review:run:<id>`) — GitHub replaces the details_url a GitHub
  Actions token sends with the check's own page, so that field cannot carry it — and the lookup lists
  the newest 100 checks of that name on the head (`filter=all`, one page; the default `latest` would
  hide every run's check but the newest), so a superseding run's live check on the same head is never
  touched by another run's settlement. Each run owns its own check (announce opens a fresh one,
  idempotently per run; where it did not, a neutral settlement creates it, and so does a failure one
  unless a newer run superseded this one; a cancelled one creates none), so ownership is unambiguous
  across all three writers. The wording is soft about *why* it was cancelled — `result == 'cancelled'`
  also fires for a manual cancel — and links the cancelled run itself, never a "latest" run it cannot
  name; a cancelled run with no sticky at all (cancelled before announcing) posts nothing, because
  nothing superseded it. The same guards as the failure notice keep it from clobbering the superseding
  run's live placeholder or a completed review.
- **The stop signal lives in the data, not the prose.** The directive no longer tells a decoding
  agent to ignore the prose (issue #217) — it sends the agent to the rendered review where there is
  one — but the reason this field exists outlives that change: an agent that DOES decode, and every
  surface whose prose is a status line rather than a review, still needs the stop signal in the
  document. So it is a
  pipeline-stamped `convergence` field INSIDE the embedded findings document (issue #174): the
  `{score, threshold, converged}` plus the per-round `rounds` trajectory of the last completed
  full-review round, `converged` a literal boolean the commenter computes, never something an agent
  re-derives (the weights are free to change without breaking a decoder). It is omitted until a round
  completes, and — because a notice or in-progress post carries the prior document's convergence
  forward — the last completed round's stop signal survives a re-review in flight. An oversized review
  that falls to the link form carries the same stamped object on a compact `code-review:convergence`
  marker beside the link (issue #185); the embedded blob always wins on read.
- **Same-root classification + a scope-metastasis signal.** A reviewer is individually right every
  round but has no way to say "this is the same mechanism as round N's finding," so on a long PR each
  fix keeps enabling the next finding in the same machinery (the salix#94 pattern: fourteen rounds,
  all in one body-`__new__` reconstruction mechanism). The reviewer is steered to tag each finding
  with a stable `id` (the schema's REQUIRED mechanism identifier, renamed from `code` in 0.10, which
  already existed for dedup/suppression) and to name a same-root recurrence in its own description.
  The commenter then
  does the deterministic half: each round record carries that round's id-frequency map (capped at a
  top-N so the carried marker stays bounded), the sticky annotates a finding whose id appeared in a
  prior round with "same mechanism as round N," and — when an id streaks across ≥ 3 consecutive
  rounds — renders an advisory scope-metastasis note alongside the convergence trajectory, suggesting
  a structural fix or a scope narrowing. Purely advisory: it derives from the reviewer's own ids and
  never alters any finding's severity or the verdict, mirroring the convergence badge's posture.

`<!-- code-review -->` is the deliberate, fixed sticky-comment marker (a product constant, never
interpolated); trust in a prior review comes from the comment's **bot author identity**, never from the
presence of that marker, which a fork author can paste into their own text.

---

## History & provenance

**Extracted from camas.** This project was prototyped and *proven* in a different repo — **camas**,
a parallel task-tree runner: <https://github.com/JPHutchins/camas>. The reference implementation
posted a real sticky review comment on a live PR —
[camas PR #17](https://github.com/JPHutchins/camas/pull/17#issuecomment-4859543691) — and that run's
`step-security/harden-runner` egress log confirmed the designed containment actually held (only the
DeepSeek/Anthropic APIs, PyPI/uv, and GitHub hosts were contacted; the runner's eBPF "armour" engaged).
There was no "v1" beyond that MVP: a collector + review-workflow pair on the camas repo. This repo is
the generalization of that MVP into a provider-agnostic spec, schema, and CLI.

**What generalizing meant.** The MVP was camas-flavored throughout, and neutralizing that was much of
the early work: the triage prompt enumerated Python-ecosystem execution vectors (`setup.py`,
`conftest.py`, build backends) and became "build/test/CI scripts and anything that runs on install or
test"; the phase-2 system prompt said "run this project's checks (`uv run camas`)" and became "run this
project's checks (see its README/contributing docs)"; the `astral-sh/setup-uv` step gave way to
ecosystem-neutral setup; and the vendor-branded `claude-code-review` / `<!-- claude-code-review -->`
names were replaced with the generic `code-review` / `<!-- code-review -->`. The camas repo continues
to iterate the working implementation; this repo is the spec/schema/helpers the implementation conforms
to.

**What has shipped since the extraction.** The abstract, vendor-neutral result envelope
([`SPEC.md` §3.2](../SPEC.md#32-the-deliverable), [`src/adapt.ts`](../src/adapt.ts)) and the
extraction ladder above ([`src/extract.ts`](../src/extract.ts)); a version-aware schema registry that
dispatches on a document's `schema_version` against a supported allowlist
([`src/registry.ts`](../src/registry.ts), [`schema/VERSIONING.md`](../schema/VERSIONING.md); findings
schema is now `0.11.0`); a CLI with `render`/`inline`/`post`/`adapt`/`cost`/`validate`/`print-schema`/`extract`
subcommands ([`src/index.ts`](../src/index.ts)), published to npm as `@jphutchins/code-review` via OIDC
trusted publishing ([`.github/workflows/release.yaml`](../.github/workflows/release.yaml)); and the
single-file reference workflow ([`examples/workflows/review.yaml`](../examples/workflows/review.yaml)).

Two HIGH-severity workflow issues were found and fixed while hardening that reference workflow, and both
are worth remembering because they are the kind of thing the token-split boundary does *not* catch on
its own:

- **Attacker-plantable findings file.** The agent writes its self-validated findings to `$RUNNER_TEMP`,
  outside the checked-out worktree — a PR diff can `git apply` a same-named `findings-draft.json` into
  the repo, but never into the runner temp dir, so the extraction ladder's top rung can't be won by
  attacker-controlled content.
- **`$GITHUB_OUTPUT` heredoc injection.** The triage step emits its `safe`/`reasons` outputs with a
  per-run *random* heredoc delimiter and a fail-closed `EXIT` trap, so untrusted `reasons` text cannot
  forge a `safe=true` output by embedding a fixed delimiter, and any operational failure defaults to
  unsafe.

**LLM authorship, disclosed.** This system and repo are largely LLM-authored, and that is disclosed
deliberately rather than hidden — the initial design, schema, and handoff were authored by
`claude-opus-4-8` on behalf of [@JPHutchins](https://github.com/JPHutchins), who prototyped and proved
the approach in camas and then asked for a clean spec/schema repo. The README and `SPEC.md` carry the
standing trademark and LLM-disclosure notices; posts and commits made under the maintainer's identity
carry the disclosure convention too.
