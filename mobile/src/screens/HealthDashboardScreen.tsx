import { useCallback, useRef, useState } from "react";
import { useTheme } from "../theme/ThemeContext";
import { motion, space } from "../theme/theme";
import { useNow, useSensorData, type SensorFeed } from "../hooks/useSensorData";
import { ActivityCard } from "../components/ActivityCard";
import { AlertBanner } from "../components/AlertBanner";
import { AnomalyCard } from "../components/AnomalyCard";
import { DeviceCard } from "../components/DeviceCard";
import { DeviceSheet } from "../components/DeviceSheet";
import { HealthHeader } from "../components/HealthHeader";
import { HeroSnapshot } from "../components/HeroSnapshot";
import { PullToRefresh } from "../components/PullToRefresh";
import { Reveal } from "../components/motion";
import { SectionLabel } from "../components/primitives";
import {
  InfoIcon,
  MoonIcon,
  MotionIcon,
  ShieldIcon,
  StepsIcon,
  TrendIcon,
} from "../components/icons";
import { NightArt, WalkArt } from "../components/illustrations";
import { SampleDataNotice } from "../components/SampleDataNotice";
import { useDisplayName } from "../profile";
import { SensorSkeleton } from "../components/SensorSkeleton";
import { SleepCard } from "../components/SleepCard";
import { TrendGrid } from "../components/TrendCard";
import { VitalsGrid } from "../components/VitalsGrid";
import { haptics } from "../services/haptics";
import { ActivityDetailScreen } from "./ActivityDetailScreen";
import { HeartRateDetailScreen } from "./HeartRateDetailScreen";
import { SleepDetailScreen } from "./SleepDetailScreen";
import { SpO2DetailScreen } from "./SpO2DetailScreen";
import type { FallReport, MetricId, SensorService } from "../types/sensors";
import { mockSensorService } from "../services/mockSensorService";
import { PhoneSensorCard } from "../components/PhoneSensorCard";
import { MotionCard } from "../components/MotionCard";
import { FallCard } from "../components/FallCard";
import { FallCalibrationCard } from "../components/FallCalibrationCard";
import { FallWindowCard } from "../components/FallWindowCard";
import { FallWindowDetailScreen } from "./FallWindowDetailScreen";
import { FallMomentScreen } from "./FallMomentScreen";

/**
 * The health tab: the overview, and the four screens it opens.
 *
 * THE ORDER IS THE ARGUMENT (brief §1). Connection, snapshot, vitals, activity,
 * sleep, trends — most urgent first, most detailed last, so somebody who reads
 * only the top third has read the part that matters. Trends are last because a
 * week's average is never the answer to "how am I right now".
 *
 * THREE LEVELS, NOT ONE (§2). Level 1 is the hero and the two vital cards: the
 * few figures worth reading in the first three seconds, set large. Level 2 is
 * the supporting strip inside the vitals section and the small rows at the foot
 * of the activity and sleep cards — context, at caption size, not cards. Level 3
 * is everything on the four detail screens: hourly data, min/max/average,
 * weekly history, the sensor's own caveats. Nothing from Level 3 is on this
 * screen, which is the entire reason this screen fits on a phone.
 *
 * WHAT LEFT THIS FILE, AND WHY. The device card and the data-sources card used
 * to close the scroll. Both now live in `DeviceSheet`, one tap behind the header
 * chip — they answered real questions, but not questions anybody asks while
 * looking at their heart rate, and inline they cost two cards on every visit to
 * serve perhaps one visit in twenty (§21).
 *
 * THE DEVICE CARD STILL MOVES, THOUGH. Disconnected or unpaired, it comes back
 * — above everything, at the top of the scroll — because in that state the
 * readings below it are old and the reason they are old is the most useful thing
 * on the screen. It is the one card whose position is a function of state, and
 * that is deliberate rather than a layout accident.
 *
 * ONE FEED FOR THE WHOLE TAB. `useSensorData()` is called here and passed down,
 * so the detail screens read the same live snapshot the cards do and there is
 * one subscription rather than five.
 *
 * ONE SECTION IS NOT THIS PERSON'S. "How fall detection works" closes the
 * scroll, below the trends, and opens a screen of SisFall's own recordings cut
 * into the fall model's windows. It reads no feed, so it is the same in every
 * mode, and it is last because it explains the detector rather than reporting
 * on anybody. EXCEPT WITH NOTHING CONNECTED: then every card is a dash, the
 * explainer is the only real content on the tab, and it moves up to sit under
 * the device card, where a visitor to the demo actually looks.
 *
 * SAMPLE READINGS, ON REQUEST. With a real feed and nothing connected, the
 * device card offers to fill the tab with the mock's readings, and one sample
 * fall, so somebody shown the app can see what it does. Every one is labelled
 * (SampleDataNotice above them all, "Sample fall" on the fall), and the notice
 * has the way back. Nothing is mixed: in sample mode the whole tab reads the
 * mock, and the real feed is left exactly as it was.
 */

