/**
 * When a key press is a reading shortcut (R3.4, O29 §9). Rules of the input adapter, the same for every surface: they say
 * when a key is *offered* as a `key.*` trigger. Which action it performs stays with the interface profile's bindings.
 *
 * 1. The browser's own shortcuts stay the browser's: with Ctrl, Alt or Meta held, no key is a reading shortcut
 *    (Alt+Left goes back in history, it does not turn a page). Shift only makes another letter; with any other key it
 *    extends a selection or scrolls back, so it is the browser's too.
 * 2. A control keeps its keys: from a button, field or ordinary link nothing is a reading shortcut.
 * 3. A link in the text belongs to the reading area, so reading keys work from it, except Enter (it follows the link) and
 *    Space (which browsers leave alone on a link).
 * 4. Whether a held key repeats is not decided here: it is offered with its `repeat` flag, and the policy belongs to the
 *    action the key is bound to (`ActionDefinition.repeats`, O30 §3). A held key bound to a movement steps on; bound to a
 *    switch or to the return from an excursion it acts once, whichever key it is.
 * 5. Nothing happens while text is being composed, from a focused panel, or while the reading area is inert.
 */
export interface KeyPress { key: string; ctrlKey: boolean; altKey: boolean; metaKey: boolean; shiftKey: boolean; repeat: boolean; isComposing: boolean }
/** Where the focus is: in the text area (or on the page itself), on a link in the text, or anywhere else. */
export type KeyPlace = "reading" | "text-link" | "elsewhere";

/** Named keys this adapter offers. Single letters and digits are offered as well; nothing else is (no broad `key.*`). */
export const NAMED_KEYS = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", "Escape", "Enter", "Space", "Backspace"] as const;
const LETTERS = [..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"];
export const KEY_TRIGGERS: readonly string[] = [...NAMED_KEYS, ...LETTERS].map((k) => `key.${k}`);
const OFFERED = new Set(KEY_TRIGGERS);

/** The trigger this key press offers, or null when it is not a reading shortcut. */
export function keyTrigger(e: KeyPress, place: KeyPlace): string | null {
  if (place === "elsewhere" || e.isComposing || e.ctrlKey || e.altKey || e.metaKey) return null;
  const key = e.key === " " ? "Space" : e.key;
  if (e.shiftKey && key.length > 1) return null;
  // Native link behaviour, not a reading policy: Enter follows the focused link and Space is the browser's on it.
  if ((key === "Space" || key === "Enter") && place === "text-link") return null;
  const trigger = `key.${key}`;
  return OFFERED.has(trigger) ? trigger : null;
}
