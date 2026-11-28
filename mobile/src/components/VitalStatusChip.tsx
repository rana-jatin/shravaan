import { useTheme } from "../theme/ThemeContext";
import { Chip, StatusDot } from "./primitives";
import { VITAL_STATUS_COPY } from "../services/format";
import type { VitalStatus } from "../types/sensors";

/**
 * "Safe" or "Unsafe" beside a reading: the server's anomaly band, named
 * (docs/adr/0018).
 *
 * THE SERVER'S JUDGEMENT, NOT THIS APP'S. The band was applied on the server
 * to the newest reading; this draws the answer and nothing else. There is no
 * band in this client, and a reading the server did not judge gets no chip at
 * all rather than a guess.
 *
 * THE THEME'S TWO TONES, NOT A NEW RED. `live` for inside the band and
 * `notice` for outside it, the warm tone the theme keeps for "worth a look".
 * The colour is never alone: the word is the label. The card around it puts
 * `VITAL_STATUS_COPY[status].spoken` in its own spoken label, which is what a
 * screen reader reads for the card as a whole.
 */
export function VitalStatusChip({ status }: { status: VitalStatus }) {
  const { colors } = useTheme();
  const copy = VITAL_STATUS_COPY[status];
  return (
    <Chip
      tone={copy.tone}
      leading={<StatusDot colour={copy.tone === "live" ? colors.live : colors.notice} />}
    >
      {copy.label}
    </Chip>
  );
}
