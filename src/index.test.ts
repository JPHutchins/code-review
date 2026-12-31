import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { doneCheck, jsonLines, legacyEmbeddedMarker, openCheck, runCli } from "./test-util.js";
import { writeFileSync, mkdirSync, mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { snapshotIfValid, printableSchema } from "./index.js";
import { lastValidPath, priorContextPath, priorSuppressedPath, SEED_SENTINEL } from "./budget.js";
import { UNREADABLE_UNFINISHED_ENTRY } from "./unfinished.js";
import {
  DEFAULT_SCHEMA_VERSION,
  ResultEnvelopeCodec,
  synthesizedFindingId,
  anchoredSchemaVersionPattern,
} from "./schema.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");

const nativeFixturePath = resolve(repoRoot, "test", "fixtures", "native-claude-code-envelope.json");
const sampleFindingsPath = resolve(repoRoot, "test", "fixtures", "sample-findings.json");
const sampleEnvelopePath = resolve(repoRoot, "test", "fixtures", "sample-envelope.json");
const sampleTriagePath = resolve(repoRoot, "test", "fixtures", "sample-triage.json");
const samplePricesPath = resolve(repoRoot, "schema", "prices.example.json");
const triageSchemaPath = resolve(repoRoot, "schema", "triage.schema.json");

const ladderFixturePath = (name: string): string =>
  resolve(repoRoot, "test", "fixtures", "extract-ladder", name);

const transcriptFixture = (...segments: string[]): string =>
  resolve(repoRoot, "test", "fixtures", "transcript", ...segments);

const previewPricesPath = resolve(repoRoot, "test", "fixtures", "preview.prices.json");

let tmpDir: string;

