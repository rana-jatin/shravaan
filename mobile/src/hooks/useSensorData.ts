import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { defaultSensorService } from "../services/sensorSource";
import type { MetricId, Scenario, SensorService, SensorState, Series } from "../types/sensors";

/**
 * The one place the UI meets the feed.
 *
 * Every component below this takes plain values as props and none of them import
 * the service, so choosing a feed is services/sensorSource.ts and nothing
 * else: the mock, this phone, or one day a band's own client. That is the same
 * injectable-boundary rule the server side of this repo follows for providers,
 * and it is why the dashboard can be built and looked at without a band.
 */

export type SensorFeed = SensorState & {
  service: SensorService;
  refreshing: boolean;
  refresh: () => Promise<void>;
  reconnect: () => Promise<void>;
  setScenario: (patch: Partial<Scenario>) => void;
  /**
   * Today's series for each vital: the points a sparkline draws, and the min,
   * max and mean the supporting strip reads.
   *
   * Recomputed once a minute rather than on every tick. The live value moves
   * every three seconds and should; the shape of the day behind it does not, and
   * a sparkline redrawing itself at 0.3Hz would be the "continuous animation"
   * §17 rules out — arriving through the component least able to justify it.
   */
  today: Partial<Record<MetricId, Series>>;
  /**
   * THIS PERSON'S OWN BASELINE: the mean of each vital over the past week.
   *
   * It is what every "within your usual range" on the screen is measured
   * against, and it is a week rather than today-so-far on purpose. Today's mean
   * at 7am is one reading compared with itself, so a card would announce
   * "steady" on no evidence and then start reporting deviations from a figure
   * that is itself still settling. A week is a baseline; a morning is not.
   *
   * It is also the only comparison this client is entitled to make. A clinical
   * band would be a second opinion, and those live in the Python service and
   * nowhere else.
   */
  baselines: Partial<Record<MetricId, number>>;
};

const METRICS: MetricId[] = ["heartRate", "spo2", "pulseRate", "temperature"];

export function useSensorData(service: SensorService = defaultSensorService()): SensorFeed {
  const [state, setState] = useState<SensorState>(() => service.getState());
  const [refreshing, setRefreshing] = useState(false);
  const inFlight = useRef(false);

  useEffect(() => {
    const unsubscribe = service.subscribe(setState);
    const stop = service.start();
    setState(service.getState());
    return () => {
      unsubscribe();
      stop();
    };
  }, [service]);

  const refresh = useCallback(async () => {
    // Two pulls that overlap would leave the spinner owned by whichever settled
    // last. One at a time, and the second is a no-op rather than a queue.
    if (inFlight.current) return;
    inFlight.current = true;
    setRefreshing(true);
    try {
      await service.refresh();
    } finally {
      inFlight.current = false;
      setRefreshing(false);
    }
  }, [service]);

  const reconnect = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setRefreshing(true);
    try {
      await service.reconnect();
    } finally {
      inFlight.current = false;
      setRefreshing(false);
    }
  }, [service]);

  const setScenario = useCallback(
    (patch: Partial<Scenario>) => {
      service.setScenario(patch);
    },
    [service],
  );

  const minuteBucket = state.snapshot ? Math.floor(state.snapshot.timestamp / 60_000) : 0;

  const today = useMemo(() => {
    const byMetric: Partial<Record<MetricId, Series>> = {};
    for (const metric of METRICS) byMetric[metric] = service.series(metric, "today");
    return byMetric;
    // `minuteBucket` is the dependency on purpose: it stands in for "the day so
    // far", which is what these series describe.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the service's answer changes with the clock, which the rule cannot see
  }, [service, minuteBucket]);

  const baselines = useMemo(() => {
    const averages: Partial<Record<MetricId, number>> = {};
    for (const metric of METRICS) {
      const average = service.series(metric, "week").average;
      if (average !== null) averages[metric] = average;
    }
    return averages;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the service's answer changes with the clock, which the rule cannot see
  }, [service, minuteBucket]);

  return { ...state, service, refreshing, refresh, reconnect, setScenario, today, baselines };
}

/**
 * A clock that ticks only as often as the words it drives change.
 *
 * "Last synced 18 min ago" needs to age even when no reading arrives — which is
 * exactly the disconnected case, where the feed is silent by definition. Half a
 * minute is enough to keep the phrase honest without waking the tree.
 */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}
