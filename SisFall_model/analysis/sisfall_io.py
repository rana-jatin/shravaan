"""Shared loading / conversion helpers for the SisFall dataset."""
import io
import os
import re
import numpy as np
import pandas as pd

DATASET = r"c:\Users\Lenovo\Desktop\Semester_Project\SisFall_model\SisFall_dataset"
OUT = r"c:\Users\Lenovo\Desktop\Semester_Project\SisFall_model\analysis\out"

FS = 200.0  # Hz, stated in the Readme

# bits -> physical units.  [(2*Range)/(2^Resolution)] * raw
ADXL_G = (2 * 16.0) / (2 ** 13)          # 0.00390625 g/bit   (+-16 g, 13 bit)
MMA_G = (2 * 8.0) / (2 ** 14)            # 0.0009765625 g/bit (+-8 g, 14 bit)
ITG_DPS = (2 * 2000.0) / (2 ** 16)       # 0.06103515625 dps/bit (+-2000 dps, 16 bit)

SCALE = np.array([ADXL_G, ADXL_G, ADXL_G,
                  ITG_DPS, ITG_DPS, ITG_DPS,
                  MMA_G, MMA_G, MMA_G], dtype=np.float64)

COLS = ["ADXL_x", "ADXL_y", "ADXL_z",
        "ITG_x", "ITG_y", "ITG_z",
        "MMA_x", "MMA_y", "MMA_z"]

# full-scale codes per channel (signed two's complement)
SAT = np.array([4095, 4095, 4095, 32767, 32767, 32767, 8191, 8191, 8191], dtype=np.int64)
SAT_LO = np.array([-4096, -4096, -4096, -32768, -32768, -32768, -8192, -8192, -8192],
                  dtype=np.int64)

FNAME_RE = re.compile(r"^([DF]\d{2})_(S[AE]\d{2})_R(\d{2})\.txt$", re.IGNORECASE)

ADL_NAMES = {
    "D01": "Walking slowly", "D02": "Walking quickly",
    "D03": "Jogging slowly", "D04": "Jogging quickly",
    "D05": "Stairs up/down slowly", "D06": "Stairs up/down quickly",
    "D07": "Sit half-height chair slow", "D08": "Sit half-height chair quick",
    "D09": "Sit low chair slow", "D10": "Sit low chair quick",
    "D11": "Try to get up, collapse into chair", "D12": "Sit -> lie slowly -> sit",
    "D13": "Sit -> lie quickly -> sit", "D14": "Back -> lateral -> back",
    "D15": "Bend at knees and get up", "D16": "Bend without bending knees",
    "D17": "Get into/out of a car", "D18": "Stumble while walking",
    "D19": "Gentle jump (reach high object)",
}
FALL_NAMES = {
    "F01": "Fwd fall walking (slip)", "F02": "Bwd fall walking (slip)",
    "F03": "Lateral fall walking (slip)", "F04": "Fwd fall walking (trip)",
    "F05": "Fwd fall jogging (trip)", "F06": "Vertical fall walking (faint)",
    "F07": "Fall walking, hands on table (faint)", "F08": "Fwd fall getting up",
    "F09": "Lateral fall getting up", "F10": "Fwd fall sitting down",
    "F11": "Bwd fall sitting down", "F12": "Lateral fall sitting down",
    "F13": "Fwd fall while sitting (faint)", "F14": "Bwd fall while sitting (faint)",
    "F15": "Lateral fall while sitting (faint)",
}
ACT_NAMES = {**ADL_NAMES, **FALL_NAMES}

# expected trial counts from the Readme
EXPECTED_TRIALS = {c: (1 if c in ("D01", "D02", "D03", "D04") else 5) for c in ADL_NAMES}
EXPECTED_TRIALS.update({c: 5 for c in FALL_NAMES})

DURATION_S = {"D01": 100, "D02": 100, "D03": 100, "D04": 100, "D05": 25, "D06": 25,
              "D07": 12, "D08": 12, "D09": 12, "D10": 12, "D11": 12, "D12": 12,
              "D13": 12, "D14": 12, "D15": 12, "D16": 12, "D17": 25, "D18": 12,
              "D19": 12}
