/**
 * Care signals: wellbeing analysis of English sessions, on Deepgram.
 *
 * One part of `Config`. See ../env.ts for how the sections are put
 * together, and in what order: the order is the order a bad environment's
 * errors are reported in.
 */

import { opt, num } from "../read.ts";

export function careSignalsSection() {
  return {
    /** Retrospective wellbeing analysis (ADR 0009). English only, off by
     * default, and never on the voice path. */
    careSignals: {
      // --- Care signals (ADR 0009) ---------------------------------------------

      /**
       * Retrospective wellbeing analysis of CLOSED sessions, via Deepgram's
       * `/v1/read`. Off by default, for three separate reasons and any one of them
       * is enough:
       *
       *   1. RESIDENCY. Same call as `asrFailoverEnabled` above, one notch down:
       *      what crosses the border is a transcript rather than the voice itself.
       *      Still the user's words, still leaving India. Q14.
       *   2. COVERAGE. English only — every feature on that endpoint is. Ten of our
       *      eleven languages get nothing, forever, and a deployment that speaks
       *      Tamil should not be paying for a Deepgram key to receive silence.
       *   3. CONSENT. Scoring how someone sounded and keeping the trend is a
       *      different promise from remembering what they told you. It belongs to
       *      whoever wrote the consent form, not to a default.
       *
       * NOTHING ON THE VOICE PATH READS THIS. The analysis runs in the memory
       * worker; `recall_mood` reads what it wrote. See ADR 0009.
       */
      enabled: opt("CARE_SIGNALS_ENABLED", "false") === "true",
      /**
       * Hard cap on the analysis round trip. Generous, because nobody is waiting on
       * it — but bounded, because a wedged HTTP call becomes consumer lag, and
       * consumer lag is how long the companion has been out of date.
       */
      deadlineMs: num("CARE_SIGNALS_DEADLINE_MS", 8000),
      /**
       * Confidence floor for a watch-list intent. ⚠ A GUESS: Deepgram publishes no
       * calibration for `confidence_score`. Tune it against real transcripts before
       * anyone acts on the output. See mapIntents in src/domain/care-signals.ts.
       */
      intentConfidence: num("CARE_SIGNALS_INTENT_CONFIDENCE", 0.5),
    },
  };
}
