import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "e2e",
  timeout: 45_000,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  use: { ...devices["Desktop Chrome"] },
});
