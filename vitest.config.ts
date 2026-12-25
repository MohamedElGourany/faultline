import { defineConfig } from "vitest/config";

// Some tests start processes, which takes a while on a busy machine.
export default defineConfig({ test: { include: ["test/**/*.test.ts"], testTimeout: 30_000, hookTimeout: 60_000, execArgv: ["--disable-warning=ExperimentalWarning"] } });
