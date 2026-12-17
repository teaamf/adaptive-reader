# Test corpus

| Source | Purpose | Location |
|---|---|---|
| Custom multilingual fixture | Deterministic acceptance tests (A1–A3 and later) | `multilingual/rev1.html`, `multilingual/rev2.html` |
| *Alice's Adventures in Wonderland*, Project Gutenberg #11 | Realistic reading behaviour | bundled in `corpus/` (see `corpus/README.md`) |
| W3C/IDPF EPUB 3 samples | Future EPUB compatibility | not yet downloaded |
| Unicode Consortium break and normalization test data | Supplements our fixtures | not yet downloaded |

## Multilingual fixture: known revision differences

`rev2.html` differs from `rev1.html` in exactly these ways:

| Element | Change | Expected locator result for a highlight inside it |
|---|---|---|
| `#p-inserted` | Inserted before `#p-intro` | — (shifts all later offsets) |
| `#p-intro` | Unchanged | `relocated` (same text, new offset) |
| `#p-repeat-a` | Deleted | — |
| `#p-repeat-b` (highlight made in rev 1) | Unchanged, but now first of two identical copies | `ambiguous` |
| `#p-fr` | Source changed from NFD entities to precomposed characters | `relocated`; canonical text identical |
| `#p-delete-me` | Deleted | `orphaned` |
| `#p-edit-me` | "wooden" → "painted" | `relocated` (fuzzy) — or `orphaned` if the match falls below threshold |

Everything else is unchanged. Edge cases covered: repeated identical passages; Portuguese and French accents in both NFC and NFD source; stacked combining marks; ZWJ family emoji, skin-tone modifier and regional-indicator flag; Arabic RTL with embedded LTR word and number; nested inline elements; soft hyphen, non-breaking space, tabs, newlines and `<br>`; a long paragraph and sentence; a footnote with internal links carrying DPUB-ARIA roles (`doc-noteref`, `doc-footnote`, `doc-backlink`); excluded `<script>`, `<style>` and `[hidden]` content.

## Golden v3 evidence (`golden-v3/`, R3.1a)

Synthetic sessions captured on 2026-12-08 from the code at `f9b988c`, before any R3 behavioural change (O20 §10; r3-spec 06 §1). Each file holds a v3 journal, the effective configurations it used (keyed by effective hash), any computed page layer, and the expected final state. The content is the multilingual fixture; no personal reading data is involved. `SHA256SUMS` pins every file, and `packages/core/test/r31a-golden-v3.test.ts` checks the hashes, replays every journal, and compares the first timed units with hand-calculated durations. S3 and S4 preserve the historical incorrect timing (focus differs from step) exactly as it was recorded. They are not corrected. Re-capturing is not allowed once R3 changes behaviour.

Since O22 (2026-12-09), verification and capture are separate files. `r31a-golden-v3.test.ts` verifies from stored historical evidence only: the document and stored layers of `history-v3/h1-timed-rsvp/`, whose layer hashes must equal those each golden journal recorded. It resolves no presets and re-segments nothing. `r31a-golden-v3-capture.test.ts` holds the capture code and runs only with `GOLDEN_WRITE=1`. The 14 fixtures are unchanged.

## Historical v3 session exports (`history-v3/`, R3.1a, O22 §1)

These are four complete synthetic session exports, captured on 2026-12-09 by driving the **baseline lab at `f9b988c`** in Chromium on a fake clock (`tools/history/capture-baseline.mjs`: `git archive` of the base commit into a temp sandbox, served on a dedicated 127.0.0.1 port). The scenarios are:

- `h1-timed-rsvp`: timed progression;
- `h2-configuration-changes`: a speed change and mode switches;
- `h3-computed-pages`: page navigation over a computed page layer, with a relayout;
- `h4-freeze`: a page-lifecycle freeze and resume.

Each scenario folder holds the baseline's own export files (`manifest.json`, `journal.jsonl`, `observations.jsonl`, from `window.__lab.exports()`). It also holds the canonical document, the stored and computed layers, and `scenario.json`, which lists the steps that were driven. `requested-sources/` holds the baseline's configuration source documents, which are the requested side. `provenance.json` records the base commit and tree, the sandbox content identity, tool versions and the server log. `SHA256SUMS` pins every file.

`packages/core/test/r31a-history-v3.test.ts` imports each export through the real path: `validateExport`, then `replayContext` over the stored document and layers, then `replayJournal` with `manifestModes`. `manifestModes` uses the frozen v1 conversion. The fixture document is synthetic, and no personal reading data is involved. These files are captured once: the tool refuses to overwrite them.
