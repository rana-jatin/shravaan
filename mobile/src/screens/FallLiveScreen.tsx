import { useTheme } from "../theme/ThemeContext";
import { numeric, radius, space, typography } from "../theme/theme";
import { Card, EmptyState, Stat, StatRow, StatusDot } from "../components/primitives";
import { DetailScreen } from "../components/DetailScreen";
import { FALL_STATE_COPY } from "../components/FallCard";
import { FallLiveChart } from "../components/FallLiveChart";
import { useFallLive, type FallLiveProblem } from "../hooks/useFallLive";
import { formatClock } from "../services/format";

/**
 * The fall detector on this device, live: the motion it is reading and what it
 * decided about each window, the last fifteen seconds, once a second.
 *
 * OPENED FROM THE FALL CARD, AND ONLY POLLS WHILE OPEN (useFallLive). The
 * overview stays still; this is the screen somebody opens to watch the
 * detector, for setting a device up or checking it hears a jolt.
 *
 * THE SAME CAVEATS AS THE CARD, IN THE SAME WORDS. A flagged window is the
 * model's decision on a device it was not validated on, and nobody is told
 * about it. The graph makes the detector easier to believe, which is exactly
 * when those two sentences matter most.
 */

const PROBLEM_COPY: Record<FallLiveProblem, { title: string; body: string }> = {
  no_route: {
    title: "This server has no live graph",
    body: "It is running code from before the live graph. Restart the server (npm run dev) and the fall service (python -m pi_client.fall.serve).",
  },
  unreachable: {
    title: "Cannot reach the server",
    body: "Trying again every second.",
  },
  unreadable: {
    title: "The server's answer could not be read",
    body: "The phone and the server may be running different versions.",
  },
};

export function FallLiveScreen({ onBack }: { onBack: () => void }) {
  const { colors } = useTheme();
  const { view, problem } = useFallLive();

  const shell = (children: React.ReactNode) => (
    <DetailScreen
      title="Fall detector, live"
      subtitle="This device · last 15 seconds, every second"
      onBack={onBack}
    >
      {children}
    </DetailScreen>
  );

  if (view === null) {
    return shell(
      <Card>
        {problem === null ? (
          <div style={{ height: 220, borderRadius: radius.sm, background: colors.skeleton }} />
        ) : (
          <EmptyState title={PROBLEM_COPY[problem].title} body={PROBLEM_COPY[problem].body} />
        )}
      </Card>,
    );
  }

  const status = FALL_STATE_COPY[view.state];
  const tone =
    status.tone === "live"
      ? colors.live
      : status.tone === "notice"
        ? colors.notice
        : colors.textFaint;
  const left = view.at - view.spanMs;
  const windows = view.windows.filter((w) => w.end >= left);
  const flagged = windows.filter((w) => w.fire).length;
  const values = view.trace.flatMap((p) => (p.t >= left && p.a !== null ? [p.a] : []));
  const latestFall = view.falls[0];

  return shell(
    <>
      <Card tone="raised" style={{ display: "flex", flexDirection: "column", gap: space.x1_5 }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: space.x1,
          }}
        >
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              ...typography.heading,
              color: status.tone === "muted" ? colors.textMuted : tone,
            }}
          >
            <StatusDot colour={tone} pulse={view.state === "watching"} />
            {status.label}
          </span>
          {problem !== null && (
            <span style={{ ...typography.caption, color: colors.notice }}>
              {problem === "no_route" ? "server restarted without the live graph" : "not updating"}
            </span>
          )}
        </div>
        <StatRow>
          <Stat label="Windows" value={String(windows.length)} sub="scored in view" />
          <Stat label="Flagged" value={String(flagged)} sub="as a fall" />
          <Stat
            label="Highest"
            value={values.length > 0 ? `${Math.max(...values).toFixed(1)} g` : "—"}
            sub="total acceleration"
          />
        </StatRow>
      </Card>

      <Card style={{ display: "flex", flexDirection: "column", gap: space.x1_5 }}>
        {view.trace.length === 0 ? (
          <EmptyState
            title="No motion from the device"
            body="The graph fills in as soon as the device sends its motion sensor's readings."
          />
        ) : (
          <FallLiveChart view={view} />
        )}
        <span style={{ ...typography.caption, color: colors.textFaint }}>
          Total acceleration from the device's motion sensor, and every 2-second window the fall
          detector scored, with whether it flagged a fall. Still is about 1 g. Updated every second.
        </span>
      </Card>

      {latestFall !== undefined && (
        <Card tone="notice">
          <span style={{ ...typography.label, color: colors.notice }}>Fall detected</span>
          <div style={{ ...typography.heading, ...numeric, color: colors.text }}>
            {formatClock(latestFall)}
          </div>
        </Card>
      )}

      <p style={{ ...typography.caption, color: colors.textMuted, margin: 0 }}>
        {view.model ?? "SisFall model"} · validated on SisFall recordings, not on this device ·
        nobody is notified of a fall
      </p>
    </>,
  );
}
