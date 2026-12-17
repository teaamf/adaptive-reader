// M4 checklist 1 (static half): the renderer never branches on a reading mode's name.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const src = fileURLToPath(new URL("../src/", import.meta.url));
const modeIds = readdirSync(fileURLToPath(new URL("../../../configurations/modes/", import.meta.url))).map((f) => f.replace(/\.json$/, ""));

it.each(readdirSync(src))("%s mentions no mode id", (file) => {
  const code = readFileSync(src + file, "utf8");
  for (const id of modeIds) expect(code.includes(`"${id}"`) || code.includes(`'${id}'`), `${file} names mode "${id}"`).toBe(false);
});
