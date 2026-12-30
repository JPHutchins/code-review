import { describe, expect, it, vi } from "vitest";
import { annotate, logLine, logLines } from "./log.js";

const writtenBy = (log: () => void): string => {
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    log();
    return stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
  } finally {
    stderr.mockRestore();
  }
};

describe("logLine", () => {
  it.each([
    ["LF", "rejected (HTTP 422\n::error::forged)", "rejected (HTTP 422 ::error::forged)\n"],
    ["CR", "rejected (HTTP 422\r::error::forged)", "rejected (HTTP 422 ::error::forged)\n"],
    ["CRLF", "rejected (HTTP 422\r\n::error::forged)", "rejected (HTTP 422 ::error::forged)\n"],
  ])("keeps text with a %s on its one line", (_name, message, line) => {
    expect(
      writtenBy(() => {
        logLine(message);
      }),
    ).toBe(line);
  });

  it.each([
    ["::error::forged", ": :error::forged\n"],
    ["  \t::error::forged", "  \t: :error::forged\n"],
    ["\n::error::forged", " : :error::forged\n"],
    ["\u0085::error::forged", "\u0085: :error::forged\n"],
    [":::error::forged", ": ::error::forged\n"],
  ])(
    "breaks a :: that the runner, which trims a line first, would find at its start: %j",
    (message, line) => {
      expect(
        writtenBy(() => {
          logLine(message);
        }),
      ).toBe(line);
    },
  );

  it("breaks ##[ wherever it stands, since the runner searches the whole line for it", () => {
    expect(
      writtenBy(() => {
        logLine("workflows seen: a ##[stop-commands]token, ###[error]b, ##[##[error]c");
      }),
    ).toBe("workflows seen: a ## [stop-commands]token, ### [error]b, ## [## [error]c\n");
  });

  it("leaves a :: inside the line and a lone leading colon as they are", () => {
    expect(
      writtenBy(() => {
        logLine("std::fs failed");
        logLine(": note");
      }),
    ).toBe("std::fs failed\n: note\n");
  });
});

describe("logLines", () => {
  it("keeps the text's own line breaks and breaks a command on any of its lines", () => {
    expect(
      writtenBy(() => {
        logLines("Error: HTTP 422\r\n::error::forged\r##[error]forged\n\n    at post");
      }),
    ).toBe("Error: HTTP 422\n: :error::forged\n## [error]forged\n\n    at post\n");
  });
});

describe("annotate", () => {
  it.each(["error", "warning"] as const)("writes one %s command, on one line", (level) => {
    expect(
      writtenBy(() => {
        annotate(level, "HTTP 422\r\n::error::forged");
      }),
    ).toBe(`::${level}::HTTP 422 ::error::forged\n`);
  });

  it("breaks ##[ too, which the runner searches for when it cannot parse the :: command", () => {
    expect(
      writtenBy(() => {
        annotate("warning", "\u0301 ##[stop-commands]token");
      }),
    ).toBe("::warning::\u0301 ## [stop-commands]token\n");
  });
});
