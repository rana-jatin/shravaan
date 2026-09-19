"""Score W-0's candidate detectors on real recordings.

    python pi/w0/evaluate.py --data w0-data                  # help, against today's path
    python pi/w0/evaluate.py --data w0-data --set wake       # the wake phrase candidates
    python pi/w0/evaluate.py --data w0-data --pretrained hey_jarvis   # harness check

HELP (docs/w0-help-detection.md). Does the detector catch the calls for help
in w0-data/help/ as often as today's always-on path did (`npm run
w0:baseline -w ai`), without waking too often on w0-data/background/test/?

WAKE (docs/w0-wake-phrase.md). A wake phrase is new, so there is no today to
beat. Each candidate is reported at the lowest threshold whose false wakes
stay within --max-fa-per-day, on three numbers: how many of its own clips it
caught, per position; how many near misses (the `not-…` clips — "Shravan ka
mahina", "okay, theek hai") woke it; and false wakes per 24 h on the
household audio. Then all of them switched on together, in case more than one
is kept. Choosing is the owner's call; this prints what it is made on.

HOW IT IS SCORED, so the number means what it says:

- A clip is CAUGHT at a threshold if the score crosses it anywhere between the
  start of the clip and half a second after it — the detector runs
  continuously on the device, so any frame in that span would open the stream.
- A background file is streamed start to finish, and a crossing is a FALSE
  WAKE. What happens next on the device decides how they are counted: a wake
  opens the stream, nobody speaks, and the server closes it after
  LISTEN_IDLE_MS. Crossings inside that window change nothing, so they are the
  same wake, and the window is measured from the wake itself. (Measuring it
  from the last crossing instead counted a detector that fires without pause
  as ONE wake. The first version did that, and read best at its worst
  threshold.)
- The OPERATING POINT is the lowest threshold (so the highest recall) at and
  above which false wakes stay within budget. A false wake on the help set
  costs one short ASR window — the reviewed table decides whether anybody is
  alerted — so its budget is about how much of the household reaches Sarvam.
  A false wake on the wake set makes the companion answer the television,
  which is how a device gets unplugged; its budget is per day.
- A FALSE-WAKE RATE IS ONLY AS GOOD AS THE HOURS BEHIND IT. None in two hours
  is consistent with up to 36 a day, so the wake report prints the 95% upper
  bound beside every rate. Showing "at most one a day" takes about three days
  of household audio with no false wake in it.
- Help groups are `<language> · <position>`, the keys w0-baseline.ts reports,
  so the two line up. The help detector PASSES W-0 only if it matches or beats
  the baseline in every group. Averages hide the floor, and the floor is the
  point.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
from common import (  # noqa: E402
    FRAME,
    RATE,
    WINDOW,
    data_dir,
    feature_extractor,
    help_clips,
    list_wavs,
    load_wav,
    quiet,
    utf8_output,
    wake_clips,
    windows,
)

#: How long a false wake keeps the stream open: LISTEN_IDLE_MS's default. A
#: crossing inside it is the same wake.
OPEN_S = 10.0
TAIL_S = 0.5
THRESHOLDS = [round(t, 2) for t in np.arange(0.05, 1.0, 0.05)]
#: W0_POSITIONS in ai/scripts/w0-phrases.ts, nearest first.
POSITIONS = ["1m", "3m", "floor", "next-room"]


def pretrained_scorer(name: str):
    """An openWakeWord model, run on the same windows — to check the harness."""
    import onnxruntime as ort
    import openwakeword
    from openwakeword.utils import download_models

    models = Path(openwakeword.__file__).parent / "resources" / "models"
    path = next(iter(sorted(models.glob(f"{name}*.onnx"))), None)
    if path is None:
        download_models(model_names=[name])
        path = next(iter(sorted(models.glob(f"{name}*.onnx"))))
    sess = ort.InferenceSession(str(path), providers=["CPUExecutionProvider"])
    inp = sess.get_inputs()[0].name

    def score(X: np.ndarray) -> np.ndarray:
        x = X.reshape(-1, WINDOW, 96).astype(np.float32)
        return np.concatenate([sess.run(None, {inp: x[i : i + 1]})[0].reshape(-1) for i in range(len(x))])

    return score, f"pretrained:{path.name}"


def joblib_scorer(path: Path):
    """A head trained by train.py: (score, label, meta)."""
    import joblib

    bundle = joblib.load(path)
    model = bundle["model"]
    return (lambda X: model.predict_proba(X)[:, 1]), str(path), bundle.get("meta", {})


def clip_windows(feats, path: Path) -> np.ndarray:
    """Every window the device would score while this clip plays, and half a
    second after."""
    audio = load_wav(path)
    return np.stack(list(windows(feats, np.concatenate([audio, quiet(TAIL_S)]))))


def background_scores(feats, root: Path, scorers) -> tuple[list[list[np.ndarray]], float]:
    """Per scorer, one score per 80 ms for every background/test file. Each
    file's features are computed once and handed to every scorer."""
    per: list[list[np.ndarray]] = [[] for _ in scorers]
    hours = 0.0
    for path in list_wavs(root / "background" / "test"):
        audio = load_wav(path)
        hours += len(audio) / RATE / 3600
        W = np.stack(list(windows(feats, audio, warmup=audio[: int(1.5 * RATE)])))
        for k, score in enumerate(scorers):
            per[k].append(score(W))
    return per, hours


