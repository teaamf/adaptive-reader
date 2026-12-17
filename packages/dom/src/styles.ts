import { THEMES, themeVars } from "./theme.js";

/** Base CSS for the DOM reader. Colour tokens are CSS variables so themes and emphasis share them. */
export const READER_CSS = `
.rf-host {
  ${themeVars(THEMES.light)}
  position: relative; overflow: hidden; overflow: clip; outline: none; /* clip: not a scroll container (F-AUD-1) */
  /* Horizontal swipes reach the input adapter instead of starting a browser pan, which would cancel the pointer (AC-8). */
  touch-action: pan-y pinch-zoom;
  background: var(--rf-paper); color: var(--rf-ink);
  font-family: var(--rf-font-family, system-ui); font-size: var(--rf-font-size, 18px);
  line-height: var(--rf-line-height, 1.5); letter-spacing: var(--rf-letter-spacing, 0);
  word-spacing: var(--rf-word-spacing, 0);
}
@media (prefers-color-scheme: dark) {
  .rf-host { ${themeVars(THEMES.dark)} }
}
.rf-text p { margin: 0 auto 0.9em; max-width: var(--rf-max-line, 66ch); overflow-wrap: anywhere; }
.rf-link { color: var(--rf-accent); }
.rf-text [data-block=heading] { font-weight: 650; font-size: 1.15em; margin-top: 1.2em; max-width: calc(var(--rf-max-line, 66ch) / 1.15); }
.rf-text [data-block=quote] { margin-left: 2em; margin-right: 2em; }
.rf-text [data-block=caption], .rf-text [data-block=note] { font-size: 0.9em; }
.rf-text [data-block=preformatted] { white-space: pre-wrap; font-family: ui-monospace, monospace; font-size: 0.9em; }
.rf-paged { position: absolute; inset: 0; padding: var(--rf-margin, 2em); overflow: hidden; overflow: clip; }
.rf-columns { column-fill: auto; will-change: transform; }
.rf-columns p { break-inside: auto; }
.rf-chapter { display: contents; }
.rf-chaptered { display: flex; flex-wrap: nowrap; align-items: flex-start; will-change: transform; }
.rf-chaptered > .rf-chapter { display: block; flex: none; column-fill: auto; }
.rf-chaptered p { break-inside: auto; }
/* Regions (R3.3): one main column with regions above and below it, and others at its start and end. Never nested. */
.rf-regions { position: absolute; inset: 0; display: flex; flex-direction: row; }
/* Beside other regions the main one keeps some room: they give way, and what they then cut is measured as not visible.
   The room is a part of the reading area, never more than there is, and leaves a small window's other region its line. */
.rf-column { flex: 1 1 0; min-width: min(10em, 40%); min-height: 0; display: flex; flex-direction: column; }
.rf-region { flex: 0 1 auto; min-width: 0; min-height: 0; position: relative; box-sizing: border-box; overflow: hidden; overflow: clip; }
.rf-region[data-placement=main] { flex: 1 1 0; min-height: min(10em, 40%); }
.rf-region[data-placement=before] { border-bottom: 1px solid var(--rf-accent-2); }
.rf-region[data-placement=after] { border-top: 1px solid var(--rf-accent-2); }
.rf-region[data-placement=start] { border-inline-end: 1px solid var(--rf-accent-2); max-width: 60%; }
.rf-region[data-placement=end] { border-inline-start: 1px solid var(--rf-accent-2); max-width: 60%; }
.rf-region.rf-context { overflow-x: hidden; overflow-y: auto; padding: 1em 1.25em; }
/* A single unit is centred only when it fits, so its beginning is never cut. */
.rf-region.rf-unit { display: flex; padding: 0.5em 1em; }
.rf-region.rf-scrolls { overflow-x: hidden; overflow-y: auto; }
.rf-fragment { margin: auto; width: 100%; }
.rf-fragment p { margin-bottom: 0.4em; }
.rf-fragment p:last-child { margin-bottom: 0; }
.rf-fragment p:first-child { margin-top: 0; }
.rf-pane { text-align: center; }
.rf-pane .rf-fragment p { max-width: none; font-size: inherit; }
.rf-gap::before { content: " … "; color: var(--rf-muted); }
`;
