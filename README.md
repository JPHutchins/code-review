# code-review

Build an **agentic pull-request reviewer out of workflow YAML you own** — no marketplace Action, no
hosted GitHub App, no SaaS reviewer. A headless coding-agent CLI reviews the PR and emits structured
findings; a deterministic commenter you control renders and posts the sticky summary and inline
suggestions. **Claude Code (`claude -p`) is the reference adapter — the same shape fits other agent
CLIs (e.g. OpenCode) and any Anthropic-compatible model backend.** You own the prompt, the schema,
the security boundary, and the cost.

> **Status: alpha.** The approach is proven — a live review on
> [camas PR #17](https://github.com/JPHutchins/camas/pull/17#issuecomment-4859543691). This repo is
> the reusable **spec + schema + CLI + templates**: [SPEC.md](SPEC.md) is normative, the schemas live
> in [schema/](schema/), and the commenter ships as
> [`@jphutchins/code-review`](https://www.npmjs.com/package/@jphutchins/code-review).

## Why "no Action"

| Because there's no Action… | You get |
| --- | --- |
| The backend is a CLI + `ANTHROPIC_BASE_URL` + a model env | **Agent- & model-agnostic** — no vendor lock |
| The prompt, schema, and gate live in your repo | **Transparent & auditable** |
| You choose token scopes / egress / spend cap | **You own the security boundary** |
| The orchestration is just a CLI call | **Portable** — GitHub is a thin posting adapter |

## The CLI

The npm package is the **deterministic commenter** — the presentation and posting layer that no
model should do, plus the adapter glue between an agent CLI's native output and the abstract result
envelope defined in [`src/schema.ts`](src/schema.ts) (the deliverable of
[SPEC §3.2](SPEC.md#32-the-deliverable)).

```sh
npm install -g @jphutchins/code-review
# or per invocation:
npx @jphutchins/code-review <subcommand>
```

| Subcommand | What it does |
| --- | --- |
| `post` | Post a complete review from findings + envelope + diff — the one-call path. The findings are listed in the sticky summary; `--inline` renders the in-diff ones as comments on the diff instead. Also renders the review into `$GITHUB_STEP_SUMMARY`: the sticky is overwritten each round, the run summary keeps each round as it stood |
| `gather` | Resolve the PR from the CI head SHA and gather the review inputs (diff with git-diff fallback, PR context, prior bot review, the implementer's answers in PR comments (verdict tables and `Review-Response:` lines; a commit message never answers a finding), the CI run's job logs — the failing jobs', up to 20, on a failure, the jobs that ran, up to 64, on a pass — and, with `--linked-issues` on a pass, the issues the PR closes or its description names, with every comment, for the triage to screen) into the directory named by `--out-dir` (default: the current directory; the shipped workflows use `$RUNNER_TEMP/gather`) |
| `parse-command` | Resolve a PR's head from its number and parse a ChatOps trigger comment (`/code-review [24m] [$1.00] <instructions>`) into review overrides — the on-demand comment trigger |
| `react` | Add/remove a GitHub comment reaction — the ChatOps acknowledgement (👀 on receipt, 🚀 on completion) |
| `await-ci` | Wait for a PR head's CI run to conclude and emit its real conclusion, run id and run attempt — so an on-demand comment review routes on the CI result (success → full, failure → mechanic) instead of reviewing blind |
| `check-scope` | Validate + normalize the workflow's `scope` input (the languages/inputs the project accepts) and print the normalized list for the review prompt, or nothing when empty (the reviewer then infers scope from the README's first paragraph); a structurally malformed value is rejected rather than spliced in as-is |
| `render` | Render the sticky-comment markdown from findings + usage + prices |
| `inline` | Build the GitHub reviews `comments[]` payload from findings + diff (in-diff validation; strays demote to the summary) |
| `adapt` | Map a native agent-CLI result envelope onto the abstract result envelope (`src/schema.ts`) |
| `extract` | Recover findings/triage JSON from a native envelope via the deterministic extraction ladder |
| `validate-patches` | Validate each finding's `patch` against the real PR-head file, aligning the finding's line range to it and keeping the patch (projected into a suggestion at render time), or dropping the patch |
| `cost` | Recompute USD cost from the envelope's per-model token counts + a price map |
| `validate` | Validate findings JSON against the published schema |
| `print-schema` | Print a bundled schema (findings, triage, prices) |

Every helper is usable standalone; the reference workflow composes them. The comment templates are
user-swappable — pass `--template` / `--inline-template` to `post` to override the bundled defaults
in [templates/](templates/). See [docs/adapters.md](docs/adapters.md) for the adapter contract and
`code-review <subcommand> --help` for flags.

## Quickstart

1. Copy [examples/workflows/review.yaml](examples/workflows/review.yaml) into `.github/workflows/`.
   Your existing CI workflow is untouched — edit the `workflows: ["CI"]` filter to match its `name:`.
2. Set the `API_BASE_URL` Actions **variable** — your provider's Anthropic-compatible endpoint,
   e.g. `https://api.deepseek.com/anthropic` — and add a repo secret `MODEL_API_KEY`, a **burner
   key with a hard spend cap** (it is exposed to untrusted PR code during the contained review
   window). Both are required: with no endpoint configured the workflow fails loudly rather than
   letting the CLI pick where your key gets sent.
3. Commit `.github/prices.json` (fork [schema/prices.example.json](schema/prices.example.json) and
   fill in your provider's per-token rates, and set `_updated` to the day you verified them — the
   staleness warn keys on it) — without it the cost footer renders **N/A**
   ([SPEC §4.4](SPEC.md#44-required-controls-conformance)).
4. Merge to your default branch first — `workflow_run` only fires from the default branch, so the
   introducing PR won't review itself — then open a test PR.
5. Egress needs no discovery run: the review agents' network jail reaches only the model host and the
   hosts you add in the `EXTRA_ENDPOINTS` Actions variable, and the write-token jobs always lock egress
   ([SPEC Appendix A](SPEC.md#appendix-a--reference-realization-github-actions-non-normative)).
6. Optional — add on-demand reviews too: copy
   [examples/workflows/review-on-comment.yaml](examples/workflows/review-on-comment.yaml) so a
   write-access user can comment `/code-review [24m] [$1.00] <instructions>` on a PR to review it
   now, with an optional per-run budget and focus. Comment before CI finishes and it waits for CI and
   routes on the real result (success → full review, failure → mechanic), same as the CI trigger. See the
   [ChatOps section](examples/workflows/README.md#comment--chatops-trigger-on-demand-reviews) for the
   security model.

Every model knob is committed step `env` on the workflow's triage and review steps — models,
efforts, the subagent model, and the tier aliases, right where each is consumed — edited and
PR-reviewed like the rest of the file (implementation detail the spec deliberately leaves to this
repo — see [SPEC Appendix A](SPEC.md#appendix-a--reference-realization-github-actions-non-normative)).
The backend endpoint is a per-repo **Actions variable** (`API_BASE_URL`, required, no default). The jail
reaches only the host it names and those you list in the `EXTRA_ENDPOINTS` variable, separated by
spaces. A model host outside the `anthropic.com` and `deepseek.com` subdomains must also be declared,
in the `KNOWN_MODEL_HOSTS` variable or in `EXTRA_ENDPOINTS`, or the setup fails closed. The on-comment
example forwards both variables.

## Artifacts

The review job uploads two artifacts, each visible from the workflow run the sticky's disclosure
links to:

- **`code-review-findings`** — the findings JSON + result envelope the comment job renders. The
  sticky comment embeds this same JSON directly, base64-encoded, in an
  `<!-- code-review:findings-json;base64 <base64> -->` HTML comment. The comment usually renders that
  same review as prose, which is the cheaper read; decode the marker where the prose is not the
  review, where the prose carries only part of it, or where the prose omits a field you need. The directive that rides ahead of the
  marker states that rule.
  Embedding in the comment (rather than only linking the artifact) keeps the pointer from expiring
  with artifact retention; when the encoded findings are too large to embed, the sticky falls back to
  a `<!-- code-review:findings-json <url> -->` link marker instead. The shared serializer is
  [`src/surface.ts`](src/surface.ts).

  The embedded document is the agent's **complete** findings document — the same `schema_version`
  0.11.0 contract the review agent is held to and
  [`schema/findings.schema.json`](schema/findings.schema.json) validates, and the same object the
  comment is rendered from. The agent's fields are embedded verbatim; the pipeline stamps one field the
  agent never writes — `convergence` (below) — so the whole review, findings and convergence signal
  alike, travels as one JSON document with no side marker to drift from.

  ```json
  {
    "schema_version": "0.11.0",
    "verdict": "comment",
    "summary": "...",
    "findings": [],
    "convergence": {
      "score": 0.42,
      "threshold": 1,
      "converged": true,
      "rounds": [
        { "round": 1, "score": 2.4 },
        { "round": 2, "score": 1.1 },
        { "round": 3, "score": 0.42 }
      ]
    }
  }
  ```

  The **`convergence`** field is the deterministic stop signal AND the per-round trajectory for an
  iterating author-agent, carried in the JSON document itself so a decoder reads one object.
  `convergence.score` sums each finding and systemic problem's
  `floor(severity) + max(0, ceiling − floor) × confidence × likelihood` (ceilings critical 4 · major 2
  · minor 1 · nit 0; floors critical `threshold + 0.01` · major 0.5 · minor 0.1 · nit 0), rounded to 2
  decimals. A **systemic problem is scored with `likelihood` = 1** — a structural observation has no
  single triggering input, so it is never discounted by likelihood. `threshold` defaults to 1, and
  `converged` = score ≤ threshold as a literal boolean — `converged: true` means the last completed
  round is at or below the tolerance, so another iteration is not warranted. `score` and `threshold`
  are both carried so the number is interpretable on its own. `convergence.rounds` is the trajectory,
  oldest first: each entry's `score` is a historical snapshot carried **verbatim**, so changing
  `convergence_threshold` mid-PR never rewrites a past round's number. The commenter computes
  `convergence` from the review's own severities (the agent never writes it) and stamps it, overwriting
  any value the agent echoed; it appears once at least one full-review round has completed and is carried
  forward afterward — a mechanic (CI-fix) pass or an envelope-loss notice carries the last completed
  round's convergence unchanged rather than re-deriving it, and a notice never fabricates a signal for a
  run that produced no review. The convergence survives the "review in progress" banner, which replaces
  only the sticky's prose and carries the blob forward verbatim.

  Cross-round recurrence (the sticky's "Scope metastasis" warning) is derived from the per-round
  mechanism frequencies carried in `convergence.rounds` (each entry's `codes` map), from which the
  re-review seed re-derives the advisory `scope_metastasis` entry it hands the next-round agent. Each
  inline review comment embeds only its own finding (a `schema_version` + one-finding fragment), and the
  review-object body links the sticky and the workflow run — so the **sticky is the sole documented decode surface** for
  the whole-document marker; a decoding agent reads it there. The review body is written only after the
  sticky exists (a failed sticky write aborts the run first), so it never carries the blob itself.
- **`code-review-transcript`** — the full Claude Code session transcripts for the triage and review
  phases. This is advisory/auditability only: it is never read by the comment job and never affects
  what gets posted.

## What's here

- **[SPEC.md](SPEC.md)** — the normative, provider-agnostic specification.
- **[schema/](schema/)** — the findings/triage/prices JSON Schemas + the version policy.
- **[src/](src/)** — the commenter CLI (published as `@jphutchins/code-review`).
- **[docs/adapters.md](docs/adapters.md)** — the adapter contract + the Claude Code reference adapter.
- **[docs/design.md](docs/design.md)** — rationale and history.
- **[examples/workflows/review.yaml](examples/workflows/review.yaml)** — the copy-paste reference workflow.

## License

[MIT](LICENSE)

## Trademarks

"Claude" and "Claude Code" are trademarks of Anthropic, PBC. "OpenCode", "DeepSeek", and "GitHub" are
trademarks of their respective owners. This project is independent and is **not affiliated with,
sponsored by, or endorsed by** any of them; their names are used nominatively only, to refer to the
tools an adapter targets.

> [!NOTE]
> **LLM Disclosure** — this repo's design, spec, schemas, and implementation were authored by
> Anthropic Claude models (claude-opus-4-8 for the initial design and schema; claude-fable-5 with
> Opus/Sonnet subagents for the spec tightening and implementation) on behalf of
> [@JPHutchins](https://github.com/JPHutchins), who prototyped and proved the approach in
> [camas](https://github.com/JPHutchins/camas) and directs and reviews the work.