beforeEach(() => {
  tmpDir = join(tmpdir(), `index-cli-test-${Math.random().toString(36).slice(2)}`);
  mkdirSync(tmpDir, { recursive: true });
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("cli — check-cost", () => {
  it("sums a real transcript per model and reports real cost against a provided price map", async () => {
    const { stdout, stderr, exitCode } = await runCli([
      "check-cost",
      transcriptFixture("deepseek-main.jsonl"),
      "--prices",
      previewPricesPath,
    ]);
    expect(exitCode).toBeNull();
    const out = JSON.parse(stdout) as {
      totalInputTokens: number;
      totalCostUSD: number;
      turns: number;
      transcripts: string[];
      pricesProvided: boolean;
      lines: { model: string }[];
    };
    expect(out.totalInputTokens).toBe(21615);
    expect(out.turns).toBe(2);
    expect(out.lines[0]!.model).toBe("deepseek-v4-pro");
    expect(out.totalCostUSD).toBeGreaterThan(0);
    expect(out.pricesProvided).toBe(true);
    expect(out.transcripts).toHaveLength(1);
    // The fixture map predates the CLI's release — a PROVIDED stale map warns (issue #220).
    expect(stderr).toContain("::warning::code-review cost");
  });

  it("reports zero spend and warns (never crashes) when the transcript is unreadable", async () => {
    const { stdout, stderr, exitCode } = await runCli([
      "check-cost",
      join(tmpDir, "does-not-exist.jsonl"),
      "--prices",
      previewPricesPath,
    ]);
    expect(exitCode).toBeNull();
    expect(stderr).toContain("unreadable");
    const out = JSON.parse(stdout) as {
      totalInputTokens: number;
      turns: number;
      transcripts: string[];
    };
    expect(out.totalInputTokens).toBe(0);
    expect(out.turns).toBe(0);
    expect(out.transcripts).toHaveLength(0);
  });

  it("keeps token totals real but flags prices absent (N/A) when --prices is omitted", async () => {
    const { stdout, stderr, exitCode } = await runCli([
      "check-cost",
      transcriptFixture("deepseek-main.jsonl"),
    ]);
    expect(exitCode).toBeNull();
    expect(stderr).toContain("cost will be reported as N/A");
    // The bundled example map never trips the staleness warn — a consumer who configured no
    // pricing must not be told to fix a map they never supplied (issue #220 review r1).
    expect(stderr).not.toContain("::warning::code-review cost");
    const out = JSON.parse(stdout) as {
      totalInputTokens: number;
      totalCostUSD: number;
      pricesProvided: boolean;
    };
    expect(out.totalInputTokens).toBe(21615);
    expect(out.totalCostUSD).toBe(0);
    expect(out.pricesProvided).toBe(false);
  });
});

describe("cli — budget-hook", () => {
  it("emits a no-op {} and exits cleanly when no hook payload arrives on stdin (safe degrade)", async () => {
    const { stdout, exitCode } = await runCli([
      "budget-hook",
      "--draft",
      join(tmpDir, "findings.json"),
      "--budget-usd",
      "1",
      "--prices",
      previewPricesPath,
    ]);
    expect(exitCode).toBeNull();
    expect(JSON.parse(stdout)).toEqual({});
  });
});

describe("cli — $DRAFT last-valid snapshot (issue #61)", () => {
  const validFindings = (summary: string): string =>
    JSON.stringify({ schema_version: "0.4.0", summary, verdict: "comment", findings: [] });

  it("snapshotIfValid copies a validating draft to its .last-valid.json sidecar (postfix before the real extension)", () => {
    const draft = join(tmpDir, "findings-draft.json");
    writeFileSync(draft, validFindings("live and valid"));
    snapshotIfValid(draft);
    const snap = lastValidPath(draft);
    expect(snap).toBe(join(tmpDir, "findings-draft.last-valid.json"));
    expect((JSON.parse(readFileSync(snap, "utf-8")) as { summary: string }).summary).toBe(
      "live and valid",
    );
  });

  it("snapshotIfValid leaves the prior snapshot in place when the draft no longer validates (a wall-kill truncated it)", () => {
    const draft = join(tmpDir, "findings-draft.json");
    const snap = lastValidPath(draft);
    writeFileSync(snap, validFindings("last good"));
    writeFileSync(draft, "{ truncated mid-write");
    snapshotIfValid(draft);
    expect((JSON.parse(readFileSync(snap, "utf-8")) as { summary: string }).summary).toBe(
      "last good",
    );
  });

  it("snapshotIfValid writes no snapshot for an invalid draft when none exists yet", () => {
    const draft = join(tmpDir, "findings-draft.json");
    writeFileSync(draft, "not json");
    snapshotIfValid(draft);
    expect(existsSync(lastValidPath(draft))).toBe(false);
  });

  it("snapshotIfValid NEVER checkpoints the untouched pre-seed sentinel into last-valid (issue #127 recovery-path 1)", () => {
    const draft = join(tmpDir, "findings-draft.json");
    writeFileSync(draft, SEED_SENTINEL);
    snapshotIfValid(draft);
    expect(existsSync(lastValidPath(draft))).toBe(false);
  });

  it("adapt recovers findings from --agent-file-fallback when --agent-file was truncated by a wall-kill", async () => {
    const draft = join(tmpDir, "findings-draft.json");
    const snap = lastValidPath(draft);
    writeFileSync(draft, "{ truncated");
    writeFileSync(snap, validFindings("recovered from the last valid snapshot"));
    const { stdout, exitCode } = await runCli([
      "adapt",
      nativeFixturePath,
      "--adapter",
      "claude-code",
      "--agent-file",
      draft,
      "--agent-file-fallback",
      snap,
    ]);
    expect(exitCode).toBeNull();
    expect((JSON.parse(stdout) as { findings: { summary: string } }).findings.summary).toBe(
      "recovered from the last valid snapshot",
    );
  });

  it("adapt prefers a valid --agent-file over the fallback snapshot", async () => {
    const draft = join(tmpDir, "findings-draft.json");
    const snap = lastValidPath(draft);
    writeFileSync(draft, validFindings("the live draft"));
    writeFileSync(snap, validFindings("the older snapshot"));
    const { stdout, exitCode } = await runCli([
      "adapt",
      nativeFixturePath,
      "--adapter",
      "claude-code",
      "--agent-file",
      draft,
      "--agent-file-fallback",
      snap,
    ]);
    expect(exitCode).toBeNull();
    expect((JSON.parse(stdout) as { findings: { summary: string } }).findings.summary).toBe(
      "the live draft",
    );
  });

  it("adapt emits a 'did not complete' notice when --agent-file still holds the pre-seed sentinel — a dead agent's seed never posts as a review (issue #127)", async () => {
    const draft = join(tmpDir, "findings-draft.json");
    // The pre-seed SENTINEL — not a valid findings doc, so no recovery path can validate it.
    writeFileSync(draft, SEED_SENTINEL);
    // A native envelope with nothing recoverable (a wall-kill left no answer).
    const native = join(tmpDir, "native-no-review.json");
    writeFileSync(
      native,
      JSON.stringify({
        modelUsage: {},
        num_turns: 0,
        duration_ms: 0,
        structured_output: null,
        result: "the agent died before producing anything",
      }),
    );
    const { stdout } = await runCli([
      "adapt",
      native,
      "--adapter",
      "claude-code",
      "--agent-file",
      draft,
    ]);
    const env = JSON.parse(stdout) as {
      incomplete?: boolean;
      findings: { verdict: string; summary: string; findings: unknown[] };
    };
    expect(env.incomplete).toBe(true);
    expect(env.findings.verdict).toBe("error");
    expect(env.findings.findings).toEqual([]);
    expect(env.findings.summary).toContain("did not write a review");
    expect(env.findings.summary).toContain("sentinel");
  });

  it("adapt recovers --agent-file once the agent replaced the sentinel with its own review", async () => {
    const draft = join(tmpDir, "findings-draft.json");
    writeFileSync(draft, validFindings("the agent's real review"));
    const { stdout } = await runCli([
      "adapt",
      nativeFixturePath,
      "--adapter",
      "claude-code",
      "--agent-file",
      draft,
    ]);
    expect((JSON.parse(stdout) as { findings: { summary: string } }).findings.summary).toBe(
      "the agent's real review",
    );
  });

  it("adapt does NOT discard a REAL review in the native envelope just because the draft is the untouched sentinel (issue #127 recovery-path 2)", async () => {
    const draft = join(tmpDir, "findings-draft.json");
    writeFileSync(draft, SEED_SENTINEL);
    // nativeFixture's structured_output holds the agent's own completed review — the sentinel can
    // never be there, so it is recovered instead of a false "did not complete".
    const { stdout } = await runCli([
      "adapt",
      nativeFixturePath,
      "--adapter",
      "claude-code",
      "--agent-file",
      draft,
    ]);
    const env = JSON.parse(stdout) as { incomplete?: boolean; findings: { summary: string } };
    expect(env.incomplete).toBeUndefined();
    expect(env.findings.summary).toContain("Adds a retry wrapper around the upload client");
  });
});

describe("cli — print-settings", () => {
  it("emits composed Stop + PreToolUse + PostToolBatch settings, the tool hooks sharing one command", async () => {
    const { stdout, exitCode } = await runCli([
      "print-settings",
      "--draft",
      "/work/findings.json",
      "--budget-usd",
      "2",
      "--wall",
      "20m",
      "--prices",
      previewPricesPath,
    ]);
    expect(exitCode).toBeNull();
    const parsed = JSON.parse(stdout) as {
      hooks: {
        Stop: { hooks: { command: string }[] }[];
        PreToolUse: { hooks: { command: string }[] }[];
        PostToolBatch: { hooks: { command: string }[] }[];
      };
    };
    expect(parsed.hooks.Stop[0]!.hooks[0]!.command).toContain(
      "stop-gate --draft '/work/findings.json'",
    );
    const pre = parsed.hooks.PreToolUse[0]!.hooks[0]!.command;
    const post = parsed.hooks.PostToolBatch[0]!.hooks[0]!.command;
    expect(pre).toContain("budget-hook --draft '/work/findings.json'");
    expect(pre).toContain("--wall '20m'");
    expect(pre).toBe(post);
  });

  it.each([
    ["adds the SubagentStart hook for a context", "All CI jobs have passed: 3/3.", 1],
    ["adds none for the empty context the CI-fix route passes", "", 0],
  ])("--subagent-context %s", async (_case, context, hooks) => {
    const { stdout, exitCode } = await runCli([
      "print-settings",
      "--draft",
      "/work/findings.json",
      "--subagent-context",
      context,
    ]);
    expect(exitCode).toBeNull();
    const parsed = JSON.parse(stdout) as {
      hooks: { SubagentStart?: { hooks: { command: string }[] }[] };
    };
    expect(parsed.hooks.SubagentStart ?? []).toHaveLength(hooks);
    if (hooks > 0) expect(parsed.hooks.SubagentStart![0]!.hooks[0]!.command).toContain(context);
  });

  it("rejects an invalid --kind at generation time (fail fast, not a settings file that breaks later)", async () => {
    const { stderr, exitCode } = await runCli([
      "print-settings",
      "--draft",
      "/work/findings.json",
      "--kind",
      "bogus",
    ]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("findings|triage|prices");
  });
});

describe("cli — deadline", () => {
  it("prints now + --wall as Unix epoch seconds (the anchor every hook shares, issue #45)", async () => {
    const before = Math.floor(Date.now() / 1000);
    const { stdout, exitCode } = await runCli(["deadline", "--wall", "24m"]);
    const after = Math.floor(Date.now() / 1000);
    expect(exitCode).toBeNull();
    const deadline = Number.parseInt(stdout.trim(), 10);
    expect(Number.isInteger(deadline)).toBe(true);
    // 24m = 1440s of headroom, bracketed by the clock reads around the call.
    expect(deadline).toBeGreaterThanOrEqual(before + 1440);
    expect(deadline).toBeLessThanOrEqual(after + 1440);
  });

  it("fails fast on an unparseable --wall (never emits a garbage anchor)", async () => {
    const { stderr, exitCode } = await runCli(["deadline", "--wall", "soon"]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("--wall must be a duration");
  });
});

describe("cli — stop-gate", () => {
  it("prints Stop-hook settings that wire the gate to this draft", async () => {
    const { stdout, exitCode } = await runCli([
      "stop-gate",
      "--draft",
      "/tmp/findings-draft.json",
      "--print-settings",
    ]);
    expect(exitCode).toBeNull();
    const parsed = JSON.parse(stdout) as {
      hooks: { Stop: { hooks: { type: string; command: string }[] }[] };
    };
    const command = parsed.hooks.Stop[0]?.hooks[0]?.command;
    expect(command).toContain("stop-gate");
    expect(command).toContain("--draft '/tmp/findings-draft.json'");
  });

  it("--print-settings also propagates --schema and --counter, not just kind/schema-version/max-nudges", async () => {
    const { stdout, exitCode } = await runCli([
      "stop-gate",
      "--draft",
      "/tmp/findings-draft.json",
      "--schema",
      "/tmp/custom.schema.json",
      "--counter",
      "/tmp/findings-draft.json.nudges",
      "--print-settings",
    ]);
    expect(exitCode).toBeNull();
    const parsed = JSON.parse(stdout) as {
      hooks: { Stop: { hooks: { type: string; command: string }[] }[] };
    };
    const command = parsed.hooks.Stop[0]?.hooks[0]?.command;
    expect(command).toContain("--schema '/tmp/custom.schema.json'");
    expect(command).toContain("--counter '/tmp/findings-draft.json.nudges'");
  });

  it("names the given --kind (not a hardcoded 'findings') in the block reason", async () => {
    const draftPath = join(tmpDir, "triage-draft.json"); // never written — present:false
    const { stdout, exitCode } = await runCli([
      "stop-gate",
      "--draft",
      draftPath,
      "--kind",
      "triage",
    ]);
    expect(exitCode).toBeNull();
    const parsed = JSON.parse(stdout) as { decision: string; reason: string };
    expect(parsed.decision).toBe("block");
    expect(parsed.reason).toContain("triage document");
    expect(parsed.reason).toContain("print-schema triage");
    expect(parsed.reason).toContain(`validate ${draftPath} --kind triage`);
  });

  it("ALLOWS (no block) and logs when the nudge counter can't be persisted — never an unbounded block loop (CRITICAL)", async () => {
    const draftPath = join(tmpDir, "missing-draft.json"); // never written — would otherwise block
    const counterAsDir = join(tmpDir, "counter-is-a-directory"); // write to a dir → EISDIR
    mkdirSync(counterAsDir);
    const { stdout, stderr, exitCode } = await runCli([
      "stop-gate",
      "--draft",
      draftPath,
      "--counter",
      counterAsDir,
    ]);
    expect(exitCode).toBeNull();
    // No block JSON — a block we can't bound would loop forever, so we allow the stop instead.
    expect(stdout).toBe("");
    expect(stderr).toContain("cannot persist nudge counter");
    expect(stderr).toContain("unbounded block loop");
  });

  it("rejects --max-nudges 0 — a disabled gate must be explicit, not a silent 0 (major)", async () => {
    const draftPath = join(tmpDir, "d.json");
    const { stderr, exitCode } = await runCli([
      "stop-gate",
      "--draft",
      draftPath,
      "--max-nudges",
      "0",
    ]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain(">= 1");
  });

  it("rejects a loosely-parseable --max-nudges like '5abc' (strict integer parse) (major)", async () => {
    const draftPath = join(tmpDir, "d.json");
    const { stderr, exitCode } = await runCli([
      "stop-gate",
      "--draft",
      draftPath,
      "--max-nudges",
      "5abc",
    ]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("non-negative integer");
  });

  it("allows and exits cleanly on a TTY with no piped stdin (drainStdin must not block forever)", async () => {
    const draftPath = join(tmpDir, "valid-draft.json");
    writeFileSync(
      draftPath,
      JSON.stringify({ schema_version: "0.4.0", summary: "s", verdict: "approve", findings: [] }),
    );
    const originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    try {
      const { stdout, exitCode } = await runCli(["stop-gate", "--draft", draftPath]);
      expect(exitCode).toBeNull();
      expect(stdout).toBe("");
    } finally {
      Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
    }
  });
});

describe("cli — adapt", () => {
  it("maps a native Claude Code envelope onto the abstract envelope and round-trips it", async () => {
    const { stdout, exitCode } = await runCli([
      "adapt",
      nativeFixturePath,
      "--adapter",
      "claude-code",
    ]);
    expect(exitCode).toBeNull();
    const parsed = JSON.parse(stdout) as unknown;
    const decoded = ResultEnvelopeCodec.decode(parsed);
    expect(decoded._tag).toBe("Right");
  });

  it("exits 1 with a clear message for an unsupported adapter", async () => {
    const { stderr, exitCode } = await runCli([
      "adapt",
      nativeFixturePath,
      "--adapter",
      "opencode",
    ]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("opencode");
  });

  it("exits 0 with empty findings + real telemetry when structured_output is invalid (issue #18 — telemetry survives a ladder miss)", async () => {
    const badPath = join(tmpDir, "bad-native.json");
    writeFileSync(
      badPath,
      JSON.stringify({
        modelUsage: {},
        num_turns: 1,
        duration_ms: 1,
        structured_output: { not: "findings shaped" },
      }),
    );
    const { stdout, exitCode } = await runCli(["adapt", badPath, "--adapter", "claude-code"]);
    expect(exitCode).toBeNull();
    const parsed = JSON.parse(stdout) as { findings: { findings: unknown[] }; turns: number };
    expect(parsed.findings.findings).toEqual([]);
    expect(parsed.turns).toBe(1);
  });

  it("--agent-file wins over a disagreeing fenced block in the native envelope's result", async () => {
    const { stdout, exitCode } = await runCli([
      "adapt",
      ladderFixturePath("f11-agent-file-wins.json"),
      "--adapter",
      "claude-code",
      "--agent-file",
      ladderFixturePath("f11-agent-file.json"),
    ]);
    expect(exitCode).toBeNull();
    const parsed = JSON.parse(stdout) as { findings: { summary: string } };
    expect(parsed.findings.summary).toBe("Authoritative: from the agent-written file.");
  });

  it("degrades (exit 0 + warning) on an EMPTY envelope.json instead of crashing — the timeout-kill repro (issue #39)", async () => {
    const emptyPath = join(tmpDir, "envelope.json");
    writeFileSync(emptyPath, "");
    const { stdout, stderr, exitCode } = await runCli([
      "adapt",
      emptyPath,
      "--adapter",
      "claude-code",
    ]);
    // Pre-#39 this exited 1 ("Cannot read envelope.json: Unexpected end of JSON input").
    expect(exitCode).toBeNull();
    expect(stderr).toContain("no native telemetry");
    const parsed = JSON.parse(stdout) as {
      findings: { findings: unknown[]; summary: string };
      turns: number;
      models: unknown[];
    };
    expect(parsed.turns).toBe(0);
    expect(parsed.models).toEqual([]);
    expect(parsed.findings.findings).toEqual([]);
    expect(parsed.findings.summary).toContain("did not complete");
  });

  it("recovers real telemetry from --transcript when envelope.json is EMPTY (issue #36 — cost is real, not $0.00)", async () => {
    const emptyPath = join(tmpDir, "envelope.json");
    writeFileSync(emptyPath, "");
    const { stdout, exitCode } = await runCli([
      "adapt",
      emptyPath,
      "--adapter",
      "claude-code",
      "--transcript",
      transcriptFixture("deepseek-main.jsonl"),
    ]);
    expect(exitCode).toBeNull();
    const parsed = JSON.parse(stdout) as {
      turns: number;
      models: { model: string; input_tokens: number }[];
    };
    // The wall-killed run left no envelope, but the transcript still holds the real spend.
    expect(parsed.turns).toBe(2);
    expect(parsed.models).toEqual([
      {
        model: "deepseek-v4-pro",
        input_tokens: 21615,
        output_tokens: 107,
        cache_read_tokens: 21504,
        cache_write_tokens: 0,
      },
    ]);
  });

  it("recovers findings from --agent-file even when envelope.json is TRUNCATED mid-flush (issue #39)", async () => {
    const truncPath = join(tmpDir, "envelope.json");
    // What a SIGTERM'd `claude -p >envelope.json` leaves behind: valid-JSON prefix, no close.
    writeFileSync(truncPath, '{"modelUsage":{"deepseek-v4-pro":{"inputTokens":100,');
    const { stdout, stderr, exitCode } = await runCli([
      "adapt",
      truncPath,
      "--adapter",
      "claude-code",
      "--agent-file",
      ladderFixturePath("f11-agent-file.json"),
    ]);
    expect(exitCode).toBeNull();
    expect(stderr).toContain("not valid JSON");
    const parsed = JSON.parse(stdout) as { findings: { summary: string }; turns: number };
    // The checkpointed $DRAFT survives the cutoff — the review is saved, not lost.
    expect(parsed.findings.summary).toBe("Authoritative: from the agent-written file.");
    expect(parsed.turns).toBe(0);
  });

  it("names the real read error (not a false 'empty') when the native path is an unreadable directory (issue #39)", async () => {
    const { stdout, stderr, exitCode } = await runCli([
      "adapt",
      tmpDir,
      "--adapter",
      "claude-code",
    ]);
    expect(exitCode).toBeNull();
    expect(stderr).toContain("could not be read");
    expect(stderr).toContain("no native telemetry");
    const parsed = JSON.parse(stdout) as { turns: number; findings: { summary: string } };
    expect(parsed.turns).toBe(0);
    expect(parsed.findings.summary).toContain("did not complete");
  });

  it("takes wall + turns from the transcript tree, not the native envelope's under-reported figures (issue #59)", async () => {
    // The real PR #58 review (run 29055476844): fanned out 12 subagents over ~702s, but its native
    // envelope reports 42042ms / 5 turns — the main agent's active time only. The transcript tree is
    // committed as a fixture; adapt must derive the true wall + turns from it.
    const nativeUnderReported = resolve(
      repoRoot,
      "test",
      "fixtures",
      "native-fanout-underreported-envelope.json",
    );
    const mainTranscript = transcriptFixture("fanout-underreported", "main.jsonl");

    const withTranscript = await runCli([
      "adapt",
      nativeUnderReported,
      "--adapter",
      "claude-code",
      "--route",
      "full review",
      "--effort",
      "xhigh",
      "--transcript",
      mainTranscript,
    ]);
    expect(withTranscript.exitCode).toBeNull();
    const env = JSON.parse(withTranscript.stdout) as {
      duration_ms: number;
      turns: number;
      models: { model: string; output_tokens: number }[];
    };
    // ~702s and 118 turns from the tree — decisively not the native's 42s / 5 turns.
    expect(env.duration_ms).toBeGreaterThan(600_000);
    expect(env.turns).toBeGreaterThan(100);
    // Per-model usage stays native-authoritative: the pro output is the native's 188,952 — NOT the
    // transcript's under-counted 32,945 — so cost isn't silently deflated by sourcing usage from the
    // transcript (issue #59 split: transcript for wall+turns, native for usage).
    expect(env.models.map((m) => m.model).sort()).toEqual(["deepseek-v4-flash", "deepseek-v4-pro"]);
    expect(env.models.find((m) => m.model === "deepseek-v4-pro")?.output_tokens).toBe(188952);

    // Without a transcript, the native's under-reported figures are all there is — proving the
    // transcript is what corrects them.
    const noTranscript = await runCli(["adapt", nativeUnderReported, "--adapter", "claude-code"]);
    const envNoTr = JSON.parse(noTranscript.stdout) as { duration_ms: number; turns: number };
    expect(envNoTr.duration_ms).toBe(42042);
    expect(envNoTr.turns).toBe(5);
  });
});

describe("cli — extract", () => {
  it("findings: fenced JSON block (fixture 3) recovers ok, exit 0", async () => {
    const { stdout, exitCode } = await runCli([
      "extract",
      ladderFixturePath("f03-fenced-json.json"),
      "--adapter",
      "claude-code",
      "--kind",
      "findings",
    ]);
    expect(exitCode).toBeNull();
    const parsed = JSON.parse(stdout) as { summary: string; schema_version: string };
    expect(parsed.summary).toBe("Adds input validation to the upload handler.");
    expect(parsed.schema_version).toBe("0.4.0");
  });

  it("findings: two differing valid fenced blocks (fixture 6) are ambiguous, exit non-zero", async () => {
    const { stderr, exitCode } = await runCli([
      "extract",
      ladderFixturePath("f06-fenced-ambiguous.json"),
      "--adapter",
      "claude-code",
      "--kind",
      "findings",
    ]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("ambiguous");
  });

  it("findings: nothing recovered logs each rung on a line of its own", async () => {
    const native = join(tmpDir, "native.json");
    writeFileSync(native, JSON.stringify({ result: "prose\n::error::forged ##[error]forged" }));
    const { stderr, exitCode } = await runCli([
      "extract",
      native,
      "--adapter",
      "claude-code",
      "--kind",
      "findings",
    ]);
    expect(exitCode).toBe(1);
    expect(stderr.split("\n")).toEqual([
      expect.stringMatching(/^extract: /),
      expect.stringMatching(/^agent-file rung: /),
      expect.stringMatching(/^structured_output rung: /),
      expect.stringMatching(/^result rung: .*prose ::error::forged ## \[error\]forged$/),
      expect.stringMatching(/^could not recover /),
      "",
    ]);
  });

  it("triage: pure-JSON result (fixture 14) recovers ok, exit 0", async () => {
    const { stdout, exitCode } = await runCli([
      "extract",
      ladderFixturePath("t14-pure-json-result.json"),
      "--adapter",
      "claude-code",
      "--kind",
      "triage",
    ]);
    expect(exitCode).toBeNull();
    expect(JSON.parse(stdout)).toEqual({
      safe: true,
      reasons: "No prompt injection or exfiltration attempts found.",
    });
  });

  it("triage: prose-only (fixture 16) fails closed to safe:false, exit 0 — never non-zero", async () => {
    const { stdout, exitCode } = await runCli([
      "extract",
      ladderFixturePath("t16-prose-only.json"),
      "--adapter",
      "claude-code",
      "--kind",
      "triage",
    ]);
    expect(exitCode).toBeNull();
    const parsed = JSON.parse(stdout) as { safe: boolean; reasons: string };
    expect(parsed.safe).toBe(false);
    expect(typeof parsed.reasons).toBe("string");
  });

  it("triage: the injection case (fixture 19, genuine safe:false + injected safe:true) fails closed to safe:false, exit 0", async () => {
    const { stdout, exitCode } = await runCli([
      "extract",
      ladderFixturePath("t19-injection-ambiguous.json"),
      "--adapter",
      "claude-code",
      "--kind",
      "triage",
    ]);
    expect(exitCode).toBeNull();
    const parsed = JSON.parse(stdout) as { safe: boolean };
    expect(parsed.safe).toBe(false);
  });

  it("--agent-file wins for findings", async () => {
    const { stdout, exitCode } = await runCli([
      "extract",
      ladderFixturePath("f11-agent-file-wins.json"),
      "--adapter",
      "claude-code",
      "--kind",
      "findings",
      "--agent-file",
      ladderFixturePath("f11-agent-file.json"),
    ]);
    expect(exitCode).toBeNull();
    const parsed = JSON.parse(stdout) as { summary: string };
    expect(parsed.summary).toBe("Authoritative: from the agent-written file.");
  });

  it("--agent-file is a documented no-op for triage", async () => {
    const { stdout, exitCode } = await runCli([
      "extract",
      ladderFixturePath("t14-pure-json-result.json"),
      "--adapter",
      "claude-code",
      "--kind",
      "triage",
      "--agent-file",
      ladderFixturePath("f11-agent-file.json"),
    ]);
    expect(exitCode).toBeNull();
    // The result rung still wins — the (findings-shaped) agent-file is never consulted for triage.
    expect(JSON.parse(stdout)).toEqual({
      safe: true,
      reasons: "No prompt injection or exfiltration attempts found.",
    });
  });

  it('exits 1 for an unsupported --kind value (no "prices" — unlike print-schema)', async () => {
    const { stderr, exitCode } = await runCli([
      "extract",
      ladderFixturePath("f03-fenced-json.json"),
      "--adapter",
      "claude-code",
      "--kind",
      "prices",
    ]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("findings, triage");
  });

  it("rejects the removed --schema spelling — the extract kind flag is now --kind", async () => {
    await expect(
      runCli([
        "extract",
        ladderFixturePath("f03-fenced-json.json"),
        "--adapter",
        "claude-code",
        "--schema",
        "findings",
      ]),
    ).rejects.toThrow("Missing required argument: --kind");
  });

  it("exits 1 for an unsupported --adapter value", async () => {
    const { stderr, exitCode } = await runCli([
      "extract",
      ladderFixturePath("f03-fenced-json.json"),
      "--adapter",
      "opencode",
      "--kind",
      "findings",
    ]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("opencode");
  });

  it("findings: prose-only (fixture 8) exits non-zero — no fail-closed synthesis for findings", async () => {
    const { stderr, exitCode } = await runCli([
      "extract",
      ladderFixturePath("f08-prose-only.json"),
      "--adapter",
      "claude-code",
      "--kind",
      "findings",
    ]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("findings schema");
  });
});

describe("cli — validate-patches", () => {
  const mkFindingsDoc = (finding: Record<string, unknown>): string =>
    JSON.stringify({
      schema_version: "0.10.0",
      summary: "s",
      verdict: "comment",
      findings: [
        {
          path: "foo.ts",
          start_line: 1,
          end_line: 1,
          severity: "minor",
          id: "t",
          title: "t",
          description: "d",
          reasoning: "r",
          confidence: 0.5,
          likelihood: 1,
          ...finding,
        },
      ],
    });

  it("aligns the finding's range to a valid patch and KEEPS the patch (never writes a suggestion)", async () => {
    writeFileSync(join(tmpDir, "foo.ts"), "line1\nold line\nline3\n");
    const findingsPath = join(tmpDir, "findings.json");
    const patch = ["@@ -2 +2 @@", "-old line", "+new line"].join("\n");
    writeFileSync(findingsPath, mkFindingsDoc({ start_line: 1, end_line: 1, patch }));

    const { stdout, stderr, exitCode } = await runCli([
      "validate-patches",
      findingsPath,
      "--repo-root",
      tmpDir,
    ]);
    expect(exitCode).toBeNull();
    expect(stderr).toBe("");
    const parsed = JSON.parse(stdout) as {
      findings: { start_line: number; end_line: number; patch?: string; suggestion?: unknown }[];
    };
    expect(parsed.findings).toHaveLength(1);
    // Range aligned to the patch's removed line; the patch is kept for the renderer to project.
    expect(parsed.findings[0]?.start_line).toBe(2);
    expect(parsed.findings[0]?.end_line).toBe(2);
    expect(parsed.findings[0]?.patch).toBe(patch);
    expect(parsed.findings[0]?.suggestion).toBeUndefined();
  });

  it("keeps a finding's path on the log line that names it, so the path cannot start a workflow command", async () => {
    const findingsPath = join(tmpDir, "findings.json");
    writeFileSync(
      findingsPath,
      mkFindingsDoc({ path: "a.ts\n::stop-commands::token ##[error]forged", patch: "x" }),
    );
    const { stderr } = await runCli(["validate-patches", findingsPath, "--repo-root", tmpDir]);
    expect(stderr).toMatch(
      /^validate-patches: a\.ts ::stop-commands::token ## \[error\]forged: .*\n$/,
    );
  });

  it("keeps a pure-insertion patch that applies cleanly, leaving the finding's range untouched (issue #30)", async () => {
    writeFileSync(join(tmpDir, "foo.ts"), "line1\nline2\nline3\n");
    const findingsPath = join(tmpDir, "findings.json");
    const patch = ["@@ -1,2 +1,3 @@", " line1", "+inserted", " line2"].join("\n");
    writeFileSync(findingsPath, mkFindingsDoc({ start_line: 1, end_line: 1, patch }));

    const { stdout, stderr, exitCode } = await runCli([
      "validate-patches",
      findingsPath,
      "--repo-root",
      tmpDir,
    ]);
    expect(exitCode).toBeNull();
    expect(stderr).toBe("");
    const parsed = JSON.parse(stdout) as {
      findings: { start_line: number; end_line: number; patch?: string }[];
    };
    expect(parsed.findings).toHaveLength(1);
    // No removed range to align to — the finding's own range is left as the inline anchor, and the
    // patch is kept for the renderer to project as a ```patch fallback.
    expect(parsed.findings[0]?.start_line).toBe(1);
    expect(parsed.findings[0]?.end_line).toBe(1);
    expect(parsed.findings[0]?.patch).toBe(patch);
  });

  it("drops an invalid patch (mismatched context), keeping the finding and reporting why on stderr", async () => {
    writeFileSync(join(tmpDir, "foo.ts"), "line1\nactual line\nline3\n");
    const findingsPath = join(tmpDir, "findings.json");
    const patch = ["@@ -2 +2 @@", "-old line", "+new line"].join("\n");
    writeFileSync(findingsPath, mkFindingsDoc({ start_line: 2, end_line: 2, patch }));

    const { stdout, stderr, exitCode } = await runCli([
      "validate-patches",
      findingsPath,
      "--repo-root",
      tmpDir,
    ]);
    expect(exitCode).toBeNull();
    expect(stderr).toContain("foo.ts:2");
    expect(stderr).toContain("patch context does not match the file");
    const parsed = JSON.parse(stdout) as { findings: { patch?: string; title?: string }[] };
    // The finding survives; only its (unappliable) patch is dropped.
    expect(parsed.findings).toHaveLength(1);
    expect(parsed.findings[0]?.patch).toBeUndefined();
    expect(parsed.findings[0]?.title).toBe("t");
  });

  it("passes through a finding with no patch untouched", async () => {
    const findingsPath = join(tmpDir, "findings.json");
    writeFileSync(findingsPath, mkFindingsDoc({ start_line: 1, end_line: 1 }));

    const { stdout, exitCode } = await runCli([
      "validate-patches",
      findingsPath,
      "--repo-root",
      tmpDir,
    ]);
    expect(exitCode).toBeNull();
    const parsed = JSON.parse(stdout) as {
      findings: { start_line: number; patch?: string }[];
    };
    expect(parsed.findings[0]?.start_line).toBe(1);
    expect(parsed.findings[0]?.patch).toBeUndefined();
  });
});

describe("cli — print-schema", () => {
  it.each(["findings", "triage", "prices"] as const)(
    "prints the bundled %s schema with the $schema draft key stripped (so --json-schema enforces)",
    async (name) => {
      const { stdout, exitCode } = await runCli(["print-schema", name]);
      expect(exitCode).toBeNull();
      const printed = JSON.parse(stdout) as Record<string, unknown>;
      const canonical = JSON.parse(
        readFileSync(resolve(repoRoot, "schema", `${name}.schema.json`), "utf-8"),
      ) as Record<string, unknown>;
      expect(canonical["$schema"]).toBeDefined();
      expect(printed["$schema"]).toBeUndefined();
      // Everything but $schema is preserved verbatim ($id, title, properties, …) — except the
      // findings schema's schema_version, whose pattern is narrowed to the in-force minor so the
      // schema channel itself tells a model what version to stamp.
      const canonicalWithoutDraft = Object.fromEntries(
        Object.entries(canonical).filter(([key]) => key !== "$schema"),
      );
      if (name === "findings") {
        const props = canonicalWithoutDraft["properties"] as Record<string, unknown>;
        const version = props["schema_version"] as Record<string, unknown>;
        canonicalWithoutDraft["properties"] = {
          ...props,
          schema_version: {
            ...version,
            pattern: anchoredSchemaVersionPattern(DEFAULT_SCHEMA_VERSION),
          },
        };
      }
      expect(printed).toEqual(canonicalWithoutDraft);
    },
  );

  it("exits 1 for an unknown schema name", async () => {
    const { stderr, exitCode } = await runCli(["print-schema", "bogus"]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("bogus");
  });

  it("--schema-version 0.4 prints the FROZEN legacy schema (the tolerant-in 0.9 shape), the default prints the live file", async () => {
    const withVersion = await runCli(["print-schema", "findings", "--schema-version", "0.4"]);
    const withoutVersion = await runCli(["print-schema", "findings"]);
    expect(withVersion.exitCode).toBeNull();
    const printed = JSON.parse(withVersion.stdout) as Record<string, unknown>;
    // The legacy file requires `code`-era fields optional and admits the tolerant `id` — not the
    // live file's required id. It must also keep its tolerant schema_version: the pattern narrowing
    // applies ONLY to the live file (the caller pins only when the kind is findings and the
    // resolved path is the live one), never to a frozen copy.
    expect(printed["$id"]).toContain("schema-v0.9.0");
    expect(withVersion.stdout).not.toBe(withoutVersion.stdout);
    expect(withVersion.stdout).toContain('"pattern": "^(0|[1-9]');
    expect(withVersion.stdout).not.toContain('"pattern": "^0\\.');
  });

  it("the default findings schema narrows schema_version's pattern to the in-force minor — admitting exactly the stamps the registry dispatches to the live entry", async () => {
    const { stdout, exitCode } = await runCli(["print-schema", "findings"]);
    expect(exitCode).toBeNull();
    const printed = JSON.parse(stdout) as {
      properties?: { schema_version?: { pattern?: string } };
    };
    expect(printed.properties?.schema_version?.pattern).toBe(
      anchoredSchemaVersionPattern(DEFAULT_SCHEMA_VERSION),
    );
    // The exact literal for the CURRENT default — pinned, not just mirrored, so a suffix change in
    // the helper is a visible diff at every bump.
    expect(printed.properties?.schema_version?.pattern).toBe(
      "^0\\.11\\.[0-9]+(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$",
    );
  });

  it("print-schema --schema-version 0.10 pins the 0.10 stamps it resolved, though 0.10 shares the live file", async () => {
    const { stdout, exitCode } = await runCli([
      "print-schema",
      "findings",
      "--schema-version",
      "0.10",
    ]);
    expect(exitCode).toBeNull();
    const printed = JSON.parse(stdout) as {
      properties?: { schema_version?: { pattern?: string } };
    };
    const pattern = printed.properties?.schema_version?.pattern ?? "";
    expect(pattern).toBe(anchoredSchemaVersionPattern("0.10.0"));
    expect(new RegExp(pattern).test("0.10.4")).toBe(true);
    expect(new RegExp(pattern).test(DEFAULT_SCHEMA_VERSION)).toBe(false);
  });

  it("default-version prints the in-force version the installed registry resolves by default", async () => {
    const findings = await runCli(["default-version", "findings"]);
    expect(findings.exitCode).toBeNull();
    expect(findings.stdout.trim()).toBe(DEFAULT_SCHEMA_VERSION);
    const triage = await runCli(["default-version", "--kind", "triage"]);
    expect(triage.exitCode).toBeNull();
    expect(triage.stdout.trim()).toBe("0.1.0");
    const bogus = await runCli(["default-version", "--kind", "bogus"]);
    expect(bogus.exitCode).toBe(1);
  });

  it("printableSchema's pin keys on the caller's resolution, not the file's $id — a tag-identified copy pins too", () => {
    // At a release the checklist re-identifies the $id by tag; the pin must survive that because it
    // is the CALLER that knows whether the live file was resolved, not the file's identity.
    const dir = mkdtempSync(join(tmpdir(), "tagged-schema-"));
    try {
      const tagged = join(dir, "findings.schema.json");
      writeFileSync(
        tagged,
        JSON.stringify({
          $id: "https://raw.githubusercontent.com/JPHutchins/code-review/schema-v0.10.0/schema/findings.schema.json",
          properties: { schema_version: { type: "string", pattern: "^(0|[1-9]\\d*)\\." } },
        }),
      );
      const pinned = JSON.parse(printableSchema(tagged, DEFAULT_SCHEMA_VERSION)) as {
        properties?: { schema_version?: { pattern?: string } };
      };
      const unpinned = JSON.parse(printableSchema(tagged, undefined)) as {
        properties?: { schema_version?: { pattern?: string } };
      };
      expect(pinned.properties?.schema_version?.pattern).toBe(
        anchoredSchemaVersionPattern(DEFAULT_SCHEMA_VERSION),
      );
      expect(unpinned.properties?.schema_version?.pattern).toBe("^(0|[1-9]\\d*)\\.");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exits 1 for a now-dropped older --schema-version (0.2 is no longer supported)", async () => {
    const { stderr, exitCode } = await runCli([
      "print-schema",
      "findings",
      "--schema-version",
      "0.2",
    ]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("Unsupported findings schema version");
    expect(stderr).toContain("0.4");
  });

  it("exits 1 with a clear message for an unsupported --schema-version", async () => {
    const { stderr, exitCode } = await runCli([
      "print-schema",
      "findings",
      "--schema-version",
      "9.9",
    ]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("Unsupported findings schema version");
    expect(stderr).toContain("0.4");
  });
});

describe("cli — validate --schema-version", () => {
  it("validates against the document's declared schema_version by default", async () => {
    const { stdout, exitCode } = await runCli(["validate", sampleFindingsPath]);
    expect(exitCode).toBeNull();
    expect(stdout).toContain("valid");
  });

  it("exits 1 with a clear message for an unsupported --schema-version, never falling back to latest", async () => {
    const { stderr, exitCode } = await runCli([
      "validate",
      sampleFindingsPath,
      "--schema-version",
      "9.9",
    ]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("Unsupported findings schema version");
  });
});

describe("cli — validate --kind", () => {
  it("validates a conforming prices document against --kind prices", async () => {
    const { stdout, exitCode } = await runCli(["validate", samplePricesPath, "--kind", "prices"]);
    expect(exitCode).toBeNull();
    expect(stdout).toContain("valid");
  });

  it("exits 1 for a prices document that violates --kind prices", async () => {
    const badPath = join(tmpDir, "bad-prices.json");
    writeFileSync(
      badPath,
      JSON.stringify({
        _updated: "2026-07-05",
        _unit: "USD per 1M tokens",
        models: { "some-model": { in: -1, out: 0, cache_read: 0, cache_write: 0 } },
      }),
    );
    const { stderr, exitCode } = await runCli(["validate", badPath, "--kind", "prices"]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("invalid");
  });

  it("validates a conforming triage document against --kind triage", async () => {
    const { stdout, exitCode } = await runCli(["validate", sampleTriagePath, "--kind", "triage"]);
    expect(exitCode).toBeNull();
    expect(stdout).toContain("valid");
  });

  it("exits 1 for a triage document that violates --kind triage", async () => {
    const badPath = join(tmpDir, "bad-triage.json");
    writeFileSync(badPath, JSON.stringify({ safe: "yes" }));
    const { stderr, exitCode } = await runCli(["validate", badPath, "--kind", "triage"]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("invalid");
  });

  it("exits 1 for an unknown --kind, listing the supported kinds", async () => {
    const { stderr, exitCode } = await runCli(["validate", sampleFindingsPath, "--kind", "bogus"]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("findings, triage, prices");
  });

  it("an explicit --schema file path wins over --kind derivation", async () => {
    const { stdout, exitCode } = await runCli([
      "validate",
      sampleTriagePath,
      "--kind",
      "findings",
      "--schema",
      triageSchemaPath,
    ]);
    expect(exitCode).toBeNull();
    expect(stdout).toContain("valid");
  });

  it("defaults to the findings kind when --kind is omitted (regression)", async () => {
    const { stdout, exitCode } = await runCli(["validate", sampleFindingsPath]);
    expect(exitCode).toBeNull();
    expect(stdout).toContain("valid");
  });
});

describe("cli — validate --explain (issue #45: schema on failure, fix the shape in one pass)", () => {
  // The exact shape the wall-killed jphfmt#11 agent wrote: the /code-review skill's finding vocabulary
  // ({file,line,summary,failure_scenario}) instead of the canonical schema. It then reverse-engineered
  // the real field names against `validate` at the wall — `--explain` hands them over immediately.
  const skillShapedDraft = {
    schema_version: "0.4.0",
    summary: "example",
    verdict: "comment",
    findings: [{ file: "src/x.rs", line: 19, summary: "bug", failure_scenario: "boom" }],
  };

  it("on failure, prints the errors AND the schema carrying the canonical field names", async () => {
    const badPath = join(tmpDir, "skill-shaped.json");
    writeFileSync(badPath, JSON.stringify(skillShapedDraft));
    const { stderr, exitCode } = await runCli(["validate", badPath, "--explain"]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("invalid");
    expect(stderr).toContain("start_line"); // the ajv error names a missing canonical field
    expect(stderr).toContain("authoritative spec"); // the --explain preamble
    expect(stderr).toContain('"path"'); // the schema itself, with real property names
    expect(stderr).toContain('"severity"');
    expect(stderr).toContain('"confidence"');
    expect(stderr.split("\n")).toContain("{");
  });

  it("--explain on the bundled live file pins the version it resolved — a 0.10 stamp gets the 0.10 pin", async () => {
    const badPath = join(tmpDir, "stamped-0.10.json");
    writeFileSync(
      badPath,
      JSON.stringify({ schema_version: "0.10.0", verdict: "comment", findings: [] }),
    );
    const live = resolve(repoRoot, "schema", "findings.schema.json");
    const { stderr, exitCode } = await runCli(["validate", badPath, "--schema", live, "--explain"]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain(JSON.stringify(anchoredSchemaVersionPattern("0.10.0")));
  });

  it.each(["0.12.0", "0.9.0"])(
    "--explain on the bundled live file prints a %s stamp's schema unpinned — never a throw or a contradictory pin",
    async (stamp) => {
      const badPath = join(tmpDir, `stamped-${stamp}.json`);
      writeFileSync(
        badPath,
        JSON.stringify({ schema_version: stamp, verdict: "comment", findings: [] }),
      );
      const live = resolve(repoRoot, "schema", "findings.schema.json");
      const { stderr, exitCode } = await runCli([
        "validate",
        badPath,
        "--schema",
        live,
        "--explain",
      ]);
      expect(exitCode).toBe(1);
      expect(stderr).toContain("authoritative spec");
      expect(stderr).not.toContain("Unsupported");
      const general = (
        JSON.parse(readFileSync(live, "utf-8")) as {
          properties: { schema_version: { pattern: string } };
        }
      ).properties.schema_version.pattern;
      expect(stderr).toContain(JSON.stringify(general));
    },
  );

  it("without --explain, dumps only the errors (no schema)", async () => {
    const badPath = join(tmpDir, "skill-shaped2.json");
    writeFileSync(badPath, JSON.stringify(skillShapedDraft));
    const { stderr, exitCode } = await runCli(["validate", badPath]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("invalid");
    expect(stderr).not.toContain("authoritative spec");
  });

  it("on a valid document, --explain adds nothing (still just ✅ valid)", async () => {
    const { stdout, stderr, exitCode } = await runCli([
      "validate",
      sampleFindingsPath,
      "--explain",
    ]);
    expect(exitCode).toBeNull();
    expect(stdout).toContain("valid");
    expect(stderr).not.toContain("authoritative spec");
  });
});

describe("cli — seed-draft (issues #52, #53, #127: the sentinel draft + out-of-band re-review context)", () => {
  const priorFindings = {
    schema_version: "0.4.0",
    summary: "Prior review summary.",
    verdict: "changes",
    findings: [
      {
        path: "src/a.ts",
        start_line: 3,
        end_line: 3,
        severity: "major",
        id: "prior-finding",
        title: "Prior finding",
        description: "carried over from the prior review",
        reasoning: "still worth checking",
        confidence: 0.8,
        likelihood: 1,
      },
    ],
  };

  const writePrior = (body: string): string => {
    const p = join(tmpDir, "prior_review.json");
    writeFileSync(p, JSON.stringify({ id: 999, body }));
    return p;
  };

  // A realistic full-review sticky carries the route marker this pipeline stamps on completion; the
  // shared isFullReviewSticky predicate (route marker, else round history) gates the seed chain.
  const FULL_REVIEW_MARKER = "<!-- reviewed-route: full review -->";
  const oneRoundMarker = `<!-- code-review:rounds;base64 ${Buffer.from(
    JSON.stringify([{ critical: 0, major: 1, minor: 0, nit: 0 }]),
    "utf-8",
  ).toString("base64")} -->`;

  const assertSentinelOnly = (out: string): void => {
    // $DRAFT holds the NON-REVIEW sentinel — never a valid findings doc, never the prior review —
    // so no recovery path can validate the untouched seed as a review (issue #127).
    expect(readFileSync(out, "utf-8")).toBe(SEED_SENTINEL);
    // No seed marker sidecar remains — the sentinel's CONTENT is the signal, not an mtime.
    expect(existsSync(`${out}.seed`)).toBe(false);
  };

  it("seeds a rebuttal-carrying prior through a pinned schema that predates the field", async () => {
    const live = JSON.parse(
      readFileSync(resolve(repoRoot, "schema", "findings.schema.json"), "utf-8"),
    ) as { properties: Record<string, { items: { properties: Record<string, unknown> } }> };
    for (const item of ["findings", "systemic_problems"]) {
      delete live.properties[item]!.items.properties["rebuttal"];
    }
    const pinned = join(tmpDir, "pinned-0.10.schema.json");
    writeFileSync(pinned, JSON.stringify(live));
    const withRebuttals = {
      ...priorFindings,
      schema_version: DEFAULT_SCHEMA_VERSION,
      findings: priorFindings.findings.map((f) => ({ ...f, rebuttal: "answered last round" })),
    };
    const prior = writePrior(
      `<!-- code-review -->\n${FULL_REVIEW_MARKER}\n${legacyEmbeddedMarker(withRebuttals)}\nold sticky`,
    );
    const out = join(tmpDir, "draft.json");
    const { stdout, exitCode } = await runCli([
      "seed-draft",
      "--prior",
      prior,
      "--schema",
      pinned,
      "--out",
      out,
    ]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("prior-new");
    const context = JSON.parse(readFileSync(priorContextPath(out), "utf-8")) as {
      findings: Record<string, unknown>[];
    };
    expect(context.findings).toHaveLength(priorFindings.findings.length);
    expect(context.findings[0]).not.toHaveProperty("rebuttal");
  });

  const seededContextUnfinished = async (
    prior: Record<string, unknown>,
    extraArgs: readonly string[] = [],
  ): Promise<unknown> => {
    const out = join(tmpDir, "draft.json");
    const { stdout, exitCode } = await runCli([
      "seed-draft",
      "--prior",
      writePrior(
        `<!-- code-review -->\n${FULL_REVIEW_MARKER}\n${legacyEmbeddedMarker(prior)}\nold sticky`,
      ),
      ...extraArgs,
      "--out",
      out,
    ]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("prior-new");
    return (JSON.parse(readFileSync(priorContextPath(out), "utf-8")) as { unfinished?: unknown })
      .unfinished;
  };

  it("carries a legacy-version prior's unfinished list the legacy codec drops", async () => {
    expect(
      await seededContextUnfinished({
        ...priorFindings,
        schema_version: "0.4.0",
        unfinished: ["the pickle-bypass probe"],
      }),
    ).toEqual(["the pickle-bypass probe"]);
  });

  it("carries no unfinished list into a prior context whose pinned schema predates the field", async () => {
    const live = JSON.parse(
      readFileSync(resolve(repoRoot, "schema", "findings.schema.json"), "utf-8"),
    ) as { properties: Record<string, unknown> };
    delete live.properties["unfinished"];
    const pinned = join(tmpDir, "pinned-0.10.schema.json");
    writeFileSync(pinned, JSON.stringify(live));
    expect(
      await seededContextUnfinished(
        {
          ...priorFindings,
          schema_version: DEFAULT_SCHEMA_VERSION,
          unfinished: ["the pickle-bypass probe"],
        },
        ["--schema", pinned],
      ),
    ).toBeUndefined();
  });

  it.each<[string, readonly unknown[], unknown]>([
    [
      "a malformed list carries its readable checks only",
      ["the pickle-bypass probe", " "],
      ["the pickle-bypass probe"],
    ],
    [
      "a carried stand-in is never carried again",
      [UNREADABLE_UNFINISHED_ENTRY, "the pickle-bypass probe"],
      ["the pickle-bypass probe"],
    ],
    ["an all-unreadable list carries no field, never an empty one", [" "], undefined],
  ])("seed: %s", async (_label, unfinished, expected) => {
    expect(
      await seededContextUnfinished({
        ...priorFindings,
        schema_version: DEFAULT_SCHEMA_VERSION,
        unfinished,
      }),
    ).toEqual(expected);
  });

  it("strips the prior round's rebuttals from the context it carries — a re-raise must supply its own", async () => {
    const withRebuttals = {
      ...priorFindings,
      schema_version: DEFAULT_SCHEMA_VERSION,
      findings: priorFindings.findings.map((f) => ({ ...f, rebuttal: "answered last round" })),
      systemic_problems: [
        {
          title: "A class",
          description: "d",
          severity: "minor",
          reasoning: "r",
          confidence: 0.5,
          likelihood: 1,
          id: "a-class",
          rebuttal: "answered last round",
        },
      ],
    };
    const prior = writePrior(
      `<!-- code-review -->\n${FULL_REVIEW_MARKER}\n${legacyEmbeddedMarker(withRebuttals)}\nold sticky`,
    );
    const out = join(tmpDir, "draft.json");
    const { exitCode } = await runCli(["seed-draft", "--prior", prior, "--out", out]);
    expect(exitCode).toBeNull();
    const context = readFileSync(priorContextPath(out), "utf-8");
    expect(JSON.parse(context)).toHaveProperty("systemic_problems.0.id", "a-class");
    expect(context).not.toContain("rebuttal");
  });

  it("delivers a prior review's embedded findings OUT-OF-BAND and reports 'prior-new' when no head SHA is given to compare", async () => {
    const prior = writePrior(
      `<!-- code-review -->\n${FULL_REVIEW_MARKER}\n${legacyEmbeddedMarker(priorFindings)}\nold sticky`,
    );
    const out = join(tmpDir, "draft.json");
    const { stdout, exitCode } = await runCli(["seed-draft", "--prior", prior, "--out", out]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("prior-new");
    // $DRAFT itself is the sentinel; the prior review travels to the read-only context file.
    assertSentinelOnly(out);
    const context = JSON.parse(
      readFileSync(priorContextPath(out), "utf-8"),
    ) as typeof priorFindings;
    expect(context.findings).toHaveLength(1);
    expect(context.findings[0]!.title).toBe("Prior finding");
  });

  it("seeds a pre-0.10 prior whose findings carry `code` — the upcast runs before the 0.10 gates, so the legacy prior is not a cold re-review", async () => {
    // What the previous release actually embedded: 0.9.0 with `code`, no `id`. The raw doc fails the
    // 0.10 ajv gate; the resolved value (code → id, or synthesized) must be what both gates see.
    const legacyPrior = {
      schema_version: "0.9.0",
      summary: "Prior review summary.",
      verdict: "changes",
      findings: [
        {
          path: "src/a.ts",
          start_line: 3,
          end_line: 3,
          severity: "major",
          code: "legacy-code",
          title: "Prior finding",
          description: "carried over from the prior review",
          reasoning: "still worth checking",
          confidence: 0.8,
          likelihood: 1,
        },
        {
          path: "src/b.ts",
          start_line: 7,
          end_line: 7,
          severity: "minor",
          title: "Codeless prior finding",
          description: "carried over from the prior review",
          reasoning: "still worth checking",
          confidence: 0.8,
          likelihood: 1,
        },
      ],
    };
    const prior = writePrior(
      `<!-- code-review -->\n${FULL_REVIEW_MARKER}\n${legacyEmbeddedMarker(legacyPrior)}\nold sticky`,
    );
    const out = join(tmpDir, "draft.json");
    const { stdout, exitCode } = await runCli(["seed-draft", "--prior", prior, "--out", out]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("prior-new");
    assertSentinelOnly(out);
    const context = JSON.parse(readFileSync(priorContextPath(out), "utf-8")) as {
      schema_version: string;
      findings: { id: string; title: string }[];
    };
    // The upcast value is what seeds: code → id for the coded finding, the synthesized id for the
    // codeless one — a legacy prior is never a cold re-review.
    expect(context.findings[0]!.id).toBe("legacy-code");
    expect(context.findings[1]!.id).toBe(
      synthesizedFindingId("src/b.ts", "Codeless prior finding"),
    );
    expect(context.schema_version).toBe(DEFAULT_SCHEMA_VERSION);
  });

  it("a prior stamped with an UNSUPPORTED version is never upcast-laundered — the allowlist still governs the seed", async () => {
    const futurePrior = {
      schema_version: "0.12.0",
      summary: "Prior review summary.",
      verdict: "changes",
      findings: [
        {
          path: "src/a.ts",
          start_line: 3,
          end_line: 3,
          severity: "major",
          code: "legacy-code",
          title: "Prior finding",
          description: "carried over from the prior review",
          reasoning: "still worth checking",
          confidence: 0.8,
          likelihood: 1,
        },
      ],
    };
    const prior = writePrior(
      `<!-- code-review -->\n${FULL_REVIEW_MARKER}\n${legacyEmbeddedMarker(futurePrior)}\nold sticky`,
    );
    const out = join(tmpDir, "draft.json");
    const { stdout, exitCode } = await runCli(["seed-draft", "--prior", prior, "--out", out]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("empty-had-prior");
    expect(existsSync(priorContextPath(out))).toBe(false);
  });

  it("seeds a gather-staged --prior-findings document from the staged file (issue #217)", async () => {
    const prior = writePrior(
      `<!-- code-review -->\n${FULL_REVIEW_MARKER}\n<!-- code-review:findings-json https://example.com/artifact.zip -->\nnew sticky`,
    );
    const staged = join(tmpDir, "prior_findings.json");
    writeFileSync(staged, JSON.stringify(priorFindings));
    const out = join(tmpDir, "draft.json");
    const { stdout, exitCode } = await runCli([
      "seed-draft",
      "--prior",
      prior,
      "--prior-findings",
      staged,
      "--out",
      out,
    ]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("prior-new");
    assertSentinelOnly(out);
    const context = JSON.parse(
      readFileSync(priorContextPath(out), "utf-8"),
    ) as typeof priorFindings;
    expect(context.findings).toHaveLength(1);
    expect(context.findings[0]!.title).toBe("Prior finding");
  });

  it("a staged 'null' falls back to decoding the embedded blob out of --prior (issue #217)", async () => {
    const prior = writePrior(
      `<!-- code-review -->\n${FULL_REVIEW_MARKER}\n${legacyEmbeddedMarker(priorFindings)}\nold sticky`,
    );
    const staged = join(tmpDir, "prior_findings.json");
    writeFileSync(staged, "null");
    const out = join(tmpDir, "draft.json");
    const { stdout, exitCode } = await runCli([
      "seed-draft",
      "--prior",
      prior,
      "--prior-findings",
      staged,
      "--out",
      out,
    ]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("prior-new");
    assertSentinelOnly(out);
    const context = JSON.parse(
      readFileSync(priorContextPath(out), "utf-8"),
    ) as typeof priorFindings;
    expect(context.findings).toHaveLength(1);
    expect(context.findings[0]!.title).toBe("Prior finding");
  });

  it("delivers the prior round's below-floor nits to the .prior-suppressed sidecar as adjudicated context (issue #164)", async () => {
    const withNits = {
      schema_version: "0.9.0",
      summary: "s",
      verdict: "comment",
      findings: [
        // m 0.5 × 0.4 = 0.20 < 0.25 → below floor
        {
          path: "src/a.ts",
          start_line: 1,
          end_line: 1,
          severity: "nit",
          title: "below",
          id: "b1",
          description: "d",
          reasoning: "r",
          confidence: 0.5,
          likelihood: 0.4,
        },
        // m 0.9 × 0.9 = 0.81 → above floor
        {
          path: "src/b.ts",
          start_line: 2,
          end_line: 2,
          severity: "nit",
          title: "above",
          description: "d",
          reasoning: "r",
          confidence: 0.9,
          likelihood: 0.9,
        },
        // not a nit, however low
        {
          path: "src/c.ts",
          start_line: 3,
          end_line: 3,
          severity: "minor",
          title: "not-a-nit",
          description: "d",
          reasoning: "r",
          confidence: 0.1,
          likelihood: 0.1,
        },
      ],
    };
    const prior = writePrior(
      `<!-- code-review -->\n${FULL_REVIEW_MARKER}\n${legacyEmbeddedMarker(withNits)}`,
    );
    const out = join(tmpDir, "draft.json");
    const { exitCode } = await runCli(["seed-draft", "--prior", prior, "--out", out]);
    expect(exitCode).toBeNull();
    const suppressed = JSON.parse(readFileSync(priorSuppressedPath(out), "utf-8")) as unknown[];
    expect(suppressed).toEqual([{ title: "below", id: "b1", path: "src/a.ts" }]);
  });

  it("writes no .prior-suppressed sidecar when the prior blob predates likelihood (fails open, issue #164)", async () => {
    const oldDoc = {
      schema_version: "0.6.0",
      summary: "s",
      verdict: "comment",
      // a nit with NO likelihood (a pre-0.9 blob) — priorBelowFloorNits fails open, so no sidecar.
      findings: [
        {
          path: "src/a.ts",
          start_line: 1,
          end_line: 1,
          severity: "nit",
          title: "old-nit",
          description: "d",
          reasoning: "r",
          confidence: 0.1,
        },
      ],
    };
    const prior = writePrior(
      `<!-- code-review -->\n${FULL_REVIEW_MARKER}\n${legacyEmbeddedMarker(oldDoc)}`,
    );
    const out = join(tmpDir, "draft.json");
    await runCli(["seed-draft", "--prior", prior, "--out", out]);
    expect(existsSync(priorSuppressedPath(out))).toBe(false);
  });

  it("writes no .prior-suppressed for a MECHANIC prior — route-gated like the prior-context seed (issue #164)", async () => {
    // A mechanic (CI-fix) pass writes its OWN findings blob; its nits are not a prior REVIEW round.
    const mechDoc = {
      schema_version: "0.9.0",
      summary: "s",
      verdict: "comment",
      findings: [
        {
          path: "src/a.ts",
          start_line: 1,
          end_line: 1,
          severity: "nit",
          title: "mech-nit",
          id: "m1",
          description: "d",
          reasoning: "r",
          confidence: 0.5,
          likelihood: 0.4,
        },
      ],
    };
    const prior = writePrior(
      `<!-- code-review -->\n<!-- reviewed-route: mechanic -->\n${legacyEmbeddedMarker(mechDoc)}`,
    );
    const out = join(tmpDir, "draft.json");
    await runCli(["seed-draft", "--prior", prior, "--out", out]);
    expect(existsSync(priorSuppressedPath(out))).toBe(false);
  });

  it("an invalid --nit-visibility-floor never exits seed-draft (always-exit-0); degrades to the default (issue #164)", async () => {
    const withNit = {
      schema_version: "0.9.0",
      summary: "s",
      verdict: "comment",
      findings: [
        {
          path: "src/a.ts",
          start_line: 1,
          end_line: 1,
          severity: "nit",
          title: "below",
          id: "b1",
          description: "d",
          reasoning: "r",
          confidence: 0.5,
          likelihood: 0.4,
        },
      ],
    };
    const prior = writePrior(
      `<!-- code-review -->\n${FULL_REVIEW_MARKER}\n${legacyEmbeddedMarker(withNit)}`,
    );
    const out = join(tmpDir, "draft.json");
    const { exitCode } = await runCli([
      "seed-draft",
      "--prior",
      prior,
      "--nit-visibility-floor",
      "not-a-number",
      "--out",
      out,
    ]);
    expect(exitCode).toBeNull(); // did NOT process.exit(1) — the always-exit-0 contract holds
    // degraded to the default floor 0.25, so the below-floor nit (m 0.20) is still delivered
    const suppressed = JSON.parse(readFileSync(priorSuppressedPath(out), "utf-8")) as unknown[];
    expect(suppressed).toEqual([{ title: "below", id: "b1", path: "src/a.ts" }]);
  });

  it("seeds from a SURFACED 0.8.0 blob, stripping convergence/round and restoring the draft version (issue #141)", async () => {
    // The sticky's embedded marker is a LEGACY (pre-#156) surfaced document: the agent's fields plus
    // the pipeline-stamped stop signal. Only the agent's own fields may reach $DRAFT.
    const surfaced = {
      ...priorFindings,
      schema_version: "0.8.0",
      round: 2,
      convergence: { score: 0, threshold: 1, converged: true },
    };
    const prior = writePrior(
      `<!-- code-review -->\n${FULL_REVIEW_MARKER}\n${legacyEmbeddedMarker(surfaced)}`,
    );
    const out = join(tmpDir, "draft.json");
    const { stdout, exitCode } = await runCli(["seed-draft", "--prior", prior, "--out", out]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("prior-new");
    // $DRAFT itself is the sentinel; the prior travels to the read-only context file, stripped of
    // the pipeline-stamped surface fields and restored to a draft version.
    assertSentinelOnly(out);
    const context = JSON.parse(
      readFileSync(priorContextPath(out), "utf-8"),
    ) as typeof priorFindings;
    // stripSurfaceFields restores the CURRENT draft version, not the surfaced 0.8.0.
    expect(context.schema_version).toBe(DEFAULT_SCHEMA_VERSION);
    expect(context).not.toHaveProperty("convergence");
    expect(context).not.toHaveProperty("round");
    expect(context.findings).toHaveLength(1);
  });

  it("seeds a surfaced blob's scope_metastasis through to the context — the agent must see the recurrence data (issue #150)", async () => {
    const entry = {
      decision_prompt: "decide: commit to the expanding scope or narrow it",
      recurring: [{ id: "recurring-a", consecutive_rounds: 4, start_round: 1 }],
    };
    const surfaced = {
      ...priorFindings,
      schema_version: "0.8.0",
      round: 4,
      convergence: { score: 1, threshold: 1, converged: false },
      scope_metastasis: entry,
    };
    const prior = writePrior(
      `<!-- code-review -->\n${FULL_REVIEW_MARKER}\n${legacyEmbeddedMarker(surfaced)}`,
    );
    const out = join(tmpDir, "draft.json");
    const { stdout, exitCode } = await runCli(["seed-draft", "--prior", prior, "--out", out]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("prior-new");
    const context = JSON.parse(
      readFileSync(priorContextPath(out), "utf-8"),
    ) as typeof priorFindings & { scope_metastasis?: unknown };
    expect(context.schema_version).toBe(DEFAULT_SCHEMA_VERSION);
    expect(context.scope_metastasis).toEqual(entry);
  });

  it("re-derives scope_metastasis from the rounds marker for a draft blob, overriding a STALE agent echo — a draft blob's entry is never authoritative (issue #156)", async () => {
    // A 0.6.0 draft blob is the agent's own document: any scope_metastasis in it is the agent echoing
    // what the prior seed attached, not a fresh pipeline stamp. The seed must re-derive from the
    // carried rounds history and ignore the echo, so a next-round agent never sees a stale claim.
    const rounds = [
      {
        critical: 0,
        major: 0,
        minor: 1,
        nit: 0,
        ids: { "fresh-code": 1 },
        sha: "sha1",
        round: 1,
      },
      {
        critical: 0,
        major: 0,
        minor: 1,
        nit: 0,
        ids: { "fresh-code": 1 },
        sha: "sha2",
        round: 2,
      },
      {
        critical: 0,
        major: 0,
        minor: 1,
        nit: 0,
        ids: { "fresh-code": 1 },
        sha: "sha3",
        round: 3,
      },
    ];
    const draftBlob = {
      ...priorFindings,
      schema_version: "0.6.0",
      scope_metastasis: {
        decision_prompt: "stale echo",
        recurring: [{ id: "stale-code", consecutive_rounds: 9, start_round: 1 }],
      },
    };
    const prior = writePrior(
      `<!-- code-review -->\n${FULL_REVIEW_MARKER}\n<!-- code-review:rounds;base64 ${Buffer.from(JSON.stringify(rounds), "utf-8").toString("base64")} -->\n${legacyEmbeddedMarker(draftBlob)}`,
    );
    const out = join(tmpDir, "draft.json");
    const { stdout, exitCode } = await runCli(["seed-draft", "--prior", prior, "--out", out]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("prior-new");
    const context = JSON.parse(
      readFileSync(priorContextPath(out), "utf-8"),
    ) as typeof priorFindings & {
      scope_metastasis?: {
        recurring: { code: string; consecutive_rounds: number; start_round: number }[];
      };
    };
    expect(context.scope_metastasis?.recurring).toEqual([
      { id: "fresh-code", consecutive_rounds: 3, start_round: 1 },
    ]);
  });

  it("drops a draft blob's echoed scope_metastasis when the rounds history shows the streak ENDED — no stale recurrence claim reaches the next round (issue #156)", async () => {
    // recurring-a streaked rounds 1–3 but is absent from round 4 (the latest): the streak is broken,
    // so re-derivation yields nothing. The agent's echoed 3-round claim must NOT survive to seed the
    // next round — the pre-#156 pipeline stamp made a carried entry always fresh; the seed now owns
    // that freshness.
    const rounds = [
      {
        critical: 0,
        major: 0,
        minor: 1,
        nit: 0,
        ids: { "recurring-a": 1 },
        sha: "sha1",
        round: 1,
      },
      {
        critical: 0,
        major: 0,
        minor: 1,
        nit: 0,
        ids: { "recurring-a": 1 },
        sha: "sha2",
        round: 2,
      },
      {
        critical: 0,
        major: 0,
        minor: 1,
        nit: 0,
        ids: { "recurring-a": 1 },
        sha: "sha3",
        round: 3,
      },
      {
        critical: 0,
        major: 0,
        minor: 1,
        nit: 0,
        ids: { "other-code": 1 },
        sha: "sha4",
        round: 4,
      },
    ];
    const draftBlob = {
      ...priorFindings,
      schema_version: "0.6.0",
      scope_metastasis: {
        decision_prompt: "stale echo",
        recurring: [{ id: "recurring-a", consecutive_rounds: 3, start_round: 1 }],
      },
    };
    const prior = writePrior(
      `<!-- code-review -->\n${FULL_REVIEW_MARKER}\n<!-- code-review:rounds;base64 ${Buffer.from(JSON.stringify(rounds), "utf-8").toString("base64")} -->\n${legacyEmbeddedMarker(draftBlob)}`,
    );
    const out = join(tmpDir, "draft.json");
    const { stdout, exitCode } = await runCli(["seed-draft", "--prior", prior, "--out", out]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("prior-new");
    const context = JSON.parse(
      readFileSync(priorContextPath(out), "utf-8"),
    ) as typeof priorFindings & {
      scope_metastasis?: unknown;
    };
    expect(context.scope_metastasis).toBeUndefined();
  });

  it("PREFERS a legacy surfaced blob's carried scope_metastasis over re-derivation — the pipeline stamp was authoritative that round (issue #156)", async () => {
    // The mirror of the draft-blob case: a legacy 0.7/0.8 blob carried a PIPELINE-stamped entry, so
    // it is authoritative for that round and wins even when the rounds marker would re-derive a
    // different one — only a draft blob's entry is a droppable echo.
    const carried = {
      decision_prompt: "authoritative legacy stamp",
      recurring: [{ id: "legacy-code", consecutive_rounds: 5, start_round: 1 }],
    };
    const rounds = [
      {
        critical: 0,
        major: 0,
        minor: 1,
        nit: 0,
        ids: { "fresh-code": 1 },
        sha: "sha1",
        round: 1,
      },
      {
        critical: 0,
        major: 0,
        minor: 1,
        nit: 0,
        ids: { "fresh-code": 1 },
        sha: "sha2",
        round: 2,
      },
      {
        critical: 0,
        major: 0,
        minor: 1,
        nit: 0,
        ids: { "fresh-code": 1 },
        sha: "sha3",
        round: 3,
      },
    ];
    const surfaced = {
      ...priorFindings,
      schema_version: "0.8.0",
      round: 4,
      convergence: { score: 1, threshold: 1, converged: false },
      scope_metastasis: carried,
    };
    const prior = writePrior(
      `<!-- code-review -->\n${FULL_REVIEW_MARKER}\n<!-- code-review:rounds;base64 ${Buffer.from(JSON.stringify(rounds), "utf-8").toString("base64")} -->\n${legacyEmbeddedMarker(surfaced)}`,
    );
    const out = join(tmpDir, "draft.json");
    const { stdout, exitCode } = await runCli(["seed-draft", "--prior", prior, "--out", out]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("prior-new");
    const context = JSON.parse(
      readFileSync(priorContextPath(out), "utf-8"),
    ) as typeof priorFindings & {
      scope_metastasis?: unknown;
    };
    expect(context.scope_metastasis).toEqual(carried);
  });

  it("degrades to the un-adorned prior when the in-force schema predates scope_metastasis — a custom --schema must not silently drop prior context (issue #150 review r2)", async () => {
    // A consumer-pinned custom schema without the scope_metastasis property (additionalProperties:
    // false) rejects the re-attached doc; the seed must fall back to the un-adorned prior rather
    // than losing ALL prior context.
    const customSchema = join(tmpDir, "old-findings.schema.json");
    const bundled = JSON.parse(
      readFileSync(resolve(repoRoot, "schema", "findings.schema.json"), "utf-8"),
    ) as { properties: Record<string, unknown> };
    delete bundled.properties["scope_metastasis"];
    writeFileSync(customSchema, JSON.stringify(bundled));
    const rounds = [
      {
        critical: 0,
        major: 0,
        minor: 1,
        nit: 0,
        ids: { "recurring-a": 1 },
        sha: "sha1",
        round: 1,
      },
      {
        critical: 0,
        major: 0,
        minor: 1,
        nit: 0,
        ids: { "recurring-a": 1 },
        sha: "sha2",
        round: 2,
      },
      {
        critical: 0,
        major: 0,
        minor: 1,
        nit: 0,
        ids: { "recurring-a": 1 },
        sha: "sha3",
        round: 3,
      },
    ];
    const priorBlob = {
      ...priorFindings,
      schema_version: "0.7.0",
      round: 3,
      convergence: { score: 1, threshold: 1, converged: false },
    };
    const prior = writePrior(
      `<!-- code-review -->\n${FULL_REVIEW_MARKER}\n<!-- code-review:rounds;base64 ${Buffer.from(JSON.stringify(rounds), "utf-8").toString("base64")} -->\n${legacyEmbeddedMarker(priorBlob)}`,
    );
    const out = join(tmpDir, "draft.json");
    const { stdout, stderr, exitCode } = await runCli([
      "seed-draft",
      "--prior",
      prior,
      "--schema",
      customSchema,
      "--out",
      out,
    ]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("prior-new");
    expect(stderr).toContain("rejects a carried recoverable field");
    const context = JSON.parse(
      readFileSync(priorContextPath(out), "utf-8"),
    ) as typeof priorFindings & {
      scope_metastasis?: unknown;
    };
    expect(context.scope_metastasis).toBeUndefined();
    expect(context.findings).toHaveLength(1);
  });

  it("applies the same bare-fallback to a blob that NATIVELY carries scope_metastasis — the common post-#150 case against a pre-#150 schema (issue #150 review r2)", async () => {
    // A 0.8.0 blob whose stripped doc carries the field natively (no re-attach involved): the seed
    // must still validate it against the in-force schema and fall back to the field-stripped doc.
    const customSchema = join(tmpDir, "old-findings.schema.json");
    const bundled = JSON.parse(
      readFileSync(resolve(repoRoot, "schema", "findings.schema.json"), "utf-8"),
    ) as { properties: Record<string, unknown> };
    delete bundled.properties["scope_metastasis"];
    writeFileSync(customSchema, JSON.stringify(bundled));
    const entry = {
      decision_prompt: "decide",
      recurring: [{ id: "recurring-a", consecutive_rounds: 4, start_round: 1 }],
    };
    const surfaced = {
      ...priorFindings,
      schema_version: "0.8.0",
      round: 4,
      convergence: { score: 1, threshold: 1, converged: false },
      scope_metastasis: entry,
    };
    const prior = writePrior(
      `<!-- code-review -->\n${FULL_REVIEW_MARKER}\n${legacyEmbeddedMarker(surfaced)}`,
    );
    const out = join(tmpDir, "draft.json");
    const { stdout, stderr, exitCode } = await runCli([
      "seed-draft",
      "--prior",
      prior,
      "--schema",
      customSchema,
      "--out",
      out,
    ]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("prior-new");
    expect(stderr).toContain("rejects a carried recoverable field");
    const context = JSON.parse(
      readFileSync(priorContextPath(out), "utf-8"),
    ) as typeof priorFindings & {
      scope_metastasis?: unknown;
    };
    expect(context.scope_metastasis).toBeUndefined();
    expect(context.findings).toHaveLength(1);
  });

  it("applies the same bare-fallback to a blob carrying change_size against a schema that predates it — the merge-to-release / custom-schema skew (issue #182 review r2)", async () => {
    // A prior blob with change_size, validated against a schema that lacks the field (an older pinned
    // CLI in the merge-to-release window, or a consumer --schema predating #182): the seed must strip
    // the one incompatible field and still seed the prior context, not drop it whole — the seed and
    // post share ONE recoverable-field set, so this recovers exactly as post's loadFindings does.
    const customSchema = join(tmpDir, "old-findings.schema.json");
    const bundled = JSON.parse(
      readFileSync(resolve(repoRoot, "schema", "findings.schema.json"), "utf-8"),
    ) as { properties: Record<string, unknown> };
    delete bundled.properties["change_size"];
    writeFileSync(customSchema, JSON.stringify(bundled));
    const withChangeSize = {
      ...priorFindings,
      schema_version: "0.9.0",
      change_size: { code: { added: 10, removed: 2 } },
    };
    const prior = writePrior(
      `<!-- code-review -->\n${FULL_REVIEW_MARKER}\n${legacyEmbeddedMarker(withChangeSize)}`,
    );
    const out = join(tmpDir, "draft.json");
    const { stdout, stderr, exitCode } = await runCli([
      "seed-draft",
      "--prior",
      prior,
      "--schema",
      customSchema,
      "--out",
      out,
    ]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("prior-new");
    expect(stderr).toContain("rejects a carried recoverable field");
    const context = JSON.parse(
      readFileSync(priorContextPath(out), "utf-8"),
    ) as typeof priorFindings & {
      change_size?: unknown;
    };
    expect(context.change_size).toBeUndefined();
    expect(context.findings).toHaveLength(1);
  });

  it("recovers from a blob carrying a MALFORMED scope_metastasis (an array — typeof object but not the entry shape) — only a validating entry counts as carried (issue #150 review r4)", async () => {
    const rounds = [
      {
        critical: 0,
        major: 0,
        minor: 1,
        nit: 0,
        ids: { "recurring-a": 1 },
        sha: "sha1",
        round: 1,
      },
      {
        critical: 0,
        major: 0,
        minor: 1,
        nit: 0,
        ids: { "recurring-a": 1 },
        sha: "sha2",
        round: 2,
      },
      {
        critical: 0,
        major: 0,
        minor: 1,
        nit: 0,
        ids: { "recurring-a": 1 },
        sha: "sha3",
        round: 3,
      },
    ];
    const priorBlob = {
      ...priorFindings,
      schema_version: "0.8.0",
      round: 3,
      convergence: { score: 1, threshold: 1, converged: false },
      scope_metastasis: ["not", "an", "entry"],
    };
    const prior = writePrior(
      `<!-- code-review -->\n${FULL_REVIEW_MARKER}\n<!-- code-review:rounds;base64 ${Buffer.from(JSON.stringify(rounds), "utf-8").toString("base64")} -->\n${legacyEmbeddedMarker(priorBlob)}`,
    );
    const out = join(tmpDir, "draft.json");
    const { stdout, exitCode } = await runCli(["seed-draft", "--prior", prior, "--out", out]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("prior-new");
    const context = JSON.parse(
      readFileSync(priorContextPath(out), "utf-8"),
    ) as typeof priorFindings & {
      scope_metastasis?: unknown;
    };
    expect(context.scope_metastasis).toEqual({
      decision_prompt: expect.any(String) as string,
      recurring: [{ id: "recurring-a", consecutive_rounds: 3, start_round: 1 }],
    });
  });

  it("recovers from a blob that carries scope_metastasis: null — an explicit null (corrupt blob) falls through to the rounds-marker recovery like an absent entry (issue #150 review r3)", async () => {
    const rounds = [
      {
        critical: 0,
        major: 0,
        minor: 1,
        nit: 0,
        ids: { "recurring-a": 1 },
        sha: "sha1",
        round: 1,
      },
      {
        critical: 0,
        major: 0,
        minor: 1,
        nit: 0,
        ids: { "recurring-a": 1 },
        sha: "sha2",
        round: 2,
      },
      {
        critical: 0,
        major: 0,
        minor: 1,
        nit: 0,
        ids: { "recurring-a": 1 },
        sha: "sha3",
        round: 3,
      },
    ];
    const priorBlob = {
      ...priorFindings,
      schema_version: "0.8.0",
      round: 3,
      convergence: { score: 1, threshold: 1, converged: false },
      scope_metastasis: null,
    };
    const prior = writePrior(
      `<!-- code-review -->\n${FULL_REVIEW_MARKER}\n<!-- code-review:rounds;base64 ${Buffer.from(JSON.stringify(rounds), "utf-8").toString("base64")} -->\n${legacyEmbeddedMarker(priorBlob)}`,
    );
    const out = join(tmpDir, "draft.json");
    const { stdout, exitCode } = await runCli(["seed-draft", "--prior", prior, "--out", out]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("prior-new");
    const context = JSON.parse(
      readFileSync(priorContextPath(out), "utf-8"),
    ) as typeof priorFindings & {
      scope_metastasis?: unknown;
    };
    expect(context.scope_metastasis).toEqual({
      decision_prompt: expect.any(String) as string,
      recurring: [{ id: "recurring-a", consecutive_rounds: 3, start_round: 1 }],
    });
  });

  it("re-attaches scope_metastasis from the rounds marker when the prior blob predates the field — a completed pre-0.8 sticky still seeds the recurrence signal (issue #150)", async () => {
    // The prior sticky's BLOB is a COMPLETED pre-0.8 review (verdict 'changes', full-review route —
    // seedable — but its 0.7.0 blob carries no scope_metastasis). The sticky carries the rounds
    // marker with a 3-streak: the seed derives the entry from that history, exactly as post() would
    // have stamped it.
    const rounds = [
      {
        critical: 0,
        major: 0,
        minor: 1,
        nit: 0,
        ids: { "recurring-a": 1 },
        sha: "sha1",
        round: 1,
      },
      {
        critical: 0,
        major: 0,
        minor: 1,
        nit: 0,
        ids: { "recurring-a": 1 },
        sha: "sha2",
        round: 2,
      },
      {
        critical: 0,
        major: 0,
        minor: 1,
        nit: 0,
        ids: { "recurring-a": 1 },
        sha: "sha3",
        round: 3,
      },
    ];
    // A completed pre-0.8 review: valid to seed, but its blob carries no scope_metastasis.
    const noticeBlob = {
      ...priorFindings,
      schema_version: "0.7.0",
      round: 3,
      convergence: { score: 1, threshold: 1, converged: false },
    };
    const prior = writePrior(
      `<!-- code-review -->\n${FULL_REVIEW_MARKER}\n<!-- code-review:rounds;base64 ${Buffer.from(JSON.stringify(rounds), "utf-8").toString("base64")} -->\n${legacyEmbeddedMarker(noticeBlob)}`,
    );
    const out = join(tmpDir, "draft.json");
    const { stdout, exitCode } = await runCli(["seed-draft", "--prior", prior, "--out", out]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("prior-new");
    const context = JSON.parse(
      readFileSync(priorContextPath(out), "utf-8"),
    ) as typeof priorFindings & {
      scope_metastasis?: unknown;
    };
    expect(context.schema_version).toBe(DEFAULT_SCHEMA_VERSION);
    expect(context.scope_metastasis).toEqual({
      decision_prompt: expect.any(String) as string,
      recurring: [{ id: "recurring-a", consecutive_rounds: 3, start_round: 1 }],
    });
  });

  it("reports 'empty-had-prior' when a prior review comment exists but carries no decodable findings marker", async () => {
    const prior = writePrior("<!-- code-review -->\njust prose, no findings marker");
    const out = join(tmpDir, "draft.json");
    const { stdout, exitCode } = await runCli(["seed-draft", "--prior", prior, "--out", out]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("empty-had-prior");
    assertSentinelOnly(out);
    // No prior context to deliver.
    expect(existsSync(priorContextPath(out))).toBe(false);
  });

  it("writes the sentinel when --prior is the literal null gather stages on a first review", async () => {
    const prior = join(tmpDir, "prior_review.json");
    writeFileSync(prior, "null");
    const out = join(tmpDir, "draft.json");
    const { stdout, exitCode } = await runCli(["seed-draft", "--prior", prior, "--out", out]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("empty");
    assertSentinelOnly(out);
    expect(existsSync(priorContextPath(out))).toBe(false);
  });

  it("writes the sentinel (never crashes) when --prior is omitted entirely", async () => {
    const out = join(tmpDir, "draft.json");
    const { stdout, exitCode } = await runCli(["seed-draft", "--out", out]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("empty");
    assertSentinelOnly(out);
  });

  it("reports 'empty-had-prior' and writes the sentinel only when the prior findings don't validate against the current schema", async () => {
    const skillShaped = {
      schema_version: "0.4.0",
      summary: "x",
      verdict: "comment",
      findings: [{ file: "a", line: 1, summary: "s", failure_scenario: "f" }],
    };
    const prior = writePrior(legacyEmbeddedMarker(skillShaped));
    const out = join(tmpDir, "draft.json");
    const { stdout, exitCode } = await runCli(["seed-draft", "--prior", prior, "--out", out]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("empty-had-prior");
    assertSentinelOnly(out);
    expect(existsSync(priorContextPath(out))).toBe(false);
  });

  it("skips a prior that NEVER COMPLETED (an error-verdict notice) — re-review seeding must not pre-load a notice (issue #127 recovery-path 3)", async () => {
    const incompletePrior = {
      schema_version: "0.5.0",
      summary: "### ⚠️ Review did not complete",
      verdict: "error",
      findings: [],
    };
    const prior = writePrior(`<!-- code-review -->\n${legacyEmbeddedMarker(incompletePrior)}`);
    const out = join(tmpDir, "draft.json");
    const { stdout, exitCode } = await runCli(["seed-draft", "--prior", prior, "--out", out]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("empty-had-prior");
    assertSentinelOnly(out);
    // The error notice must not travel as re-review context either.
    expect(existsSync(priorContextPath(out))).toBe(false);
  });

  it("skips a prior that a CI-fix MECHANIC pass produced — the seed chain is route-aware (issue #127)", async () => {
    const mechanicFindings = {
      schema_version: "0.4.0",
      summary: "Fix the failing test",
      verdict: "comment",
      findings: [],
    };
    const prior = writePrior(
      `<!-- code-review -->\n<!-- reviewed-route: mechanic -->\n${legacyEmbeddedMarker(mechanicFindings)}`,
    );
    const out = join(tmpDir, "draft.json");
    const { stdout, exitCode } = await runCli(["seed-draft", "--prior", prior, "--out", out]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("empty-had-prior");
    assertSentinelOnly(out);
    expect(existsSync(priorContextPath(out))).toBe(false);
  });

  it("skips a pre-route-marker mechanic sticky too — no route marker and no round history means the shared predicate says 'not a full review' (issue #127 round-2)", async () => {
    const mechanicFindings = {
      schema_version: "0.4.0",
      summary: "Fix the failing test",
      verdict: "comment",
      findings: [],
    };
    const prior = writePrior(`<!-- code-review -->\n${legacyEmbeddedMarker(mechanicFindings)}`);
    const out = join(tmpDir, "draft.json");
    const { stdout, exitCode } = await runCli(["seed-draft", "--prior", prior, "--out", out]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("empty-had-prior");
    assertSentinelOnly(out);
    expect(existsSync(priorContextPath(out))).toBe(false);
  });

  it("does NOT seed from a no-route prior even with round history — a mechanic carries a full review's rounds forward, so the route marker is the only reliable signal (issue #127 round-2)", async () => {
    const prior = writePrior(
      `<!-- code-review -->\n${oneRoundMarker}\n${legacyEmbeddedMarker(priorFindings)}`,
    );
    const out = join(tmpDir, "draft.json");
    const { stdout, exitCode } = await runCli(["seed-draft", "--prior", prior, "--out", out]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("empty-had-prior");
    assertSentinelOnly(out);
    expect(existsSync(priorContextPath(out))).toBe(false);
  });

  it("still seeds from a prior whose route marker names the full review", async () => {
    const prior = writePrior(
      `<!-- code-review -->\n<!-- reviewed-route: full review -->\n${legacyEmbeddedMarker(priorFindings)}`,
    );
    const out = join(tmpDir, "draft.json");
    const { stdout, exitCode } = await runCli(["seed-draft", "--prior", prior, "--out", out]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("prior-new");
    expect(existsSync(priorContextPath(out))).toBe(true);
  });

  it("reports 'none' (still exits 0) when even the sentinel write fails — no seed, no marker to lose", async () => {
    const out = join(tmpDir, "missing-dir", "draft.json"); // parent does not exist
    const { stdout, exitCode, stderr } = await runCli(["seed-draft", "--out", out]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("none");
    expect(stderr).toContain("Warning");
  });

  it("degrades to the sentinel only and still exits 0 on a bad --schema-version (never fails the review step)", async () => {
    const prior = writePrior(`<!-- code-review -->\n${legacyEmbeddedMarker(priorFindings)}`);
    const out = join(tmpDir, "draft.json");
    const { stdout, exitCode } = await runCli([
      "seed-draft",
      "--prior",
      prior,
      "--out",
      out,
      "--schema-version",
      "9.9",
    ]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("empty-had-prior");
    assertSentinelOnly(out);
    expect(existsSync(priorContextPath(out))).toBe(false);
  });

  const shaA = "a".repeat(40);
  const shaB = "b".repeat(40);
  const priorWithSha = (sha: string): string =>
    writePrior(
      `<!-- code-review -->\n${FULL_REVIEW_MARKER}\n<!-- reviewed-sha: ${sha} -->\n${legacyEmbeddedMarker(priorFindings)}`,
    );

  it("reports 'prior-same' when --head-sha matches the prior review's reviewed-sha", async () => {
    const prior = priorWithSha(shaA);
    const out = join(tmpDir, "draft.json");
    const { stdout, exitCode } = await runCli([
      "seed-draft",
      "--prior",
      prior,
      "--out",
      out,
      "--head-sha",
      shaA,
    ]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("prior-same");
    assertSentinelOnly(out);
    // The prior findings are delivered out-of-band, exactly as on prior-new.
    expect(
      (JSON.parse(readFileSync(priorContextPath(out), "utf-8")) as typeof priorFindings).findings,
    ).toHaveLength(1);
  });

  it("reports 'prior-new' when --head-sha differs from the prior review's reviewed-sha", async () => {
    const prior = priorWithSha(shaA);
    const out = join(tmpDir, "draft.json");
    const { stdout, exitCode } = await runCli([
      "seed-draft",
      "--prior",
      prior,
      "--out",
      out,
      "--head-sha",
      shaB,
    ]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("prior-new");
  });

  it("reports 'prior-new' when the prior review has no reviewed-sha to compare, even with --head-sha", async () => {
    const prior = writePrior(
      `<!-- code-review -->\n${FULL_REVIEW_MARKER}\n${legacyEmbeddedMarker(priorFindings)}`,
    );
    const out = join(tmpDir, "draft.json");
    const { stdout, exitCode } = await runCli([
      "seed-draft",
      "--prior",
      prior,
      "--out",
      out,
      "--head-sha",
      shaA,
    ]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("prior-new");
  });
});

describe("cli — render defaults (bundled template + prices)", () => {
  it("renders using the bundled template and prices when both are omitted, warning about example prices", async () => {
    const { stdout, stderr, exitCode } = await runCli([
      "render",
      sampleFindingsPath,
      "--usage",
      sampleEnvelopePath,
      "--route",
      "full review",
    ]);
    expect(exitCode).toBeNull();
    expect(stdout).toContain("<!-- code-review -->");
    expect(stderr).toContain("no --prices given");
  });

  it("does not warn when --prices is explicitly given", async () => {
    const pricesPath = join(tmpDir, "prices.json");
    writeFileSync(
      pricesPath,
      JSON.stringify({
        _updated: "2026-07-03",
        _unit: "USD per 1M tokens",
        models: { "deepseek-v4-pro": { in: 0, out: 0, cache_read: 0, cache_write: 0 } },
      }),
    );
    const { stderr, exitCode } = await runCli([
      "render",
      sampleFindingsPath,
      "--usage",
      sampleEnvelopePath,
      "--prices",
      pricesPath,
      "--route",
      "full review",
    ]);
    expect(exitCode).toBeNull();
    expect(stderr).not.toContain("no --prices given");
  });
});

describe("cli — render --convergence-threshold (issue #133)", () => {
  const renderArgs = (threshold?: string): string[] => [
    "render",
    sampleFindingsPath,
    "--usage",
    sampleEnvelopePath,
    "--route",
    "full review",
    ...(threshold === undefined ? [] : ["--convergence-threshold", threshold]),
  ];

  it("renders the badge at the default threshold (sample scores 3.06) when the flag is omitted", async () => {
    const { stdout, exitCode } = await runCli(renderArgs());
    expect(exitCode).toBeNull();
    expect(stdout).toContain("**Convergence** 🔄 3.06 > 1 — iterating");
  });

  it("treats an empty value (an unset optional workflow input) as the default, not a hard failure", async () => {
    const { stdout, exitCode } = await runCli(renderArgs(""));
    expect(exitCode).toBeNull();
    expect(stdout).toContain("**Convergence** 🔄 3.06 > 1 — iterating");
  });

  it("applies a valid raised threshold", async () => {
    const { stdout, exitCode } = await runCli(renderArgs("5"));
    expect(exitCode).toBeNull();
    expect(stdout).toContain("**Convergence** 🏁 3.06 ≤ 5 — converged");
  });

  it("fails loudly on a malformed value rather than silently coercing a numeric prefix", async () => {
    const { stderr, exitCode } = await runCli(renderArgs("1,5"));
    expect(exitCode).toBe(1);
    expect(stderr).toContain("must be a non-negative number");
  });

  it("fails loudly on an astronomically large value that would parse to Infinity (a false 'converged')", async () => {
    const { stderr, exitCode } = await runCli(renderArgs("9".repeat(320)));
    expect(exitCode).toBe(1);
    expect(stderr).toContain("too large to be a meaningful tolerance");
  });
});

describe("cli — inline --nit-visibility-floor (issue #164)", () => {
  const inlineDiff = `diff --git a/src/foo.ts b/src/foo.ts
index abc..def 100644
--- a/src/foo.ts
+++ b/src/foo.ts
@@ -8,3 +8,5 @@
 line8
 line9
 line10
+added11
+added12
`;

  it("omits a below-floor nit from the payload (fixed-floor — no aside, which is post's surface)", async () => {
    const doc = {
      schema_version: "0.9.0",
      summary: "s",
      verdict: "comment",
      findings: [
        {
          path: "src/foo.ts",
          start_line: 10,
          end_line: 10,
          severity: "minor",
          id: "real-bug",
          title: "real-bug",
          description: "d",
          reasoning: "r",
          confidence: 0.8,
          likelihood: 1,
        },
        {
          path: "src/foo.ts",
          start_line: 11,
          end_line: 11,
          severity: "nit",
          id: "trivial-nit",
          title: "trivial-nit",
          description: "d",
          reasoning: "r",
          confidence: 0.5,
          likelihood: 0.4,
        },
      ],
    };
    const f = join(tmpDir, "inl-findings.json");
    const dfile = join(tmpDir, "inl.diff");
    writeFileSync(f, JSON.stringify(doc));
    writeFileSync(dfile, inlineDiff);
    const { stdout, exitCode } = await runCli([
      "inline",
      f,
      "--diff",
      dfile,
      "--nit-visibility-floor",
      "0.25",
    ]);
    expect(exitCode).toBeNull();
    expect(stdout).toContain("real-bug");
    expect(stdout).not.toContain("trivial-nit");
  });
});

describe("cli — render --nit-visibility-floor (issue #164)", () => {
  const args = (floor?: string, findingsPath = sampleFindingsPath): string[] => [
    "render",
    findingsPath,
    "--usage",
    sampleEnvelopePath,
    "--route",
    "full review",
    ...(floor === undefined ? [] : ["--nit-visibility-floor", floor]),
  ];

  it("treats an empty value (an unset optional workflow input) as the default, not a failure", async () => {
    const { exitCode } = await runCli(args(""));
    expect(exitCode).toBeNull();
  });

  it("accepts a valid in-range floor", async () => {
    const { exitCode } = await runCli(args("0.4"));
    expect(exitCode).toBeNull();
  });

  it("fails loudly on a value above 1 (a fat-fingered 25 for 0.25 would hide every nit)", async () => {
    const { stderr, exitCode } = await runCli(args("25"));
    expect(exitCode).toBe(1);
    expect(stderr).toContain("must be in [0, 1]");
  });

  it("fails loudly on a non-numeric value", async () => {
    const { stderr, exitCode } = await runCli(args("abc"));
    expect(exitCode).toBe(1);
    expect(stderr).toContain("must be a number in [0, 1]");
  });

  it("previews chrome only — validates the floor but renders no suppression aside (the split is post's job)", async () => {
    const doc = {
      schema_version: "0.9.0",
      summary: "s",
      verdict: "comment",
      findings: [
        {
          path: "src/a.ts",
          start_line: 1,
          end_line: 1,
          severity: "nit",
          id: "trivial-nit",
          title: "trivial-nit",
          description: "d",
          reasoning: "r",
          confidence: 0.5,
          likelihood: 0.4,
        },
      ],
    };
    const f = join(tmpDir, "nit-findings.json");
    writeFileSync(f, JSON.stringify(doc));
    const { stdout, exitCode } = await runCli(args("0.25", f));
    expect(exitCode).toBeNull();
    expect(stdout).not.toContain("below the visibility floor");
  });
});

describe("cli — check-scope (issue #139)", () => {
  it("prints the normalized language list for an empty-unset-safe single language", async () => {
    const { stdout, exitCode } = await runCli(["check-scope", "--scope", "C"]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("C");
  });

  it("normalizes separators and de-duplicates for the prompt splice", async () => {
    const { stdout, exitCode } = await runCli(["check-scope", "--scope", "c, c++, rust; C"]);
    expect(exitCode).toBeNull();
    expect(stdout.trim()).toBe("c c++ rust C");
  });

  it("prints nothing (exit 0) when the scope is empty — the reviewer then infers from the README", async () => {
    const { stdout, exitCode } = await runCli(["check-scope", "--scope", ""]);
    expect(exitCode).toBeNull();
    expect(stdout).toBe("");
  });

  it("fails loudly on a prompt-structure-breaking scope value rather than splicing it in", async () => {
    const { stderr, exitCode } = await runCli(["check-scope", "--scope", "C\nC++"]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("check-scope");
    expect(stderr).toContain("corrupt the review prompt");
  });
});

describe("cli — render posted-at line (issue #28)", () => {
  it("renders '**Reviewed** `<short-sha>` at <UTC timestamp>' computed at the IO boundary", async () => {
    const { stdout, exitCode } = await runCli([
      "render",
      sampleFindingsPath,
      "--usage",
      sampleEnvelopePath,
      "--route",
      "full review",
      "--reviewed-sha",
      "abc123def456",
    ]);
    expect(exitCode).toBeNull();
    expect(stdout).toMatch(/\*\*Reviewed\*\* `abc123d` at \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/);
  });
});

describe("cli — render --effort", () => {
  it("renders the passed effort in the route line", async () => {
    const { stdout, exitCode } = await runCli([
      "render",
      sampleFindingsPath,
      "--usage",
      sampleEnvelopePath,
      "--route",
      "mechanic",
      "--effort",
      "low",
    ]);
    expect(exitCode).toBeNull();
    expect(stdout).toContain("**effort:** low");
  });

  it("omits the effort segment when not passed", async () => {
    const { stdout, exitCode } = await runCli([
      "render",
      sampleFindingsPath,
      "--usage",
      sampleEnvelopePath,
      "--route",
      "full review",
    ]);
    expect(exitCode).toBeNull();
    expect(stdout).not.toContain("effort:");
  });
});

describe("cli — render --test-report (REQ-CO-9)", () => {
  it("threads a test report file through to the rendered test panel", async () => {
    const testReportPath = join(tmpDir, "test-report.json");
    writeFileSync(
      testReportPath,
      JSON.stringify({ passed: 8, failed: 1, total: 9, failures: [{ name: "test_x" }] }),
    );
    const { stdout, exitCode } = await runCli([
      "render",
      sampleFindingsPath,
      "--usage",
      sampleEnvelopePath,
      "--route",
      "full review",
      "--test-report",
      testReportPath,
    ]);
    expect(exitCode).toBeNull();
    expect(stdout).toContain("Test results");
    expect(stdout).toContain("8 passed, 1 failed");
    expect(stdout).toContain("test_x");
  });

  it("exits 1 with a clear message when --test-report does not match the expected shape", async () => {
    const testReportPath = join(tmpDir, "bad-test-report.json");
    writeFileSync(testReportPath, JSON.stringify({ nonsense: true }));
    const { stderr, exitCode } = await runCli([
      "render",
      sampleFindingsPath,
      "--usage",
      sampleEnvelopePath,
      "--route",
      "full review",
      "--test-report",
      testReportPath,
    ]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("test report");
  });
});

describe("cli — sandbox-config derived-host validation (issue #129)", () => {
  it("emits the jail config silently for a well-known provider host", async () => {
    const { stdout, stderr, exitCode } = await runCli([
      "sandbox-config",
      "--api-base-url",
      "https://api.deepseek.com/anthropic",
    ]);
    expect(exitCode).toBeNull();
    expect(stderr).not.toContain("::warning::");
    const config = JSON.parse(stdout) as { network: { allowedDomains: string[] } };
    expect(config.network.allowedDomains).toContain("api.deepseek.com");
  });

  it("--allow-unix-sockets opens the jail's Unix sockets with /run masked", async () => {
    const { stdout, exitCode } = await runCli([
      "sandbox-config",
      "--api-base-url",
      "https://api.deepseek.com/anthropic",
      "--allow-unix-sockets",
    ]);
    expect(exitCode).toBeNull();
    const config = JSON.parse(stdout) as {
      network: { allowAllUnixSockets?: boolean };
      filesystem: { denyRead: string[] };
    };
    expect(config.network.allowAllUnixSockets).toBe(true);
    expect(config.filesystem.denyRead).toEqual(["/var/log", "/run/log", "/run"]);
  });

  it("warns loudly but still emits config for an unknown-provider host (fail-open is at least visible)", async () => {
    const { stdout, stderr, exitCode } = await runCli([
      "sandbox-config",
      "--api-base-url",
      "https://api.mistake.example/v1",
    ]);
    expect(exitCode).toBeNull();
    expect(stderr).toContain("::warning::");
    expect(stderr).toContain("not a well-known or declared host");
    const config = JSON.parse(stdout) as { network: { allowedDomains: string[] } };
    expect(config.network.allowedDomains).toContain("api.mistake.example");
  });

  it("fails closed under --strict-host when the derived host is unknown", async () => {
    const { stderr, exitCode } = await runCli([
      "sandbox-config",
      "--api-base-url",
      "https://api.mistake.example/v1",
      "--strict-host",
    ]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("not a well-known or declared host");
  });

  it("accepts a consumer-declared host silently, even under --strict-host (the release wiring)", async () => {
    const { stderr, exitCode } = await runCli([
      "sandbox-config",
      "--api-base-url",
      "https://api.openai.com/v1",
      "--known-model-host",
      "api.openai.com",
      "--strict-host",
    ]);
    expect(exitCode).toBeNull();
    expect(stderr).not.toContain("::warning::");
  });

  it("still fails a typo of a declared host under --strict-host (exact match, not fuzzy)", async () => {
    const { exitCode } = await runCli([
      "sandbox-config",
      "--api-base-url",
      "https://api.openai.cm/v1",
      "--known-model-host",
      "api.openai.com",
      "--strict-host",
    ]);
    expect(exitCode).toBe(1);
  });

  it("treats a model host declared via --extra as known too (the documented self-hosted case) (#137 review)", async () => {
    const { stdout, stderr, exitCode } = await runCli([
      "sandbox-config",
      "--api-base-url",
      "https://models.internal.example/v1",
      "--extra",
      "models.internal.example pypi.org:443",
      "--strict-host",
    ]);
    expect(exitCode).toBeNull();
    expect(stderr).not.toContain("::warning::");
    expect(stdout).toMatch(/"allowedDomains": \[\s*"models.internal.example",\s*"pypi.org"\s*\]/);
  });

  it("emits the unknown-host failure as a ::error:: annotation under --strict-host (#137 review)", async () => {
    const { stderr, exitCode } = await runCli([
      "sandbox-config",
      "--api-base-url",
      "https://api.mistake.example/v1",
      "--strict-host",
    ]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("::error::");
  });
});

describe("cli — sandbox-config refuses what the jail cannot use", () => {
  const errorOf = async (...args: readonly string[]): Promise<string> => {
    const { stdout, stderr, exitCode } = await runCli(["sandbox-config", ...args]);
    expect(exitCode).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toMatch(/^::error::[^\n]*\n$/);
    return stderr;
  };

  it("names every refused extra host in one error, ahead of an unknown model host", async () => {
    const url = ["--api-base-url", "https://api.mistake.example", "--strict-host"];
    const stderr = await errorOf(...url, "--extra", "pypi.org, a.org https://z.org\u200b");
    expect(stderr).toContain('"pypi.org,", "https://z.org\\u{200b}"');
  });

  it("names the api_base_url whose host the jail would not load", async () => {
    const stderr = await errorOf("--api-base-url", "http://gateway:8080/\u00a0");
    expect(stderr).toContain('api_base_url "http://gateway:8080/\\u{a0}"');
  });

  it.each([
    ["--extra", ["a.org", "--extra", "b.org"]],
    ["--known-model-host", ["a.org", "--known-model-host=b.org"]],
    ["--api-base-url", ["https://api.deepseek.com"]],
    ["--allow-unix-sockets", ["--allow-unix-sockets"]],
    ["--strict-host", ["--no-strict-host"]],
  ])("names the repeated flag %s, followed by %j", async (flag, rest) => {
    const url = ["--api-base-url", "https://api.anthropic.com"];
    expect(await errorOf(...url, flag, ...rest)).toContain(`: ${flag} given`);
  });

  it.each([
    [["--extra", "- pypi.org"], "- pypi.org"],
    [["--extra", "--strict-host", "--strict-host"], "--strict-host"],
    [["--known-model-host", "--allow-unix-sockets"], "--allow-unix-sockets"],
    [["--out", "-"], "-"],
    [["--extra", "a.org", "b.org"], "b.org"],
    [["--extra", "a.org", "-pypi.org"], "-pypi.org"],
    [["-extra", "a.org"], "-extra"],
    [["-no-strict-host"], "-no-strict-host"],
    [["---strict-host"], "---strict-host"],
    [["--=x"], "--=x"],
    [["--strict-host", "007"], "7"],
    [["--allow-unix-sockets=no"], "no"],
    [["--allow-unix-sockets="], "--allow-unix-sockets="],
    [["--strict-host", ""], "0"],
    [["--strictHost", "0"], "--strictHost"],
    [["--knownModelHost", "a.org"], "--knownModelHost"],
    [["--allowUnixSockets=true"], "--allowUnixSockets=true"],
    [["--no-extra=a.org"], "--no-extra=a.org"],
  ])("quotes the argument that %j would lose", async (rest, lost) => {
    const stderr = await errorOf("--api-base-url", "https://api.anthropic.com", ...rest);
    expect(stderr).toContain(`argument(s) ${JSON.stringify(lost)} `);
  });

  it("takes a newer workflow's unknown flag, an empty argument and a boolean's value", async () => {
    const url = ["", "--extra=", "--api-base-url=https://api.anthropic.com", "--newFlag", "value"];
    const { exitCode } = await runCli(["sandbox-config", ...url, "--allow-unix-sockets", "true"]);
    expect(exitCode).toBeNull();
  });
});

describe("cli — notice --sandbox-config (issue #97)", () => {
  const parseSummary = (stdout: string): string =>
    (JSON.parse(stdout) as { findings: { summary: string } }).findings.summary;

  const writeSandbox = (hosts: readonly string[]): string => {
    const p = join(tmpDir, "sandbox.json");
    writeFileSync(p, JSON.stringify({ network: { allowedDomains: hosts, deniedDomains: [] } }));
    return p;
  };

  it("names the agent allowlist on no-output when the sandbox config is present", async () => {
    const { stdout, stderr, exitCode } = await runCli([
      "notice",
      "no-output",
      "--sandbox-config",
      writeSandbox(["api.deepseek.com", "pypi.org"]),
    ]);
    expect(exitCode).toBeNull();
    expect(parseSummary(stdout)).toContain("`api.deepseek.com`");
    expect(stderr).toBe("");
  });

  it("stays silent and omits the allowlist when the config file is missing (normal early failure)", async () => {
    const { stdout, stderr, exitCode } = await runCli([
      "notice",
      "no-output",
      "--sandbox-config",
      join(tmpDir, "does-not-exist.json"),
    ]);
    expect(exitCode).toBeNull();
    expect(parseSummary(stdout)).not.toContain("egress is jailed");
    expect(stderr).toBe("");
  });

  it("warns (but does not crash) when the config is present but malformed — the diagnostic case", async () => {
    const bad = join(tmpDir, "sandbox.json");
    writeFileSync(bad, "{ not json");
    const { stdout, stderr, exitCode } = await runCli([
      "notice",
      "no-output",
      "--sandbox-config",
      bad,
    ]);
    expect(exitCode).toBeNull();
    expect(parseSummary(stdout)).not.toContain("egress is jailed");
    expect(stderr).toContain("not valid JSON");
  });

  it("does not even read --sandbox-config for kinds that never name the allowlist", async () => {
    // A malformed file would warn IF the handler read it — a valid file could not tell a read-then-drop
    // regression from a correct skip, so use a malformed one and assert the read never happened.
    const bad = join(tmpDir, "sandbox.json");
    writeFileSync(bad, "{ not json");
    const { stdout, stderr } = await runCli(["notice", "setup-failed", "--sandbox-config", bad]);
    expect(parseSummary(stdout)).not.toContain("egress is jailed");
    expect(stderr).toBe("");
  });
});

describe("parse-command — a head it cannot resolve fails the gate, never a quiet skip", () => {
  it("annotates an error, still writes should_run=false, and exits non-zero", async () => {
    const bin = mkdtempSync(join(tmpdir(), "fake-gh-"));
    writeFileSync(join(bin, "gh"), "#!/bin/sh\necho 'HTTP 502: Bad Gateway' >&2\nexit 1\n", {
      mode: 0o755,
    });
    const path = process.env["PATH"];
    process.env["PATH"] = `${bin}:${path ?? ""}`;
    try {
      const out = await runCli([
        "parse-command",
        "--repo",
        "owner/repo",
        "--pr",
        "42",
        "--comment-body",
        "/code-review look closely",
      ]);
      expect(out.stderr).toMatch(/^::error::code-review parse-command: could not resolve PR #42/m);
      expect(out.stdout).toBe("should_run=false\n");
      expect(process.exitCode).toBe(1);
    } finally {
      process.env["PATH"] = path;
      process.exitCode = undefined;
      rmSync(bin, { recursive: true, force: true });
    }
  });
});

describe("GITHUB_RUN_ATTEMPT tells a re-run from a run that a newer completed review took over", () => {
  const headSha = "a".repeat(40);
  const runUrl = "https://github.com/o/r/actions/runs/123";

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const written = async (command: readonly string[], attempt: string | undefined) => {
    const answers = {
      checks: jsonLines([doneCheck(2, "124", "neutral"), openCheck(1, "123")]),
      pulls: jsonLines([{ number: 42, state: "open", headRef: "f", headSha }]),
      comments: jsonLines([
        {
          id: 9,
          user: "github-actions[bot]",
          created_at: "2026-09-01T00:00:00Z",
          html_url: "https://github.com/o/r/pull/42#issuecomment-9",
          body: `<!-- code-review -->\n\nCode review in progress ${runUrl}`,
        },
      ]),
    };
    Object.entries(answers).forEach(([name, answer]) => {
      writeFileSync(join(tmpDir, name), answer);
    });
    writeFileSync(
      join(tmpDir, "gh"),
      `#!/bin/sh
cd "${tmpDir}"
case "$*" in
  *--input*) cat > written; echo '{}' ;;
  *check-runs*) cat checks ;;
  */pulls*) cat pulls ;;
  */comments*) cat comments ;;
esac
`,
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${tmpDir}:${process.env["PATH"] ?? ""}`);
    vi.stubEnv("GITHUB_RUN_ATTEMPT", attempt);
    await runCli([...command, "--repo", "o/r", "--head-sha", headSha, "--run-url", runUrl]);
    return readFileSync(join(tmpDir, "written"), "utf-8");
  };

  it.each([
    ["2", "Code review did not complete", "failure"],
    ["1", "Code review superseded", "cancelled"],
    [undefined, "Code review superseded", "cancelled"],
    ["", "Code review superseded", "cancelled"],
    ["second", "Code review superseded", "cancelled"],
  ])("attempt %j writes %j and settles %j", async (attempt, title, conclusion) => {
    expect(await written(["report-incomplete"], attempt)).toContain(title);
    expect(JSON.parse(await written(["check-run", "failure"], attempt))).toMatchObject({
      conclusion,
      output: { title },
    });
  });
});

describe("the entry point", () => {
  it("logs an uncaught error whole and exits 1, and the error's text starts no workflow command", () => {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "src/index.ts",
        "inline",
        sampleFindingsPath,
        "--diff",
        join(tmpDir, "absent\n::error::forged ##[error]forged"),
      ],
      {
        cwd: repoRoot,
        env: { ...process.env, VITEST: "", TSX_DISABLE_CACHE: "1" },
        encoding: "utf-8",
      },
    );
    expect(status).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toMatch(
      /^Error: ENOENT: .*absent\n: :error::forged ## \[error\]forged'\n +at /m,
    );
    expect(stderr).not.toMatch(/^\s*::|##\[/m);
  });
});
