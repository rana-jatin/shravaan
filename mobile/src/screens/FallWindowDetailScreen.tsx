import { useState } from "react";
import { useTheme } from "../theme/ThemeContext";
import { numeric, radius, space, typography } from "../theme/theme";
import {
  Card,
  Chip,
  EmptyState,
  KeyValueRow,
  SectionLabel,
  Stat,
  StatRow,
  StatusDot,
  TOUCH_MIN,
  usePressState,
  ValueUnit,
} from "../components/primitives";
import { DetailScreen } from "../components/DetailScreen";
import { AxisChart, FallTimeline } from "../components/FallWindowCharts";
import { ViewTabs, Window3D, type View3D } from "../components/Window3D";
import { useFallWindows } from "../hooks/useFallWindows";
import { haptics } from "../services/haptics";
import {
  defaultWindow,
  FEATURE_TEXT,
  fires,
  formatScore,
  LABEL_TEXT,
  peakScore,
  reportDelayS,
  trialName,
  windowEndS,
  windowStartS,
  type FallTrial,
  type FallWindowData,
} from "../services/fallWindows";

/**
 * How the fall detector reads motion, shown on SisFall's own recordings.
 *
 * THE ANSWER FIRST, THEN THE PROOF. The top card says what the window is (two
 * seconds, the step, how soon a fall is reported) in figures somebody can
 * repeat. Everything under it is those figures drawn: one recording, its
 * windows, the one chosen, and that window in 3D.
 *
 * NOT THIS PERSON'S DATA, AND IT SAYS SO TWICE: in the header's subtitle and
 * under the recordings. The device's own falls are on the overview's fall card;
 * nothing here reads the device.
 *
 * WHOSE MODEL. Scores come from the subject-held-out fold models, so the
 * detector never saw the person in a recording, which is the only honest way to
 * show it working (scripts/make-fall-windows.py says why and how).
 */

const SUBJECTS: Record<string, string> = {
  SA06: "SA06, aged 21",
  SE06: "SE06, aged 60",
};