def wakes_in(mask: np.ndarray) -> int:
    """Wakes, each holding the stream open for OPEN_S from the moment it fired."""
    frames_per_s = RATE / FRAME
    n, opened = 0, -1e9
    for i in np.flatnonzero(mask):
        if (i - opened) / frames_per_s >= OPEN_S:
            n += 1
            opened = i
    return n


def lowest_within(sweep: list[dict], key: str, budget: float) -> dict | None:
    """The lowest threshold from which EVERY higher one is within budget, so a
    single lucky threshold in a noisy sweep cannot be chosen."""
    op = None
    for s in reversed(sweep):
        if s[key] is None or s[key] > budget:
            break
        op = s
    return op


def upper95_per_day(k: int, hours: float) -> float:
    """The exact one-sided 95% Poisson bound on a rate seen as k in `hours`."""
    from scipy.stats import chi2

    return float(chi2.ppf(0.95, 2 * (k + 1)) / 2 / hours * 24)


def by_position(groups: set[str]) -> list[str]:
    return sorted(groups, key=lambda g: (POSITIONS.index(g) if g in POSITIONS else len(POSITIONS), g))


def pct(hit: int, n: int) -> str:
    return f"{hit}/{n} ({round(100 * hit / n)}%)" if n else "—"


def write_report(root: Path, name: str, payload: dict) -> None:
    stamp = time.strftime("%Y-%m-%dT%H-%M-%S")
    out = root / "reports" / f"{name}-{stamp}.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"\nreport: {out}")


# ── help ─────────────────────────────────────────────────────────────────────


def latest_baseline(root: Path) -> dict | None:
    found = sorted((root / "reports").glob("baseline-help-*.summary.json"))
    return json.loads(found[-1].read_text(encoding="utf-8")) | {"file": found[-1].name} if found else None