DURATION_S.update({c: 15 for c in FALL_NAMES})

SUBJECTS = pd.DataFrame(
    [("SA01", 26, 165, 53.0, "F"), ("SA02", 23, 176, 58.5, "M"), ("SA03", 19, 156, 48.0, "F"),
     ("SA04", 23, 170, 72.0, "M"), ("SA05", 22, 172, 69.5, "M"), ("SA06", 21, 169, 58.0, "M"),
     ("SA07", 21, 156, 63.0, "F"), ("SA08", 21, 149, 41.5, "F"), ("SA09", 24, 165, 64.0, "M"),
     ("SA10", 21, 177, 67.0, "M"), ("SA11", 19, 170, 80.5, "M"), ("SA12", 25, 153, 47.0, "F"),
     ("SA13", 22, 157, 55.0, "F"), ("SA14", 27, 160, 46.0, "F"), ("SA15", 25, 160, 52.0, "F"),
     ("SA16", 20, 169, 61.0, "F"), ("SA17", 23, 182, 75.0, "M"), ("SA18", 23, 181, 73.0, "M"),
     ("SA19", 30, 170, 76.0, "M"), ("SA20", 30, 150, 42.0, "F"), ("SA21", 30, 183, 68.0, "M"),
     ("SA22", 19, 158, 50.5, "F"), ("SA23", 24, 156, 48.0, "F"),
     ("SE01", 71, 171, 102.0, "M"), ("SE02", 75, 150, 57.0, "F"), ("SE03", 62, 150, 51.0, "F"),
     ("SE04", 63, 160, 59.0, "F"), ("SE05", 63, 165, 72.0, "M"), ("SE06", 60, 163, 79.0, "M"),
     ("SE07", 65, 168, 76.0, "M"), ("SE08", 68, 163, 72.0, "F"), ("SE09", 66, 167, 65.0, "M"),
     ("SE10", 64, 156, 66.0, "F"), ("SE11", 66, 169, 63.0, "F"), ("SE12", 69, 164, 56.5, "M"),
     ("SE13", 65, 171, 72.5, "M"), ("SE14", 67, 163, 58.0, "M"), ("SE15", 64, 150, 50.0, "F")],
    columns=["subject", "age", "height_cm", "weight_kg", "gender"])
SUBJECTS["bmi"] = SUBJECTS.weight_kg / (SUBJECTS.height_cm / 100.0) ** 2


def parse_name(fname):
    m = FNAME_RE.match(fname)
    if not m:
        return None
    code, subj, trial = m.group(1).upper(), m.group(2).upper(), int(m.group(3))
    return dict(file=fname, code=code, subject=subj, trial=trial,
                group=subj[:2], is_fall=code.startswith("F"),
                activity=ACT_NAMES.get(code, "?"))


def load_raw(path):
    """Return (int array Nx9, diagnostics dict). Tolerant of the trailing ';'
    and of malformed rows."""
    with open(path, "rb") as fh:
        blob = fh.read()
    diag = {"n_bytes": len(blob), "bad_rows": 0, "has_crlf": b"\r\n" in blob,
            "trailing_semicolon": blob.rstrip().endswith(b";")}
    clean = blob.replace(b";", b"").replace(b"\x00", b"")
    try:
        df = pd.read_csv(io.BytesIO(clean), header=None, sep=",",
                         skipinitialspace=True, engine="c",
                         names=COLS, dtype=str, keep_default_na=False)
    except Exception as exc:  # pragma: no cover
        diag["error"] = repr(exc)
        return None, diag
    num = df.apply(pd.to_numeric, errors="coerce").to_numpy(dtype=np.float64)
    bad = ~np.isfinite(num).all(axis=1)
    diag["bad_rows"] = int(bad.sum())
    diag["n_rows_raw"] = int(num.shape[0])
    num = num[~bad]
    return num.astype(np.int64), diag


def to_units(raw):
    """bits -> [g, g, g, dps, dps, dps, g, g, g]"""
    return raw.astype(np.float64) * SCALE


def smv(a3):
    return np.sqrt((a3 ** 2).sum(axis=1))
