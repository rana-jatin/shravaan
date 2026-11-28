import { useState } from "react";
import { useTheme } from "../theme/ThemeContext";
import { numeric, radius, space, typography } from "../theme/theme";
import { Card, Chip, EmptyState } from "../components/primitives";
import { DetailScreen } from "../components/DetailScreen";
import { FallMomentChart } from "../components/FallMomentChart";
import { fallNoticeCopy } from "../components/FallCard";
import { useFallMoments, type FallMomentsProblem } from "../hooks/useFallMoments";
import { formatClock, relativeTime } from "../services/format";
import {
  EFFECT_COPY,
  FALL_EFFECTS,
  PART_COPY,
  evidenceFor,
  summarise,
  type FallEffect,
  type FallMomentView,
  type FallWhy,
} from "../services/fallMoments";

/**
 * A fall the detector reported on this device: the seconds around it, and why
 * the detector called it a fall.
 *
 * OPENED FROM THE FALL CARD, ONLY WHEN THERE IS A FALL. It replaced a live
 * graph of the last fifteen seconds, which showed the detector working and
 * said nothing about the moment somebody opens this screen for.
 *
 * THE REASONS ARE THE MODEL'S DECISIONS, NOT A DIAGNOSIS. Each is what the
 * detector did when that part of the window was made to look like everyday
 * movement (pi/pi_client/fall/reasons.py): needed, counted, barely, against.
 * No probability and no score, the same rule as the fall card, and the
 * measurements sit beside SisFall's own, which are somebody else's
 * recordings and say so. Nothing on this screen judges the person.
 *
 * THE SAME CAVEATS AS THE CARD, IN THE SAME WORDS: validated on SisFall, not on
 * this device, and whether anybody is notified (`fallNoticeCopy`, shared with
 * the card, which depends on the server's DEVICE_ALERTS_ENABLED). A screen that
 * explains the detector makes it easier to believe, which is when those two
 * sentences matter most.
 */

const PROBLEM_COPY: Record<FallMomentsProblem, { title: string; body: string }> = {
  no_route: {
    title: "This server cannot show a fall yet",
    body: "It is running code from before this screen. Restart the server (npm run dev) and the fall service (python -m pi_client.fall.serve).",
  },
  unreachable: {
    title: "Cannot reach the server",
    body: "Go back and open this again in a moment.",
  },
  unreadable: {
    title: "The server's answer could not be read",
    body: "The phone and the server may be running different versions.",
  },
};

export function FallMomentScreen({
  onBack,
  notifies = false,
}: {
  onBack: () => void;
  /** The server alerts on a fall (DEVICE_ALERTS_ENABLED). False: nobody is told. */
  notifies?: boolean;
}) {
  const { colors } = useTheme();
  const { view, problem } = useFallMoments();
  const [chosen, setChosen] = useState<number | null>(null);
  const now = Date.now();

  // The phone's clock against the server's moves by a few ms between polls,
  // so a chosen fall is found by nearness, not by equality.
  const moment =
    view?.moments.find((m) => chosen !== null && Math.abs(m.at - chosen) < 1000) ??
    view?.moments[0];

  const shell = (title: string, subtitle: string, children: React.ReactNode) => (
    <DetailScreen title={title} subtitle={subtitle} onBack={onBack}>
      {children}
    </DetailScreen>
  );

  if (view === null || moment === undefined) {
    return shell(
      "Fall detected",
      "The motion around it, and why",
      <Card>
        {view === null && problem === null ? (
          <div style={{ height: 260, borderRadius: radius.sm, background: colors.skeleton }} />
        ) : problem !== null ? (
          <EmptyState title={PROBLEM_COPY[problem].title} body={PROBLEM_COPY[problem].body} />
        ) : (
          <EmptyState
            title="No fall to show"
            body="When the detector flags a fall on this device, this shows the motion around it and why. Falls are kept for a day, and until the server restarts."
          />
        )}
      </Card>,
    );
  }

  return shell(
    "Fall detected",
    `${formatClock(moment.at)} · ${relativeTime(moment.at, now)}`,
    <>
      {view.moments.length > 1 && (
        <div style={{ display: "flex", flexDirection: "column", gap: space.x1 }}>
          <span style={{ ...typography.caption, color: colors.textMuted }}>
            Falls in the last day, newest first
          </span>
          <div style={{ display: "flex", flexWrap: "wrap", gap: space.x1 }}>
            {view.moments.map((m) => (
              <Chip
                key={m.at}
                tone={m === moment ? "accent" : "muted"}
                onPress={() => setChosen(m.at)}
                label={`Fall at ${formatClock(m.at)}${m === moment ? ", shown" : ""}`}
              >
                {formatClock(m.at)}
              </Chip>
            ))}
          </div>
        </div>
      )}

      <Card style={{ display: "flex", flexDirection: "column", gap: space.x1_5 }}>
        {moment.trace.length === 0 ? (
          <EmptyState
            title="No motion was kept around this fall"
            body="The fall service that reported it sends only the time. Restart it (python -m pi_client.fall.serve) and the next fall comes with its motion."
          />
        ) : (
          <FallMomentChart moment={moment} beforeMs={view.beforeMs} afterMs={view.afterMs} />
        )}
        <span style={{ ...typography.caption, color: colors.textFaint }}>
          Total acceleration from the device's motion sensor as the fall detector read it, from{" "}
          {view.beforeMs / 1000} seconds before the fall to {view.afterMs / 1000} after. 0 is the
          middle of the 2-second window it flagged first; still is about 1 g.
          {!moment.complete && " The seconds after the fall are still arriving."}
          {moment.complete &&
            stoppedAt(moment, view.afterMs) !== null &&
            ` The motion stops ${stoppedAt(moment, view.afterMs)} s after the fall: the device stopped sending.`}
        </span>
      </Card>

      <Card style={{ display: "flex", flexDirection: "column", gap: space.x1_5 }}>
        <div style={{ ...typography.heading, color: colors.text }}>Why it was flagged</div>
        {moment.why === null ? (
          <EmptyState
            title="The fall service did not say why"
            body="It is running code from before reasons, or the reference file beside the model is missing; its log says which when it starts."
          />
        ) : (
          <Reasons why={moment.why} />
        )}
      </Card>

      <p style={{ ...typography.caption, color: colors.textMuted, margin: 0 }}>
        {view.model ?? "SisFall model"} · validated on SisFall recordings, not on this device ·{" "}
        {fallNoticeCopy(notifies)}
      </p>
    </>,
  );
}

