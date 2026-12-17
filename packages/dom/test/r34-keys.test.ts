// R3.4 (O29 §9): contextual rules for reading shortcuts. Native link and button keys stay native.
import { describe, expect, it } from "vitest";
import { ActionRegistry } from "@reader/core";
import { KEY_TRIGGERS, keyTrigger, type KeyPress } from "../src/keys.js";

const k = (key: string, more: Partial<KeyPress> = {}): KeyPress => ({ key, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, repeat: false, isComposing: false, ...more });

describe("which key presses are reading shortcuts", () => {
  it("plain keys in the reading area are offered by name", () => {
    expect(["ArrowRight", " ", "Enter", "PageDown", "n", "N", "7", "Escape"].map((x) => keyTrigger(k(x), "reading"))).toEqual(["key.ArrowRight", "key.Space", "key.Enter", "key.PageDown", "key.n", "key.N", "key.7", "key.Escape"]);
  });
  it("browser shortcuts stay the browser's: Ctrl, Alt or Meta, and Shift with anything but a letter", () => {
    for (const m of [{ ctrlKey: true }, { altKey: true }, { metaKey: true }]) expect(keyTrigger(k("ArrowLeft", m), "reading"), JSON.stringify(m)).toBeNull();
    expect(keyTrigger(k(" ", { shiftKey: true }), "reading"), "Shift+Space scrolls back").toBeNull();
    expect(keyTrigger(k("ArrowRight", { shiftKey: true }), "reading"), "Shift+Arrow extends a selection").toBeNull();
    expect(keyTrigger(k("N", { shiftKey: true }), "reading"), "Shift makes a capital letter").toBe("key.N");
  });
  it("a control keeps its keys; a link in the text passes on reading keys but not Enter or Space", () => {
    expect(keyTrigger(k("ArrowRight"), "elsewhere")).toBeNull();
    expect(keyTrigger(k("ArrowRight"), "text-link")).toBe("key.ArrowRight");
    expect(keyTrigger(k("Enter"), "text-link"), "Enter follows the link").toBeNull();
    expect(keyTrigger(k(" "), "text-link")).toBeNull();
  });
  it("a held key is offered whatever the key: whether it repeats is the bound action's policy (O30 §3)", () => {
    for (const x of ["ArrowRight", " ", "Enter", "Escape", "p"]) expect(keyTrigger(k(x, { repeat: true }), "reading"), x).not.toBeNull();
  });
  it("only movement repeats: the policy is the action's, never the key's", () => {
    const r = new ActionRegistry();
    expect(r.ids().filter((id) => r.get(id)!.repeats)).toEqual(["nav.next", "nav.previous"]);
  });
  it("nothing while composing text, and no key outside the declared list (no broad key.*)", () => {
    expect(keyTrigger(k("a", { isComposing: true }), "reading")).toBeNull();
    for (const x of ["F5", "Tab", "Dead", "é", "Unidentified", "AudioVolumeUp"]) expect(keyTrigger(k(x), "reading"), x).toBeNull();
    expect(KEY_TRIGGERS.every((t) => /^key\.[A-Za-z0-9]+$/.test(t))).toBe(true);
  });
});