/** How far the dashboard scrolls before the header contracts. */
const COMPACT_AFTER = 24;

type Route = {
  name: "dashboard" | "heartRate" | "spo2" | "activity" | "sleep" | "fallWindow" | "fallMoment";
};

export function HealthDashboardScreen({ service }: { service?: SensorService }) {
  // The feed is a parameter so this screen can be rendered against a stub — the
  // same reason every provider in this repo takes its client rather than
  // reaching for one. The app passes nothing and gets the build's own feed.
  // `sampleSince` is when somebody asked for sample readings, and null for the
  // real feed; the sample fall is placed relative to it, so it does not walk.
  const [sampleSince, setSampleSince] = useState<number | null>(null);
  const feed = useSensorData(sampleSince !== null ? mockSensorService : service);
  const [route, setRoute] = useState<Route>({ name: "dashboard" });
  // Survives the overview unmounting while a detail screen is open, so closing
  // one returns to the card it was opened from rather than to the top (§16).
  const scrollTop = useRef(0);

  const open = useCallback((name: Route["name"]) => {
    haptics.impact();
    setRoute({ name });
  }, []);
  const back = useCallback(() => setRoute({ name: "dashboard" }), []);

  if (route.name !== "dashboard") {
    return (
      // Keyed on the route so React remounts — and so the entrance animation
      // replays — when one detail screen is opened directly after another.
      <div
        key={route.name}
        data-motion="enter"
        style={{
          height: "100%",
          animation: `sensor-push-in ${motion.base}ms ${motion.standard} both`,
        }}
      >
        {route.name === "heartRate" && <HeartRateDetailScreen feed={feed} onBack={back} />}
        {route.name === "spo2" && <SpO2DetailScreen feed={feed} onBack={back} />}
        {route.name === "activity" && <ActivityDetailScreen feed={feed} onBack={back} />}
        {route.name === "sleep" && <SleepDetailScreen feed={feed} onBack={back} />}
        {route.name === "fallWindow" && <FallWindowDetailScreen onBack={back} />}
        {route.name === "fallMoment" && (
          <FallMomentScreen onBack={back} notifies={feed.alerts != null} />
        )}
      </div>
    );
  }

  return (
    <Overview
      feed={feed}
      onOpen={open}
      scrollTop={scrollTop}
      sampleSince={sampleSince}
      onSample={(on) => {
        haptics.selection();
        setSampleSince(on ? Date.now() : null);
      }}
    />
  );
}

/**
 * The one fall in sample mode: an hour and a half before sample mode was
 * opened, by the detector watching as it would on a real device. Labelled on
 * the card itself (`FallCard`'s `sample`).
 */
function sampleFall(since: number): FallReport {
  return {
    state: "watching",
    model: "fall_detector_v1",
    lastScoredAt: since,
    falls: [{ at: since - 90 * 60_000 }],
  };
}

