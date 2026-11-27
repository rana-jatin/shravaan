import { useEffect, useState } from "react";
import type { FallWindowData } from "../services/fallWindows";

/**
 * The SisFall sample windows, loaded on first use.
 *
 * A CHUNK OF ITS OWN. The file is ~180 KB of samples (about a third of that
 * over the wire), and nothing above it on the health overview needs any of it,
 * so it is a dynamic import: Vite splits it out, the overview's own cards paint
 * first, and the detail screen finds it already cached because the overview's
 * card asked for it.
 *
 * A failed load is forgotten, so the next screen to ask tries again rather than
 * inheriting a rejection from a moment the network was down.
 */

let pending: Promise<FallWindowData> | null = null;

export function loadFallWindows(): Promise<FallWindowData> {
  pending ??= import("../data/fall-windows.json").then((m) => m.default as FallWindowData);
  return pending;
}

export function useFallWindows(): { data: FallWindowData | null; failed: boolean } {
  const [data, setData] = useState<FallWindowData | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    loadFallWindows().then(
      (loaded) => {
        if (live) setData(loaded);
      },
      () => {
        pending = null;
        if (live) setFailed(true);
      },
    );
    return () => {
      live = false;
    };
  }, []);
  return { data, failed };
}