export function FallWindowDetailScreen({ onBack }: { onBack: () => void }) {
  const { colors } = useTheme();
  const { data, failed } = useFallWindows();
  const [trialIndex, setTrialIndex] = useState(0);
  const [chosen, setChosen] = useState<number | null>(null);
  const [view, setView] = useState<View3D>("path");

  const shell = (children: React.ReactNode) => (
    <DetailScreen
      title="How fall detection works"
      subtitle="SisFall sample recordings · not your readings"
      onBack={onBack}
    >
      {children}
    </DetailScreen>
  );

  if (data === null) {
    return shell(
      <Card>
        {failed ? (
          <EmptyState
            title="The sample recordings did not load"
            body="Go back and open this screen again to retry."
          />
        ) : (
          <div style={{ height: 240, borderRadius: radius.sm, background: colors.skeleton }} />
        )}
      </Card>,
    );
  }

  const trial = data.trials[trialIndex] ?? data.trials[0];
  if (trial === undefined) return shell(null);
  const selected = Math.min(chosen ?? defaultWindow(trial), trial.windows.length - 1);
  const w = trial.windows[selected];
  if (w === undefined) return shell(null);

  const seconds = data.win / data.fs;
  const stepS = data.stride_eval / data.fs;
  const delays = data.trials
    .map((t) => reportDelayS(data, t))
    .filter((d): d is number => d !== null);
  const ws = windowStartS(data, w);
  const slice = (a: number[]) => a.slice(w.s, w.s + data.win);

  return shell(
    <>
      <Card tone="raised" style={{ display: "flex", flexDirection: "column", gap: space.x1_5 }}>
        <span style={{ ...typography.label, color: colors.textMuted }}>The window</span>
        <div style={{ display: "flex", alignItems: "baseline", gap: space.x1_5, flexWrap: "wrap" }}>
          <ValueUnit value={seconds.toFixed(1)} unit="s" size="display" />
          <span style={{ ...typography.heading, color: colors.textMuted, ...numeric }}>
            {data.win} samples at {data.fs} Hz
          </span>
        </div>
        <p style={{ ...typography.body, color: colors.text, margin: 0 }}>
          The fall detector never judges a whole recording. It looks at {seconds} seconds of motion
          at a time and asks one thing of each window: is the impact of a fall inside it? Then it
          moves on {stepS.toFixed(2)} s and asks again, so every moment is seen by four or five
          windows.
        </p>
        <StatRow>
          <Stat
            label="Each step"
            value={`${stepS.toFixed(2)} s`}
            sub={`${data.stride_eval} samples`}
          />
          <Stat label="Sensor" value={`${data.fs_in} Hz`} sub={`read at ${data.fs} Hz, 6 axes`} />
          <Stat
            label="Reported"
            value={
              delays.length > 0
                ? `${Math.min(...delays).toFixed(2)}–${Math.max(...delays).toFixed(2)} s`
                : "—"
            }
            sub="after impact, below"
          />
        </StatRow>
      </Card>

      <section aria-label="Recordings">
        <SectionLabel>Recordings</SectionLabel>
        <TrialPicker
          data={data}
          value={trialIndex}
          onChange={(i) => {
            setTrialIndex(i);
            setChosen(null);
          }}
        />
      </section>

      <Card style={{ display: "flex", flexDirection: "column", gap: space.x1_5 }}>
        <div style={{ display: "flex", flexDirection: "column", gap: space.half }}>
          <span style={{ ...typography.heading, color: colors.text }}>{trialName(trial)}</span>
          <span style={{ ...typography.caption, color: colors.textMuted }}>
            {SUBJECTS[trial.subject] ?? trial.subject} · scored by a model that never saw this
            person
          </span>
        </div>
        <div>
          <ResultChip data={data} trial={trial} />
        </div>
        <FallTimeline data={data} trial={trial} selected={selected} onSelect={setChosen} />
        <span style={{ ...typography.caption, color: colors.textFaint }}>
          Drag along the chart to choose a window. Top: total acceleration. Middle: every window,
          over the two seconds it covers. Bottom: the model's score for each window.
        </span>
      </Card>

      <section aria-label="The chosen window">
        <SectionLabel
          right={
            <span style={{ ...typography.caption, ...numeric, color: colors.textMuted }}>
              {ws.toFixed(2)}–{windowEndS(data, w).toFixed(2)} s
            </span>
          }
        >
          Window {selected + 1} of {trial.windows.length}
        </SectionLabel>
        <Card style={{ display: "flex", flexDirection: "column", gap: space.x2 }}>
          <div style={{ display: "flex", flexWrap: "wrap", gap: space.x1 }}>
            <Chip
              tone={fires(w) ? "notice" : "muted"}
              leading={<StatusDot colour={fires(w) ? colors.notice : colors.textFaint} />}
            >
              {fires(w) ? "Flagged as a fall" : "Not flagged"}
            </Chip>
            <Chip tone={w.l === 1 ? "accent" : "muted"}>{LABEL_TEXT[String(w.l)]}</Chip>
          </div>
          <span style={{ ...typography.caption, ...numeric, color: colors.textMuted }}>
            Model score {formatScore(w.z)} · threshold {formatScore(data.threshold_logit)}
          </span>
          <AxisChart
            title="Acceleration (g)"
            unit="g"
            decimals={2}
            series={[slice(trial.ax), slice(trial.ay), slice(trial.az)]}
            startS={ws}
            fs={data.fs}
          />
          <AxisChart
            title="Rotation (°/s)"
            unit="°/s"
            decimals={0}
            series={[slice(trial.gx), slice(trial.gy), slice(trial.gz)]}
            startS={ws}
            fs={data.fs}
          />
          <div
            style={{ ...numeric, borderTop: `1px solid ${colors.border}`, paddingTop: space.x1 }}
          >
            {data.key_features.map((key, j) => {
              const text = FEATURE_TEXT[key];
              if (text === undefined) return null;
              return (
                <KeyValueRow
                  key={key}
                  label={text.label}
                  value={`${(w.f[j] ?? 0).toFixed(text.decimals)} ${text.unit}`}
                />
              );
            })}
            <p
              style={{
                ...typography.caption,
                color: colors.textFaint,
                margin: `${space.x1}px 0 0`,
              }}
            >
              {data.key_features.length} of the {data.n_features} figures the model reads from this
              window.
            </p>
          </div>
        </Card>
      </section>

      <section aria-label="In 3D">
        <SectionLabel>In 3D</SectionLabel>
        <Card style={{ display: "flex", flexDirection: "column", gap: space.x1_5 }}>
          <ViewTabs value={view} onChange={setView} />
          <Window3D
            key={view}
            view={view}
            data={data}
            trial={trial}
            selected={selected}
            onSelect={setChosen}
          />
          <span style={{ ...typography.caption, color: colors.textMuted }}>
            {view === "path"
              ? "The acceleration through this window, faint at its start and strongest at its end. Standing still sits on the 1 g sphere; a fall drops inside it, spikes far outside at the impact, and comes to rest on it at a new tilt. Drag to turn it."
              : "Every window of the recording as a row, from the first at the back to the last at the front. As the window slides past the impact, the spike moves across the rows. Amber rows were flagged; tap a row to choose it."}
          </span>
        </Card>
      </section>

      <section aria-label="About these recordings">
        <SectionLabel>About these recordings</SectionLabel>
        <Card style={{ display: "flex", flexDirection: "column", gap: space.x1 }}>
          <KeyValueRow label="Window" value={`${seconds} s, ${data.win} samples`} />
          <KeyValueRow
            label="Step"
            value={`${stepS.toFixed(2)} s live, ${(data.stride_train / data.fs).toFixed(2)} s in training`}
          />
          <KeyValueRow label="Contains the impact" value={`centre within ±${data.pos_s} s`} />
          <KeyValueRow label="Left out of training" value={`centre within ±${data.guard_s} s`} />
          <KeyValueRow label="Checked after the window ends" value={`${data.margin_s} s later`} />
          <p style={{ ...typography.caption, color: colors.textFaint, margin: 0 }}>
            Recordings from the SisFall dataset, of volunteers who fell on purpose onto a mattress.
            Each score comes from the model trained without that volunteer. A window is checked only
            once {data.margin_s} s past its end has arrived, so the filter that slows the 200 Hz
            stream to 50 Hz never runs off the edge of the data; that is most of the delay between
            an impact and its report. The device's own falls are on the fall detector card, not
            here.
          </p>
        </Card>
      </section>
    </>,
  );
}

