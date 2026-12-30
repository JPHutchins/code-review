import { setImmediate } from "node:timers/promises";
import { afterEach } from "vitest";

// `post` appends its rendered review to $GITHUB_STEP_SUMMARY, and most of the suite drives the full
// post() flow. Under this repo's own Actions CI that variable is a real file, so without this the
// test step's job summary collects a rendered review — blob and all — for every such test, and can
// reach GitHub's step-summary size cap. Tests that are ABOUT the summary set it to a temp path
// themselves and restore it afterwards.
delete process.env["GITHUB_STEP_SUMMARY"];

// `post` appends its posted signal to $GITHUB_OUTPUT — under Actions CI that is the real step-output
// file, so tests driving post() would write duplicate posted keys into the vitest step's outputs.
// Tests that are ABOUT the signal set it to a temp path themselves and restore it afterwards.
delete process.env["GITHUB_OUTPUT"];

afterEach(() => setImmediate());