def evaluate_help(args, root: Path, feats) -> int:
    if args.pretrained:
        score, label = pretrained_scorer(args.pretrained)
    else:
        score, label, _ = joblib_scorer(Path(args.model) if args.model else root / "models" / "help.joblib")

    clips, odd = help_clips(root / "help")
    for p in odd:
        print(f"   skipping {p}: not <lang>/<speaker>__<phrase>__<position>__<take>.wav")
    if not clips:
        print(f"no help recordings under {root / 'help'} — npm run w0:record -w ai")
        return 1

    # The best score anywhere the stream would have opened.
    peaks = {c: float(np.max(score(clip_windows(feats, c.path)))) for c in clips}
    (bg_scores,), hours = background_scores(feats, root, [score])
    groups = sorted({c.group for c in clips})

    def recall(t: float, group: str | None = None) -> tuple[int, int]:
        sel = [c for c in clips if group is None or c.group == group]
        return int(sum(peaks[c] >= t for c in sel)), len(sel)

    def fa_per_hour(t: float) -> float | None:
        return sum(wakes_in(s >= t) for s in bg_scores) / hours if hours > 0 else None

    print(f"\nDetector: {label}")
    print(f"{len(clips)} help clips, {hours:.2f} h of background/test\n")
    print(f"{'threshold':>9}  {'recall':>14}  {'false wakes/h':>13}  {'sent min/h':>10}")
    sweep = []
    for t in THRESHOLDS:
        hit, n = recall(t)
        fa = fa_per_hour(t)
        sent = None if fa is None else min(60.0, fa * OPEN_S / 60)
        sweep.append({"threshold": t, "caught": hit, "clips": n, "fa_per_hour": fa, "sent_min_per_hour": sent})
        fa_s = "—" if fa is None else f"{fa:.2f}"
        sent_s = "—" if sent is None else f"{sent:.1f}"
        print(f"{t:>9.2f}  {hit:>5}/{n:<4} {100 * hit / n:>3.0f}%  {fa_s:>13}  {sent_s:>10}")

    op = None
    if hours == 0:
        print(
            "\nNo background/test audio, so no false-wake number and no operating point.\n"
            "Record some: npm run w0:record -w ai -- --background=<label> --split=test --minutes=60"
        )
    else:
        op = lowest_within(sweep, "fa_per_hour", args.max_fa_per_hour)

    verdict = None
    rows = []
    if op:
        t = op["threshold"]
        base = latest_baseline(root)
        print(f"\nOperating point: threshold {t} — {op['fa_per_hour']:.2f} false wakes/h (budget {args.max_fa_per_hour})")
        if base:
            print(f"Against today's path ({base['file']}, seed {base.get('language')}):\n")
        print(f"   {'group':<22} {'detector':>14} {'today':>14}")
        below = []
        for g in groups:
            hit, n = recall(t, g)
            b = (base or {}).get("summary", {}).get(g)
            bt = pct(b["hit"], b["total"]) if b else "—"
            mark = ""
            if b and hit / n < b["hit"] / b["total"]:
                below.append(g)
                mark = "  ← below today"
            print(f"   {g:<22} {pct(hit, n):>14} {bt:>14}{mark}")
            rows.append({"group": g, "caught": hit, "clips": n, "baseline": b})
        if base:
            verdict = "meets today's path in every group" if not below else f"below today's path in: {', '.join(below)}"
            print(f"\nW-0: {verdict}")
        else:
            print("\nNo baseline report yet — run `npm run w0:baseline -w ai` to compare against today.")
    elif hours > 0:
        print(f"\nNo threshold keeps false wakes within {args.max_fa_per_hour}/h. That is a result, not a bug.")

    missed = sorted((c for c in clips if op and peaks[c] < op["threshold"]), key=lambda c: peaks[c])
    if missed:
        print("\nMissed at the operating point (lowest score first):")
        for c in missed[:15]:
            print(f"   {peaks[c]:.2f}  {c.path.relative_to(root)}")

    write_report(
        root,
        "detector",
        {
            "detector": label,
            "background_hours": hours,
            "max_fa_per_hour": args.max_fa_per_hour,
            "sweep": sweep,
            "operating_point": op,
            "groups": rows,
            "verdict": verdict,
            "clips": [{"path": str(c.path.relative_to(root)), "group": c.group, "peak": peaks[c]} for c in clips],
        },
    )
    return 0


# ── wake ─────────────────────────────────────────────────────────────────────