function Overview({
  feed,
  onOpen,
  scrollTop,
  sampleSince,
  onSample,
}: {
  feed: SensorFeed;
  onOpen: (route: Route["name"]) => void;
  scrollTop: React.MutableRefObject<number>;
  /** When sample readings were asked for; null on the build's own feed. */
  sampleSince: number | null;
  onSample: (on: boolean) => void;
}) {
  const { colors } = useTheme();
  // Whose dashboard this is: the name the person gave in Settings, or the
  // build's, or none (profile.ts). It used to be a hard-coded "Jatin".
  const name = useDisplayName();
  // Ticks on its own so "last synced 18 min ago" keeps ageing while the feed is
  // silent — which is exactly the state where nothing else would re-render.
  const clock = useNow();
  const now = Math.max(clock, feed.snapshot?.timestamp ?? 0);

  const [compact, setCompact] = useState(scrollTop.current > COMPACT_AFTER);
  const [deviceOpen, setDeviceOpen] = useState(false);

  const unpaired = feed.status === "disconnected" || feed.status === "no-device";
  const sample = sampleSince !== null;
  // Offered only where it changes something: a real feed (the mock is already
  // samples) that is not the phone (whose card says what a phone can count),
  // with nothing connected.
  const canSample = !feed.scripted && feed.source !== "phone" && feed.status === "no-device";
  // With nothing connected the explainer is the tab's one real content, so it
  // moves up under the device card instead of closing the scroll.
  const explainerFirst = canSample && !feed.loading;

  /**
   * NOTHING PAIRED MEANS NO HISTORY EITHER.
   *
   * `service.series()` answers for any metric and any range whether or not a
   * band is connected — it is a record of the past, and the past does not stop
   * existing when the device does. But on THIS screen, with nothing paired,
   * there is no record to show: every live figure is a dash, and a sparkline or
   * a "today's range 55–96 bpm" beside a column of dashes is history from
   * nowhere. So the series are withheld here, once, rather than each card being
   * trusted to remember. (A disconnected band is different: it has readings from
   * earlier today, and they are the reason the dashboard still has something to
   * say.)
   */
  const paired = feed.status !== "no-device";
  const heartRate = paired ? feed.today.heartRate : undefined;

  /**
   * The anomaly card is shown only when the hero is not already saying it.
   *
   * The hero IS the heart rate, and it already carries the delta in its chip
   * ("23 bpm above your recent average"). A card underneath repeating the same
   * figure, the same comparison and the same tap target is the screen telling
   * somebody the same thing three times in 300px — which reads as insistence,
   * and insistence about a vital sign is the one register this product must not
   * reach for. For any other metric the card is the only place the deviation
   * appears, so it stays.
   */
  const showAnomalyCard = feed.anomaly !== null && feed.anomaly.metric !== "heartRate";

  const activity = paired ? feed.service.activity("today").today : null;
  const night = paired ? feed.service.lastNight() : null;
  const trends = paired ? feed.service.trends() : [];

  function onScroll(top: number) {
    scrollTop.current = top;
    // Hysteresis, not a single threshold: a page resting within a pixel or two
    // of the boundary would otherwise flip the header back and forth on every
    // small scroll, which is the one animation nobody can ignore.
    setCompact((was) => (was ? top > COMPACT_AFTER / 2 : top > COMPACT_AFTER));
  }

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        minHeight: 0,
        background: colors.background,
      }}
    >
      <HealthHeader
        name={name}
        scripted={feed.scripted}
        status={feed.status}
        lastSyncedAt={feed.lastSyncedAt}
        now={now}
        availability={feed.availability}
        source={feed.source}
        compact={compact}
        // `refreshing` and not `status === "syncing"`: the mock opens in the
        // syncing state, so the wider condition made the pill announce "Updated
        // just now" on every single load, before anybody had asked for
        // anything. `refreshing` is true for exactly the two things somebody
        // started — a pull-to-refresh and a reconnect — which is what a report
        // of a sync is for. The first read is reported by the skeletons.
        syncing={feed.refreshing}
        onOpenDevice={() => setDeviceOpen(true)}
        onSync={() => void feed.refresh()}
        // The settings menu forces the mock's states by hand as well. A
        // phone's or a real device's state is whatever it reports, so for
        // those the menu has only the real settings.
        actions={
          feed.scripted
            ? {
                onSetStatus: (status) => feed.setScenario({ status }),
                onToggleTemperature: () =>
                  feed.setScenario({ temperature: !feed.availability.temperature }),
                onToggleSleep: () => feed.setScenario({ sleep: !feed.availability.sleep }),
              }
            : undefined
        }
      />

      <PullToRefresh
        onRefresh={() => void feed.refresh()}
        refreshing={feed.refreshing}
        onScroll={onScroll}
        restoreTo={scrollTop.current}
      >
        <main
          style={{
            display: "flex",
            flexDirection: "column",
            gap: space.x3,
            padding: space.x2,
            maxWidth: 520,
            margin: "0 auto",
          }}
        >
          {/* Before anything else, every time: these readings are made up.
              The mock is the default build, and nothing else on the screen
              would tell a viewer its numbers were not somebody's. */}
          {feed.scripted && !feed.loading && (
            <Reveal index={0}>
              <SampleDataNotice onLeave={sample ? () => onSample(false) : undefined} />
            </Reveal>
          )}

          {feed.loading ? (
            <SensorSkeleton />
          ) : feed.source === "phone" ? (
            // A phone measures steps and nothing else on this screen, so it
            // gets the card that says so and the activity it can show. See
            // PhoneSensorCard on why the vitals are not drawn as dashes.
            <>
              <Reveal index={0}>
                <PhoneSensorCard
                  status={feed.status}
                  busy={feed.refreshing}
                  onAllow={() => void feed.reconnect()}
                />
              </Reveal>
              {feed.status !== "no-device" && (
                <Reveal index={1} as="section" aria-label="Activity">
                  <SectionLabel
                    icon={<StepsIcon size={20} />}
                    tint="peach"
                    right={<WalkArt size={48} />}
                  >
                    Activity
                  </SectionLabel>
                  <ActivityCard day={activity} available onOpen={() => onOpen("activity")} />
                </Reveal>
              )}
            </>
          ) : (
            <>
              {/* Above everything, while the server is still asking about
                  something: the most urgent thing on the screen, by the same
                  argument that puts the device card here when it is
                  disconnected (docs/adr/0018). */}
              {feed.alerts != null && feed.alerts.length > 0 && (
                <Reveal index={0}>
                  <AlertBanner alerts={feed.alerts} now={now} />
                </Reveal>
              )}

              {unpaired && (
                <Reveal index={0}>
                  <DeviceCard
                    status={feed.status}
                    lastSyncedAt={feed.lastSyncedAt}
                    now={now}
                    busy={feed.refreshing}
                    onReconnect={() => void feed.reconnect()}
                    onShowSample={canSample ? () => onSample(true) : undefined}
                  />
                </Reveal>
              )}

              {explainerFirst && (
                <Reveal index={1} as="section" aria-label="How fall detection works">
                  <SectionLabel icon={<InfoIcon size={20} />} tint="neutral">
                    How fall detection works
                  </SectionLabel>
                  <FallWindowCard onOpen={() => onOpen("fallWindow")} />
                </Reveal>
              )}

              <Reveal index={unpaired ? 1 : 0}>
                <HeroSnapshot
                  heartRate={feed.snapshot?.heartRate ?? null}
                  baseline={feed.baselines.heartRate ?? null}
                  points={heartRate?.points ?? []}
                  status={feed.status}
                  lastSyncedAt={feed.lastSyncedAt}
                  now={now}
                  anomaly={feed.anomaly}
                  vitalStatus={feed.statuses?.heartRate}
                  onOpen={() => onOpen("heartRate")}
                />
              </Reveal>

              {showAnomalyCard && feed.anomaly !== null && (
                <Reveal index={2}>
                  <AnomalyCard
                    anomaly={feed.anomaly}
                    onOpen={() => onOpen(feed.anomaly?.metric === "spo2" ? "spo2" : "heartRate")}
                  />
                </Reveal>
              )}

              <Reveal index={3}>
                <VitalsGrid
                  snapshot={feed.snapshot}
                  baselines={feed.baselines}
                  seriesToday={
                    paired
                      ? {
                          spo2: feed.today.spo2?.points ?? [],
                          pulseRate: feed.today.pulseRate?.points ?? [],
                        }
                      : {}
                  }
                  heartRateRange={{
                    min: heartRate?.min ?? null,
                    max: heartRate?.max ?? null,
                  }}
                  status={feed.status}
                  lastSyncedAt={feed.lastSyncedAt}
                  now={now}
                  hasTemperature={feed.availability.temperature}
                  anomalyMetric={feed.anomaly?.metric ?? null}
                  statuses={feed.statuses}
                  onOpenMetric={(metric: MetricId) =>
                    onOpen(metric === "spo2" ? "spo2" : "heartRate")
                  }
                />
              </Reveal>

              <Reveal index={4} as="section" aria-label="Activity">
                <SectionLabel
                  icon={<StepsIcon size={20} />}
                  tint="peach"
                  right={<WalkArt size={48} />}
                >
                  Activity
                </SectionLabel>
                <ActivityCard
                  day={activity}
                  available={paired && feed.availability.steps}
                  countsSteps={feed.availability.steps}
                  onOpen={() => onOpen("activity")}
                />
              </Reveal>

              <Reveal index={5} as="section" aria-label="Sleep">
                <SectionLabel
                  icon={<MoonIcon size={20} />}
                  tint="lavender"
                  right={<NightArt size={48} />}
                >
                  Sleep
                </SectionLabel>
                <SleepCard night={night} onOpen={() => onOpen("sleep")} />
              </Reveal>

              {sample && sampleSince !== null && (
                <Reveal index={5} as="section" aria-label="Fall detection, sample">
                  <SectionLabel icon={<ShieldIcon size={20} />} tint="mint">
                    Fall detection
                  </SectionLabel>
                  <FallCard
                    fall={sampleFall(sampleSince)}
                    now={now}
                    sample
                    onOpen={() => onOpen("fallWindow")}
                  />
                </Reveal>
              )}

              {feed.fall != null && (
                <Reveal index={5} as="section" aria-label="Fall detection">
                  <SectionLabel icon={<ShieldIcon size={20} />} tint="mint">
                    Fall detection
                  </SectionLabel>
                  <FallCard
                    fall={feed.fall}
                    now={now}
                    notifies={feed.alerts != null}
                    onOpen={() => onOpen("fallMoment")}
                  />
                  <FallCalibrationCard />
                </Reveal>
              )}

              {feed.motion != null && (
                <Reveal index={5} as="section" aria-label="Motion">
                  <SectionLabel icon={<MotionIcon size={20} />} tint="neutral">
                    Motion
                  </SectionLabel>
                  <MotionCard motion={feed.motion} now={now} />
                </Reveal>
              )}

              {/* Trends are a week of the person's own record. With nothing
                  paired there is no record, and a week's averages rendered
                  beside four dashes would be four numbers from nowhere. A
                  feed that keeps no week (the device's) has none to show. */}
              {trends.length > 0 && (
                <Reveal index={6} as="section" aria-label="Trends">
                  <SectionLabel icon={<TrendIcon size={20} />} tint="accent">
                    This week
                  </SectionLabel>
                  <TrendGrid trends={trends} />
                </Reveal>
              )}
            </>
          )}

          {!feed.loading && !explainerFirst && (
            <Reveal index={7} as="section" aria-label="How fall detection works">
              <SectionLabel icon={<InfoIcon size={20} />} tint="neutral">
                How fall detection works
              </SectionLabel>
              <FallWindowCard onOpen={() => onOpen("fallWindow")} />
            </Reveal>
          )}
        </main>
      </PullToRefresh>

      {deviceOpen && (
        <DeviceSheet
          scripted={feed.scripted}
          status={feed.status}
          lastSyncedAt={feed.lastSyncedAt}
          batteryPercent={feed.batteryPercent}
          now={now}
          availability={feed.availability}
          source={feed.source}
          busy={feed.refreshing}
          onReconnect={() => void feed.reconnect()}
          onSync={() => void feed.refresh()}
          onClose={() => setDeviceOpen(false)}
        />
      )}
    </div>
  );
}
