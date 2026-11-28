"""What SisFall's windows usually measure: the reference a fall is explained against.

    python src/reference.py          (from SisFall_model/; needs data/windows.parquet)

writes ``models/everyday_reference.json``, which pi/pi_client/fall/reasons.py
reads to say why the detector flagged a window.

TWO POPULATIONS, BOTH FROM THE TRAINING TABLE. "Everyday" is every window of
every activity trial (the D codes: walking, sitting, jogging, stumbling and the
rest), on the training grid, so it is what the model was shown as not-a-fall.
"Falls" is every window labelled positive, its centre within POS_HALFWIDTH_S
of an impact, so it is what the model was shown as a fall. Windows of a fall
trial far from its impact are in neither: they are somebody standing before a
fall, and counting them as everyday would quietly make "everyday" mean
"standing".

WHAT THE FILE HOLDS, per feature in ``preprocess.FEATURE_NAMES`` order: the
everyday median, which reasons.py substitutes for a part of a window to ask
whether the model would still have flagged it, and the everyday 90th
percentile and the falls' interquartile range, which the phone prints beside
a measurement so "92 degrees" has something to be compared with.

NOT A THRESHOLD. Nothing here decides anything; the model does. These are
descriptions of somebody else's recordings, and the phone says so.
"""
from __future__ import annotations

import json
import os
import sys

import pandas as pd

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import preprocess as P  # noqa: E402  -- the one and only preprocessing implementation

OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                   "models", "everyday_reference.json")


def quantile(frame: pd.DataFrame, q: float) -> dict[str, float]:
    return {k: round(float(v), 4) for k, v in frame[P.FEATURE_NAMES].quantile(q).items()}


def main() -> None:
    table = pd.read_parquet(P.PARQUET_PATH)
    everyday = table[~table["is_fall_trial"]]
    falls = table[table["label"] == 1]
    out = {
        "source": "data/windows.parquet (preprocess.build_dataset), training grid",
        "feature_names": list(P.FEATURE_NAMES),
        "everyday": {
            "what": "every window of every activity (D) trial",
            "trials": int(everyday["trial_id"].nunique()),
            "windows": int(len(everyday)),
            "p50": quantile(everyday, 0.5),
            "p90": quantile(everyday, 0.9),
        },
        "falls": {
            "what": "every window labelled a fall: centre within "
                    f"{P.POS_HALFWIDTH_S} s of the impact",
            "trials": int(falls["trial_id"].nunique()),
            "windows": int(len(falls)),
            "p25": quantile(falls, 0.25),
            "p75": quantile(falls, 0.75),
        },
    }
    # LF on every platform: the repo's formatter checks this file too.
    with open(OUT, "w", encoding="utf-8", newline="\n") as fh:
        json.dump(out, fh, indent=2)
        fh.write("\n")
    print(f"wrote {OUT}: {out['everyday']['windows']:,} everyday windows from "
          f"{out['everyday']['trials']} trials, {out['falls']['windows']:,} fall windows "
          f"from {out['falls']['trials']} trials")


if __name__ == "__main__":
    main()
