/**
 * Whose voice woke the device — attribution, not authentication.
 *
 * ADR 0015 §8. The device compares the wake phrase against a voiceprint it
 * keeps and never sends, and puts the verdict on `wake`. This file decides what
 * the server makes of it, and the answer is deliberately small: a NON-MATCH
 * withholds the writes §8 names — a medication confirmation, a reading, a
 * setting, a memory — and nothing else. Help, stop, music, conversation, every
 * read: unaffected. An eighty-year-old's voice moves with a cold, the time of
 * day, dentures out, and a device that refused on a non-match would refuse the
 * person it exists for on exactly their worst days.
 *
 * THREE ANSWERS, NOT TWO, and the third is the common one. `unknown` is every
 * device that does not verify — every device today — and every stretch of
 * listening nobody woke with the phrase: the answer to a reminder opens the
 * microphone without a wake clip to check. `unknown` withholds nothing. It is
 * what the product did before verification existed, and it must stay that.
 */

/** What the device sends on `wake`, when it verified anything. */
export type VoiceVerdict = {
  /** The device's own decision, against the operating point it was set to. */
  match: boolean;
  /** Kept for calibration (W-0 item 6). The server does not re-threshold it. */
  score: number;
  /** Which model decided, so two devices' scores are never compared blind. */
  model: string;
};

export type Attribution = "person" | "someone_else" | "unknown";

/**
 * The wire shape, checked. ANYTHING MALFORMED IS NO VERDICT AT ALL, never a
 * non-match: a device that sends garbage has told us nothing about who is
 * speaking, and reading garbage as "not them" would withhold the person's own
 * confirmation because of a bug.
 */
export function parseVoiceVerdict(raw: unknown): VoiceVerdict | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const { match, score, model } = r;
  if (typeof match !== "boolean") return null;
  if (typeof score !== "number" || !Number.isFinite(score)) return null;
  if (typeof model !== "string" || model.trim() === "") return null;
  // Bounded: it is logged, and a device is not trusted to keep it short.
  return { match, score, model: model.trim().slice(0, 64) };
}

export function attributionOf(verdict: VoiceVerdict | null): Attribution {
  if (verdict === null) return "unknown";
  return verdict.match ? "person" : "someone_else";
}

/**
 * `hello.voice_id`: a device that can verify says so, and whether it has a
 * voiceprint. Anything malformed is a device that does not verify, and the
 * enrolment tools are then never offered, which is the safe way to be wrong.
 */
export function parseVoiceIdHello(
  raw: unknown,
): { enrolled: boolean; phrase: string | null } | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { enrolled, phrase } = raw as Record<string, unknown>;
  if (typeof enrolled !== "boolean") return null;
  return {
    enrolled,
    phrase: typeof phrase === "string" && phrase.trim() !== "" ? phrase.trim().slice(0, 64) : null,
  };
}

/** What the device reports while it enrols (`voice_enrolment`). */
export type EnrolmentReport =
  | { status: "take"; n: number; of: number }
  | { status: "done"; takes: number }
  | { status: "failed"; reason: string; takes: number };

export function parseEnrolmentReport(raw: Record<string, unknown>): EnrolmentReport | null {
  const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  switch (raw["status"]) {
    case "take":
      return { status: "take", n: num(raw["n"]), of: num(raw["of"]) };
    case "done":
      return { status: "done", takes: num(raw["takes"]) };
    case "failed":
      return {
        status: "failed",
        reason: typeof raw["reason"] === "string" ? raw["reason"].slice(0, 64) : "unknown",
        takes: num(raw["takes"]),
      };
    default:
      return null;
  }
}
