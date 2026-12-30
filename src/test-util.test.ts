import { describe, expect, it } from "vitest";
import { parseWorkflow, readRepoFile } from "./test-util.js";

describe("parseWorkflow", () => {
  it("keeps an empty job by its name, an empty step at its position, and every key of a step", () => {
    const text =
      "jobs:\n  empty:\n  none: { steps: }\n  full: { steps: [{ run: a, shell: sh }, null] }";
    expect(parseWorkflow("w.yaml", text).jobs).toEqual({
      empty: { steps: [] },
      none: { steps: [] },
      full: { steps: [{ run: "a", shell: "sh" }, {}] },
    });
  });

  it.each([
    ["", "w.yaml: a workflow cannot be null"],
    ["on: push", "w.yaml: jobs cannot be undefined"],
    ["jobs:", "w.yaml: jobs cannot be null"],
    ["jobs: {}", "w.yaml has no jobs"],
    [`jobs: [${"b".repeat(60)}]`, /^w\.yaml: jobs cannot be .{60}$/],
    ["jobs: { a: b }", "w.yaml: jobs.a cannot be 'b'"],
    ["jobs: { a: , a: }", "w.yaml: "],
    ["jobs: { a: *x }", "w.yaml: "],
    ["jobs: { a: { steps: { run: b } } }", "w.yaml: jobs.a.steps cannot be"],
    ["jobs: { a: { steps: [b] } }", "w.yaml: jobs.a.steps.0 cannot be 'b'"],
    ["jobs: { a: { steps: [{ run: }] } }", "w.yaml: jobs.a.steps.0.run cannot be null"],
    ["jobs: &j { a: { steps: *j } }", "w.yaml: jobs.a.steps cannot be"],
    ["jobs: { a: { concurrency: {} } }", "w.yaml: jobs.a.concurrency.group cannot be undefined"],
  ])("refuses %j, and names the file and the fault", (text, fault) => {
    expect(() => parseWorkflow("w.yaml", text)).toThrow(fault);
  });

  it("names only the job, the step and the key of a fault in a real workflow", () => {
    const text = readRepoFile(".github/workflows/review-reusable.yaml");
    expect(() => parseWorkflow("w.yaml", text.replace(/- name: .*/, "- name: true"))).toThrow(
      /^w\.yaml: jobs\.\w+\.steps\.\d+\.name cannot be true$/,
    );
  });
});
