// R3.1a CAPTURE of the golden v3 evidence (O20 §3, §10; r3-spec 06 §1B–D), separated from verification by O22 §2.
//
// R3.2b: the capture procedure is retired from the live tree. It drove the live v1 pacer and resolver, which R3.2b
// replaced (timing.wpm@2, the advancement scheduler, reading-state/2), so it can no longer reproduce what it captured,
// and capturing again after R3 changed behaviour was never legitimate (the fixtures are historical and byte-exact,
// fixtures/** is -text and hash-tested; a change to them needs a design decision). The procedure as run is preserved
// in the (unpublished) development history. Never run a capture on this tree.
// Verification (r31a-golden-v3.test.ts) is unchanged and replays the fixtures with the frozen v3 closure.
import { describe, it } from "vitest";

describe.skip("R3.1a golden v3 capture (retired in R3.2b: run only from f9b988c)", () => {
  it("captures fixtures/golden-v3 at the baseline", () => {});
});
