// R3.1b (r3-spec 07 §9; O23 §3D): controlled performance benchmarks, separate from the functional suites.
// Run alone: `npx playwright test -c playwright.bench.config.ts --project=chromium` (workers = 1, no retries).
// A stress run is the same spec with BENCH_MODE=stress and more workers; it is labelled as such and asserts only the functional checks, never the latency requirements.
import { defineConfig, devices } from "@playwright/test";

const stress = process.env.BENCH_MODE === "stress";
export default defineConfig({
  testDir: "./bench",
  testMatch: "**/*.bench.ts",
  fullyParallel: stress,
  workers: stress ? Number(process.env.BENCH_WORKERS ?? 4) : 1,
  retries: 0,
  timeout: 300_000,
  reporter: [["list"]],
  use: { baseURL: "http://127.0.0.1:5179", viewport: { width: 1000, height: 700 } },
  webServer: { command: "npm run dev", url: "http://127.0.0.1:5179", reuseExistingServer: true, timeout: 60_000 },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1000, height: 700 } } },
    { name: "webkit", use: { ...devices["Desktop Safari"], viewport: { width: 1000, height: 700 } } },
  ],
});
