import { defineConfig, devices } from "@playwright/test";

const PORT = Number(process.env.E2E_PORT ?? 5189);

export default defineConfig({
  testDir: "./e2e",
  globalSetup: "./e2e/verify-lock.setup.ts",
  fullyParallel: true,
  retries: 0,
  reporter: [["list"]],
  // O31 §5: the tests start and own their server, on a port of their own (E2E_PORT, default 5189), and never reuse one
  // already listening: an already-running dev server (5179) can neither be taken over nor stop under a run.
  // A busy port makes the run fail at start instead.
  use: { baseURL: `http://127.0.0.1:${PORT}`, viewport: { width: 1000, height: 700 } },
  webServer: { command: `npx vite --host 127.0.0.1 --port ${PORT} --strictPort`, url: `http://127.0.0.1:${PORT}`, reuseExistingServer: false, timeout: 60_000 },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1000, height: 700 } } },
    { name: "firefox", use: { ...devices["Desktop Firefox"], viewport: { width: 1000, height: 700 } } },
    { name: "webkit", use: { ...devices["Desktop Safari"], viewport: { width: 1000, height: 700 } } },
  ],
});
