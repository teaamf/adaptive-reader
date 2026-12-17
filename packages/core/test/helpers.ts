import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";
import { type CanonicalDocument, type HtmlParser, ingestHtml } from "../src/index.js";

export const parseHtml: HtmlParser = (html) => {
  const win = new Window();
  return new win.DOMParser().parseFromString(html, "text/html") as unknown as Document;
};

export function fixtureBytes(name: string): Uint8Array {
  return new Uint8Array(readFileSync(fileURLToPath(new URL(`../../../fixtures/${name}`, import.meta.url))));
}

export function fixture(name: string): string {
  return new TextDecoder().decode(fixtureBytes(name));
}

export async function ingestFixture(name: string): Promise<CanonicalDocument> {
  return ingestHtml({ docId: "fixture-multilingual", href: name, source: fixtureBytes(name), parse: parseHtml });
}

export function cpOffsetOf(doc: CanonicalDocument, needle: string, occurrence = 0): number {
  let u = -1;
  for (let i = 0; i <= occurrence; i++) {
    u = doc.text.indexOf(needle, u + 1);
    if (u < 0) throw new Error(`"${needle}" occurrence ${occurrence} not found`);
  }
  return Array.from(doc.text.slice(0, u)).length;
}
