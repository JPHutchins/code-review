import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { readRepoFile } from "./test-util.js";

// Every command that the scripts name, and an empty PATH, so that none reaches the network or waits.
const STUBS = `
PATH=/nonexistent
curl() { echo "\${!#}" >&2; [ "\${!#}" != "$ODD" ] || return "$CODE"; return 7; }
`;

const { steps } = (
  parseYaml(readRepoFile(".github/workflows/review-reusable.yaml")) as {
    jobs: { announce: { steps: readonly { name?: string; run?: string }[] } };
  }
).jobs.announce;

const runStep = (name: string, env: Readonly<Record<string, string>>) => {
  const script = steps.find((step) => step.name?.startsWith(name))?.run ?? "exit 99";
  const { status, stdout, stderr } = spawnSync("bash", ["-e", "-c", STUBS + script], {
    env: { PATH: process.env["PATH"], ...env },
    encoding: "utf-8",
  });
  return { status, stdout, calls: stderr.trimEnd().split("\n") };
};

describe("the egress canary", () => {
  const TARGETS =
    "http://1.1.1.1 http://185.199.108.153 https://example.com https://example.org".split(" ");

  it.each(TARGETS)("fails when %s answers, and names it", (target) => {
    const { status, stdout } = runStep("Egress canary", { ODD: target, CODE: "0" });
    expect(status).toBe(1);
    expect(stdout).toMatch(/^::error::/);
    expect(stdout).toContain(target);
  });

  it.each([
    { code: "6", warnings: 0 },
    { code: "7", warnings: 0 },
    { code: "28", warnings: 1 },
    { code: "56", warnings: 1 },
  ])("tries every target, and gives $warnings warnings on code $code", ({ code, warnings }) => {
    const { stdout, ...rest } = runStep("Egress canary", { ODD: TARGETS[1]!, CODE: code });
    expect(rest).toEqual({ status: 0, calls: TARGETS });
    expect(stdout.match(/^::.*/gm) ?? []).toHaveLength(warnings);
    expect(
      stdout.includes(`::warning::egress canary got curl exit code ${code} from ${TARGETS[1]!}`),
    ).toBe(warnings > 0);
  });
});