function ResultChip({ data, trial }: { data: FallWindowData; trial: FallTrial }) {
  const { colors } = useTheme();
  const delay = reportDelayS(data, trial);
  if (delay !== null) {
    return (
      <Chip tone="notice" leading={<StatusDot colour={colors.notice} />}>
        Detected {delay.toFixed(2)} s after impact
      </Chip>
    );
  }
  return (
    <Chip leading={<StatusDot colour={colors.textFaint} />}>
      Not flagged · highest score {formatScore(peakScore(trial))}
    </Chip>
  );
}

/**
 * Falls, then the activities most like them. Two groups because the second is
 * the point: a detector that flags a quick sit down is worse than useless.
 */
function TrialPicker({
  data,
  value,
  onChange,
}: {
  data: FallWindowData;
  value: number;
  onChange: (index: number) => void;
}) {
  const { colors } = useTheme();
  const groups: [string, FallTrial[]][] = [
    ["Falls", data.trials.filter((t) => t.is_fall)],
    ["Activities that look like falls", data.trials.filter((t) => !t.is_fall)],
  ];
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: space.x1_5 }}>
      {groups.map(([title, trials]) => (
        <div key={title} role="group" aria-label={title}>
          <div style={{ ...typography.caption, color: colors.textMuted, marginBottom: space.x1 }}>
            {title}
          </div>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fill, minmax(150px, 1fr))",
              gap: space.x1,
            }}
          >
            {trials.map((trial) => {
              const index = data.trials.indexOf(trial);
              return (
                <TrialButton
                  key={trial.id}
                  data={data}
                  trial={trial}
                  selected={index === value}
                  onPress={() => {
                    if (index !== value) haptics.selection();
                    onChange(index);
                  }}
                />
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

function TrialButton({
  data,
  trial,
  selected,
  onPress,
}: {
  data: FallWindowData;
  trial: FallTrial;
  selected: boolean;
  onPress: () => void;
}) {
  const { colors } = useTheme();
  const { pressed, handlers } = usePressState();
  const delay = reportDelayS(data, trial);
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onPress}
      {...handlers}
      style={{
        appearance: "none",
        font: "inherit",
        textAlign: "left",
        minHeight: TOUCH_MIN,
        padding: `${space.x1}px ${space.x1_5}px`,
        borderRadius: radius.md,
        border: `1px solid ${selected ? colors.accent : colors.border}`,
        boxShadow: selected ? `inset 0 0 0 1px ${colors.accent}` : undefined,
        background: pressed ? colors.cardPressed : selected ? colors.accentSoft : colors.card,
        color: colors.text,
        cursor: "pointer",
        display: "flex",
        flexDirection: "column",
        gap: 2,
      }}
    >
      <span style={{ ...typography.label, color: colors.text }}>{trialName(trial)}</span>
      <span
        style={{
          ...typography.caption,
          ...numeric,
          color: colors.textMuted,
          display: "inline-flex",
          alignItems: "center",
          gap: 5,
        }}
      >
        <StatusDot colour={delay !== null ? colors.notice : colors.textFaint} />
        {trial.subject} · {delay !== null ? `found after ${delay.toFixed(2)} s` : "not flagged"}
      </span>
    </button>
  );
}