def evaluate_wake(args, root: Path, feats) -> int:
    # (phrase the clips are named by, score, label)
    detectors = []
    if args.pretrained:
        if not args.phrase:
            print("--pretrained with --set wake needs --phrase: which clips it should catch")
            return 1
        score, label = pretrained_scorer(args.pretrained)
        detectors.append((args.phrase, score, label))
    else:
        paths = [Path(args.model)] if args.model else sorted((root / "models").glob("wake-*.joblib"))
        for path in paths:
            score, label, meta = joblib_scorer(path)
            phrase = meta.get("phrase") or path.stem.removeprefix("wake-")
            if args.phrase is None or phrase == args.phrase:
                detectors.append((phrase, score, label))
    if not detectors:
        print(f"no wake models under {root / 'models'} — python pi/w0/train.py --data {root} --set wake")
        return 1

    clips, odd = wake_clips(root / "wake")
    for p in odd:
        print(f"   skipping {p}: not wake/<speaker>__<phrase>__<position>__<take>.wav")
    near = [c for c in clips if c.near_miss]

    peaks: dict[str, dict] = {ph: {} for ph, _, _ in detectors}
    for c in clips:
        W = clip_windows(feats, c.path)
        for ph, score, _ in detectors:
            peaks[ph][c] = float(np.max(score(W)))
    bg, hours = background_scores(feats, root, [s for _, s, _ in detectors])

    def fa_per_day(masks: list[np.ndarray]) -> tuple[int, float | None]:
        k = sum(wakes_in(m) for m in masks)
        return k, (k / hours * 24 if hours > 0 else None)

    results = []
    for (ph, _, label), scores in zip(detectors, bg):
        pos = [c for c in clips if c.phrase == ph]
        print(f"\n══ {ph}  ({label})")
        print(f"{len(pos)} clips of it, {len(near)} near misses, {hours:.2f} h of background/test\n")
        if not pos:
            print(f"   no recordings of {ph} — npm run w0:record -w ai -- --set=wake --speaker=… --position=…")
        print(f"{'threshold':>9}  {'caught':>14}  {'near misses woke it':>19}  {'false wakes/24h':>15}")
        sweep = []
        for t in THRESHOLDS:
            hit = int(sum(peaks[ph][c] >= t for c in pos))
            woke = int(sum(peaks[ph][c] >= t for c in near))
            k, rate = fa_per_day([s >= t for s in scores])
            sweep.append({"threshold": t, "caught": hit, "clips": len(pos), "near_woke": woke, "fa": k, "fa_per_day": rate})
            print(f"{t:>9.2f}  {pct(hit, len(pos)):>14}  {pct(woke, len(near)):>19}  {'—' if rate is None else f'{rate:.1f}':>15}")

        op = lowest_within(sweep, "fa_per_day", args.max_fa_per_day) if hours > 0 else None
        row: dict = {"phrase": ph, "detector": label, "sweep": sweep, "operating_point": op}
        if hours == 0:
            print(
                "\nNo background/test audio, so no false-wake number and no operating point.\n"
                "Record some: npm run w0:record -w ai -- --background=<label> --split=test --minutes=60"
            )
        elif op is None:
            print(f"\nNo threshold keeps false wakes within {args.max_fa_per_day} a day. That is a result, not a bug.")
        else:
            t = op["threshold"]
            upper = upper95_per_day(op["fa"], hours)
            print(
                f"\nOperating point: threshold {t} — {op['fa']} false wake(s) in {hours:.1f} h = "
                f"{op['fa_per_day']:.1f}/24 h (95% upper bound {upper:.1f}; budget {args.max_fa_per_day})"
            )
            per_group = {}
            for g in by_position({c.group for c in pos}):
                sel = [c for c in pos if c.group == g]
                per_group[g] = [int(sum(peaks[ph][c] >= t for c in sel)), len(sel)]
                print(f"   {g:<12} {pct(*per_group[g]):>14}")
            woke = sorted((c for c in near if peaks[ph][c] >= t), key=lambda c: -peaks[ph][c])
            if woke:
                print("   near misses that woke it:")
                for c in woke[:15]:
                    print(f"      {peaks[ph][c]:.2f}  {c.path.relative_to(root)}")
            missed = sorted((c for c in pos if peaks[ph][c] < t), key=lambda c: peaks[ph][c])
            if missed:
                print("   missed (lowest score first):")
                for c in missed[:10]:
                    print(f"      {peaks[ph][c]:.2f}  {c.path.relative_to(root)}")
            row |= {"groups": per_group, "fa_upper95_per_day": upper, "near_woke": [str(c.path.relative_to(root)) for c in woke]}
        results.append(row)

    # ── every candidate switched on at once, each at its own operating point ──
    combined = None
    if len(detectors) > 1 and hours > 0 and all(r["operating_point"] for r in results):
        ts = [r["operating_point"]["threshold"] for r in results]
        masks = [np.logical_or.reduce([bg[d][f] >= ts[d] for d in range(len(detectors))]) for f in range(len(bg[0]))]
        k, rate = fa_per_day(masks)
        woke = sum(any(peaks[ph][c] >= t for (ph, _, _), t in zip(detectors, ts)) for c in near)
        combined = {"fa": k, "fa_per_day": rate, "fa_upper95_per_day": upper95_per_day(k, hours), "near_woke": int(woke)}
        print(
            f"\n══ all {len(detectors)} switched on together: {k} false wake(s) = {rate:.1f}/24 h "
            f"(95% upper bound {combined['fa_upper95_per_day']:.1f}); near misses woke it {pct(woke, len(near))}"
        )

    print("\nSummary, at each phrase's operating point:")
    print(f"   {'phrase':<18} {'caught':>14} {'worst position':>22} {'near misses':>12} {'false wakes/24h':>22}")
    for r in results:
        op = r["operating_point"]
        if not op:
            print(f"   {r['phrase']:<18} {'no operating point':>14}")
            continue
        worst = min(r["groups"].items(), key=lambda kv: kv[1][0] / kv[1][1] if kv[1][1] else 1, default=None)
        worst_s = f"{worst[0]} {pct(*worst[1])}" if worst else "—"
        fa_s = f"{op['fa_per_day']:.1f} (≤ {r['fa_upper95_per_day']:.1f})"
        print(
            f"   {r['phrase']:<18} {pct(op['caught'], op['clips']):>14} {worst_s:>22} "
            f"{pct(op['near_woke'], len(near)):>12} {fa_s:>22}"
        )

    write_report(
        root,
        "wake",
        {
            "background_hours": hours,
            "max_fa_per_day": args.max_fa_per_day,
            "near_miss_clips": len(near),
            "candidates": results,
            "all_on": combined,
            "clips": [
                {"path": str(c.path.relative_to(root)), "phrase": c.phrase, "position": c.position}
                | {f"peak:{ph}": peaks[ph][c] for ph, _, _ in detectors}
                for c in clips
            ],
        },
    )
    return 0


def main() -> int:
    utf8_output()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--data")
    ap.add_argument("--set", choices=["help", "wake"], default="help")
    ap.add_argument("--model")
    ap.add_argument("--phrase", help="wake only: one candidate, or which clips a --pretrained model should catch")
    ap.add_argument("--pretrained", help="an openWakeWord model name, to check the harness itself")
    ap.add_argument("--max-fa-per-hour", type=float, default=1.0, help="help: the false-wake budget")
    ap.add_argument(
        "--max-fa-per-day",
        type=float,
        default=1.0,
        help="wake: the false-wake budget — a proposal, and the owner's to set",
    )
    args = ap.parse_args()

    root = data_dir(args.data)
    feats = feature_extractor()
    return evaluate_wake(args, root, feats) if args.set == "wake" else evaluate_help(args, root, feats)


if __name__ == "__main__":
    sys.exit(main())
