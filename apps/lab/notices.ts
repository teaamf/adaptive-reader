// Copies the distribution's licence files into every build output (web app, offline app and the Android wrapper's
// assets), so the notices travel with the distributed artifact and not only with the source. Only a distribution
// that has a NOTICE file at the repository root gets them; a build without one is unchanged.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const files: Array<[from: string, to: string]> = [["LICENSE", "LICENSE.txt"], ["NOTICE", "NOTICE.txt"], ["corpus/README.md", "CORPUS-README.md"]];

export function notices(): Plugin {
  return {
    name: "reader-notices",
    apply: "build",
    generateBundle() {
      if (!existsSync(repo + "NOTICE")) return;
      for (const [from, to] of files) {
        if (existsSync(repo + from)) this.emitFile({ type: "asset", fileName: to, source: readFileSync(repo + from) });
      }
    },
  };
}