/**
 * Seconds after the fall where the line ends, when it ends well short of the
 * span: the device went quiet, and the gap should not read as lying still.
 */
function stoppedAt(moment: FallMomentView, afterMs: number): string | null {
  const last = moment.trace[moment.trace.length - 1];
  if (last === undefined || last.t >= afterMs - 250) return null;
  return Math.max(0, last.t / 1000).toFixed(1);
}

function Reasons({ why }: { why: FallWhy }) {
  const { colors } = useTheme();
  return (
    <>
      <p style={{ ...typography.body, color: colors.text, margin: 0 }}>{summarise(why)}</p>

      <div>
        {why.reasons.map(({ part, effect }, i) => {
          const copy = PART_COPY[part];
          const quiet = effect === "barely";
          return (
            <div
              key={part}
              style={{
                display: "flex",
                flexDirection: "column",
                gap: space.half,
                padding: `${space.x1_5}px 0`,
                borderTop: i === 0 ? "none" : `1px solid ${colors.border}`,
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: space.x1,
                }}
              >
                <span
                  style={{ ...typography.label, color: quiet ? colors.textMuted : colors.text }}
                >
                  {copy.title}
                </span>
                <EffectTag effect={effect} />
              </div>
              <span style={{ ...typography.caption, color: colors.textMuted }}>{copy.about}</span>
              {evidenceFor(part, why).map((e) => (
                <div key={e.label} style={{ marginTop: 2 }}>
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      gap: space.x1,
                      ...typography.caption,
                      color: colors.text,
                    }}
                  >
                    <span>{e.label}</span>
                    <span style={{ ...numeric, fontWeight: 600 }}>{e.value}</span>
                  </div>
                  {e.context && (
                    <div
                      style={{
                        ...typography.caption,
                        fontSize: 11.5,
                        color: colors.textFaint,
                        ...numeric,
                      }}
                    >
                      {e.context}
                    </div>
                  )}
                </div>
              ))}
            </div>
          );
        })}
      </div>

      <div
        style={{
          display: "flex",
          flexDirection: "column",
          gap: space.x1,
          padding: space.x1_5,
          borderRadius: radius.md,
          background: colors.cardSunken,
        }}
      >
        <span style={{ ...typography.caption, color: colors.textMuted }}>
          How this was worked out: the detector scored this window again six times, each time with
          one part made to look like everyday movement (the middle of SisFall's everyday
          activities), and noted whether it would still have flagged it. It weighs all 41 of its
          measurements together, so this is which parts it leaned on, not what caused the fall.
        </span>
        {FALL_EFFECTS.filter((e) => why.reasons.some((r) => r.effect === e)).map((e) => (
          <div key={e} style={{ display: "flex", alignItems: "baseline", gap: space.x1 }}>
            <span style={{ flex: "0 0 auto" }}>
              <EffectTag effect={e} />
            </span>
            <span style={{ ...typography.caption, color: colors.textMuted }}>
              {EFFECT_COPY[e].detail}
            </span>
          </div>
        ))}
        <span style={{ ...typography.caption, color: colors.textMuted }}>
          Beside each measurement: the middle half of SisFall's fall windows, and what nine in ten
          of its everyday windows stay under. Those are other people's recordings, from a sensor
          worn at the waist.
        </span>
      </div>
    </>
  );
}

function EffectTag({ effect }: { effect: FallEffect }) {
  return <Chip tone={effect === "needed" ? "accent" : "muted"}>{EFFECT_COPY[effect].label}</Chip>;
}
