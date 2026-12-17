// M2 stand-in configurations for the three PoC modes (full schema arrives in M3). R3.2b: the manual stand-ins have no
// automatic-progression capability (no `progression`); the timed one executes timing.wpm@2 with its own advance unit.
import {
  type ModeConfig, paragraphLayer, WPM_V2_DEFAULTS, phraseLayer, type ReadingContext, sentenceLayer, wordLayer,
} from "../src/index.js";
import { ingestFixture } from "./helpers.js";

export const conventional: ModeConfig = {
  id: "conventional",
  focus: { layer: "paragraph" },
  context: { layer: "paragraph", before: 1, after: 1 },
  navigation: { step: "paragraph" },
  bindings: {
    fwd: { trigger: "tap.right", action: "nav.next" },
    back: { trigger: "tap.left", action: "nav.previous" },
    pgdn: { trigger: "key.PageDown", action: "nav.next" },
    pgup: { trigger: "key.PageUp", action: "nav.previous" },
  },
};

export const phrase: ModeConfig = {
  id: "phrase",
  focus: { layer: "phrase" },
  context: { layer: "sentence", before: 1, after: 0 },
  navigation: { step: "phrase" },
  bindings: {
    fwd: { trigger: "tap.right", action: "nav.next" },
    back: { trigger: "swipe.right", action: "nav.previous" },
    sentenceBack: { trigger: "key.ArrowUp", action: "nav.previous", payload: { granularity: "sentence" } },
  },
};

export const magnified: ModeConfig = {
  id: "magnified",
  focus: { layer: "phrase" },
  context: { layer: "paragraph", before: 0, after: 0 },
  navigation: { step: "phrase" },
  bindings: {
    fwd: { trigger: "tap.center", action: "nav.next" },
    back: { trigger: "swipe.right", action: "nav.previous" },
  },
};

/** A timed variant, used only to exercise playback rules. */
export const phraseTimed: ModeConfig = {
  ...phrase,
  id: "phrase-timed",
  timing: { policy: "timing.wpm", version: "2", params: { ...WPM_V2_DEFAULTS, wpm: 240 } },
  progression: { automatic: "enabled", advance: { unit: "phrase", count: 1, stopAt: "none" } },
  bindings: {
    ...phrase.bindings,
    pause: { trigger: "key.Space", action: "playback.pause" },
    play: { trigger: "key.Enter", action: "playback.resume" },
  },
};

export async function readingContext(): Promise<ReadingContext> {
  const doc = await ingestFixture("multilingual/rev1.html");
  const word = await wordLayer(doc);
  const sentence = await sentenceLayer(doc);
  const paragraph = await paragraphLayer(doc);
  const phraseL = await phraseLayer(doc, word, sentence);
  return {
    doc,
    layers: { word, sentence, paragraph, phrase: phraseL },
    modes: { conventional, phrase, magnified, "phrase-timed": phraseTimed },
  };
}
