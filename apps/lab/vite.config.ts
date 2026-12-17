import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { notices } from "./notices";

const repo = fileURLToPath(new URL("../..", import.meta.url));

export default defineConfig({
  plugins: [react(), notices()],
  // Fixtures and configuration files live at the repository root.
  server: { host: "127.0.0.1", port: 5179, strictPort: true, fs: { allow: [repo] } },
});
