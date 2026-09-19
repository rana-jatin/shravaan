"""A speaker embedding for a short clip: 3D-Speaker's CAM++, on onnxruntime.

ADR 0015 §8 names WeSpeaker or 3D-Speaker CAM++ as the starting point. This is
the second, in the export sherpa-onnx publishes
(`3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx`). It was trained
on some 200,000 Chinese and English speakers. That is not an elderly Indian
speaker in a kitchen, and nobody has measured it on one: W-0 item 6 was skipped.

THE FEATURES FOLLOW THE MODEL'S OWN METADATA, not a guess. The export carries
`normalize_samples` (samples in [-1, 1] or at int16 scale) and
`feature_normalize_type` (the mean over time subtracted, or not), and the
80-bin Kaldi fbank is computed by kaldi-native-fbank with the options
sherpa-onnx's own extractor uses, read from its source (features.cc,
speaker-embedding-extractor-general-impl.h).

⚠ AND IT STILL DOES NOT MATCH sherpa-onnx EXACTLY. Measured 2026-09-19 on
three clips: cosine 0.97, 0.93 and 0.87 between our embedding and
sherpa-onnx 1.13.8's, where the same code path should give 1.0. Dither, gain,
snip_edges, the upper mel edge, the window, mean normalisation on and off and
kaldi-native-fbank 1.18 to 1.22 were all tried; none closes it, and the
cause is not found. pi/tests/test_voice.py keeps the comparison as a strict
xfail. What was measured instead is the thing that matters, how well it tells
voices apart (pi/w0/voice_eval.py): on 18 Bulbul voices, 6.5% equal error
rate with these options against 6.0% with torchaudio's (3D-Speaker's own
training features), which is within the noise of a synthetic set that small.

onnxruntime is imported here rather than sherpa-onnx, because openWakeWord
already loads onnxruntime into the same process and a second, bundled copy of
the same library is a crash waiting on Windows.
"""

from __future__ import annotations

from pathlib import Path

import numpy as np

RATE = 16000


#: The fbank options. `pi/w0/voice_eval.py --fbank` compares alternatives.
FBANK = {"high_freq": -400.0, "snip_edges": False}


class Embedder:
    def __init__(self, model_path: Path, threads: int = 1, fbank: dict | None = None) -> None:
        self._fbank_opts = {**FBANK, **(fbank or {})}
        import kaldi_native_fbank as knf
        import onnxruntime as ort

        opts = ort.SessionOptions()
        opts.intra_op_num_threads = threads
        opts.inter_op_num_threads = 1
        self._session = ort.InferenceSession(str(model_path), opts, providers=["CPUExecutionProvider"])
        meta = self._session.get_modelmeta().custom_metadata_map
        if int(meta.get("sample_rate", RATE)) != RATE:
            raise ValueError(f"{model_path}: a {meta.get('sample_rate')} Hz model; the microphone is {RATE} Hz")
        self._normalize_samples = meta.get("normalize_samples", "1") == "1"
        norm = meta.get("feature_normalize_type", "")
        if norm not in ("", "global-mean"):
            raise ValueError(f"{model_path}: feature normalisation {norm!r} is not implemented here")
        self._global_mean = norm == "global-mean"
        self._input = self._session.get_inputs()[0].name
        self._knf = knf
        #: What a verdict says decided it. The file's own name, so a voiceprint
        #: made with one model is never compared against another's embedding.
        self.name = Path(model_path).stem
        self.dim = int(meta.get("output_dim", "0")) or None

    def _fbank(self, pcm: np.ndarray) -> np.ndarray:
        knf = self._knf
        opts = knf.FbankOptions()
        # sherpa-onnx's FeatureExtractorConfig defaults, which its speaker
        # extractor uses unchanged.
        opts.frame_opts.dither = 0
        opts.frame_opts.snip_edges = bool(self._fbank_opts["snip_edges"])
        opts.frame_opts.samp_freq = RATE
        opts.frame_opts.frame_shift_ms = 10
        opts.frame_opts.frame_length_ms = 25
        opts.frame_opts.remove_dc_offset = True
        opts.frame_opts.window_type = "povey"
        opts.mel_opts.num_bins = 80
        opts.mel_opts.low_freq = 20
        opts.mel_opts.high_freq = float(self._fbank_opts["high_freq"])
        fbank = knf.OnlineFbank(opts)
        samples = pcm.astype(np.float32)
        if self._normalize_samples:
            samples = samples / 32768.0
        fbank.accept_waveform(RATE, samples.tolist())
        fbank.input_finished()
        n = fbank.num_frames_ready
        if n == 0:
            raise ValueError("clip too short to embed")
        return np.stack([np.asarray(fbank.get_frame(i), dtype=np.float32) for i in range(n)])

    def embed(self, pcm: np.ndarray) -> np.ndarray:
        """Unit length, so a dot product is the cosine."""
        feats = self._fbank(pcm)
        if self._global_mean:
            feats = feats - feats.mean(axis=0, keepdims=True)
        out = self._session.run(None, {self._input: feats[None, :, :]})[0][0].astype(np.float32)
        norm = float(np.linalg.norm(out))
        if norm == 0.0:
            raise ValueError("the model returned a zero embedding")
        return out / norm
