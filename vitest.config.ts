import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    setupFiles: ["src/test-setup.ts"],
    env: { TMPDIR: process.env["TMPDIR"] ?? (existsSync("/dev/shm") ? "/dev/shm" : tmpdir()) },
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
