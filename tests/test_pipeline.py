#!/usr/bin/env python3
"""Pipeline tests — §10 acceptance items 2 and the fingerprint behaviour.

Runs with no network and no ffmpeg: the synthetic "MP3s" are RIFF/WAVE
payloads (decode dispatch is by content magic), which exercises every gate
identically to real encodes.

  python3 -m pytest tests/test_pipeline.py -q     (or)
  python3 tests/test_pipeline.py
"""

import base64
import contextlib
import gzip
import hashlib
import io
import json
import os
import shutil
import struct
import subprocess
import sys
import unittest
import wave
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import numpy as np

import fingerprint as fp
import features as ft
import make_catalog as mc

sys.path.insert(0, str(ROOT / "tools"))
import stems as stemsmod


# ---------------------------------------------------------------- synth

def write_wav(path, samples, sr=44100):
    """samples (n,) is mono; (n, ch) keeps its channels."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    x = np.clip(np.asarray(samples), -1, 1)
    pcm = (x * 32767).astype("<i2").tobytes()
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1 if x.ndim == 1 else x.shape[1])
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(pcm)


def synth_track(seed, dur=14.0, sr=44100, bpm=120.0):
    """A distinctive little techno-ish loop: kick pattern + seeded melody."""
    rng = np.random.default_rng(seed)
    n = int(dur * sr)
    t = np.arange(n) / sr
    x = np.zeros(n)
    # seeded melody of sine notes; note changes land on the beat grid so the
    # melody reinforces the tempo instead of fighting it
    seg = int((60.0 / bpm) * 2 * sr) if bpm > 0 else n // 16
    n_notes = max(1, n // seg + 1)
    notes = 200 + rng.integers(0, 14, size=n_notes) * 55.0
    for i, f0 in enumerate(notes):
        s = slice(i * seg, min((i + 1) * seg, n))
        x[s] += 0.35 * np.sin(2 * np.pi * f0 * t[s] + rng.uniform(0, np.pi))
        x[s] += 0.15 * np.sin(2 * np.pi * f0 * 2.01 * t[s])
    if bpm > 0:
        beat = 60.0 / bpm
        for b in np.arange(0, dur, beat):
            i0 = int(b * sr)
            env = np.exp(-np.arange(min(int(0.09 * sr), n - i0)) / (0.014 * sr))
            x[i0:i0 + len(env)] += 0.9 * env * np.sin(
                2 * np.pi * 90 * np.exp(-np.arange(len(env)) / (0.03 * sr))
                * np.arange(len(env)) / sr)
    # a seeded broadband bed (filtered noise) — real music is not a line
    # spectrum, and the fingerprint's band bits need energy to carry signal
    bed = rng.standard_normal(n)
    kernel = np.exp(-np.arange(64) / 12.0)
    bed = np.convolve(bed, kernel / kernel.sum(), mode="same")
    x += 0.12 * bed
    return 0.8 * x / (np.abs(x).max() + 1e-9)


class TmpRepo(unittest.TestCase):
    """Each test runs inside a throwaway repo-shaped directory."""

    def setUp(self):
        self.dir = Path(__file__).parent / f"_tmp_{self._testMethodName}"
        if self.dir.exists():
            shutil.rmtree(self.dir)
        self.dir.mkdir(parents=True)
        self._cwd = os.getcwd()
        os.chdir(self.dir)

    def tearDown(self):
        os.chdir(self._cwd)
        shutil.rmtree(self.dir, ignore_errors=True)

    def masters(self, layout):
        """layout: {album_folder: {filename: seed_or_samples}}"""
        for album, files in layout.items():
            for name, spec in files.items():
                samples = synth_track(spec) if isinstance(spec, int) else spec
                write_wav(Path("masters") / album / name, samples)

    def build(self, force=False, extra=None):
        argv = ["masters", "--artist", "Aethra Kairos", "--label", "ERRERlabs",
                "--base", "audio"]
        if force:
            argv.append("--force")
        if extra:
            argv.extend(extra)
        return mc.main(argv)

    def catalog(self):
        return json.loads(Path("docs/catalog.json").read_text())

    def flat(self, cat=None):
        cat = cat or self.catalog()
        return [(al["tag"], tr) for al in cat["albums"] for tr in al["tracks"]]


# ---------------------------------------------------------------- fingerprint

class TestFingerprint(unittest.TestCase):
    def test_self_is_zero(self):
        x = synth_track(1)
        a = fp.fingerprint(fp.resample_poly(x, 44100, fp.FP_SR))
        r = fp.compare(a, a)
        self.assertEqual(r["window_ber"], 0.0)
        self.assertEqual(r["verdict"], "CLONE")

    def test_clone_with_offset_and_gain(self):
        x = synth_track(2)
        # 0.31 s of lead-in — deliberately a FRACTIONAL number of 23 ms hops,
        # the case the sub-hop alignment search exists for
        clone = np.concatenate([np.zeros(int(0.31 * 44100)), 0.7 * x])
        clone += 0.003 * np.random.default_rng(0).standard_normal(len(clone))
        a = fp.fingerprint_multi(fp.resample_poly(clone, 44100, fp.FP_SR))
        b = fp.fingerprint(fp.resample_poly(x, 44100, fp.FP_SR))
        r = fp.compare_best(a, b)
        self.assertEqual(r["verdict"], "CLONE", r)

    def test_unrelated_reads_unrelated(self):
        a = fp.fingerprint(fp.resample_poly(synth_track(3), 44100, fp.FP_SR))
        b = fp.fingerprint(fp.resample_poly(synth_track(99), 44100, fp.FP_SR))
        r = fp.compare(a, b)
        self.assertEqual(r["verdict"], "UNRELATED", r)


class TestFingerprintIndex(TmpRepo):
    """dna/index.json: currency by content. The dates are the fast path; on a
    mismatch the audio's sha decides, so a fresh clone's checkout dates do
    not cost 12.5 min of re-fingerprinting."""

    def setUp(self):
        super().setUp()
        for i, name in enumerate(("a/01-x.mp3", "a/02-y.mp3", "b/01-z.mp3")):
            write_wav(Path("audio") / name, synth_track(300 + i, dur=6.0))
        self.made = []
        self._orig = fp.fingerprint_file
        fp.fingerprint_file = lambda p: self.made.append(Path(p).name) or self._orig(p)

    def tearDown(self):
        fp.fingerprint_file = self._orig
        super().tearDown()

    def index(self, **kw):
        self.made.clear()
        return fp.build_index("audio", "dna", verbose=False, **kw)

    def text(self):
        return Path("dna/index.json").read_text()

    def date(self, path, dt):
        st = Path(path).stat()
        os.utime(path, (st.st_atime, st.st_mtime + dt))

    def test_records_each_files_sha(self):
        self.assertEqual(self.index(), (3, 0, 0))
        idx = json.loads(self.text())
        self.assertEqual(idx["fp_version"], fp.FP_VERSION)
        self.assertEqual(sorted(idx["files"]), ["a/01-x.mp3", "a/02-y.mp3", "b/01-z.mp3"])
        for rel, rec in idx["files"].items():
            p = Path("audio") / rel
            self.assertEqual(rec["sha"], hashlib.sha256(p.read_bytes()).hexdigest())
            self.assertEqual((rec["size"], rec["mtime_ns"]), (p.stat().st_size, p.stat().st_mtime_ns))
        self.assertEqual(self.index(), (0, 3, 0))

    def test_audio_dated_forward_stays_current_and_is_redated(self):
        self.index()
        before, stamp = self.text(), Path("dna/index.json").stat().st_mtime_ns
        for p in Path("audio").rglob("*.mp3"):
            self.date(p, 100)
        self.assertEqual(self.index(), (0, 3, 0))
        self.assertEqual(self.made, [])
        for p in Path("audio").rglob("*.mp3"):
            f = fp.fp_path_for(p, Path("audio"), Path("dna"))
            self.assertGreaterEqual(f.stat().st_mtime, p.stat().st_mtime, "re-dated")
        self.assertEqual(self.text(), before)
        self.assertEqual(Path("dna/index.json").stat().st_mtime_ns, stamp, "the index is not rewritten")

    def test_a_flipped_byte_is_fingerprinted_again(self):
        self.index()
        p = Path("audio/a/02-y.mp3")
        b = bytearray(p.read_bytes())
        b[5000] ^= 1
        p.write_bytes(bytes(b))
        self.assertEqual(self.index()[0], 1)
        self.assertEqual(self.made, ["02-y.mp3"])
        rec = json.loads(self.text())["files"]["a/02-y.mp3"]
        self.assertEqual(rec["sha"], hashlib.sha256(bytes(b)).hexdigest())

    def test_new_and_vanished_files(self):
        self.index()
        write_wav("audio/b/02-new.mp3", synth_track(310, dur=6.0))
        Path("audio/a/01-x.mp3").unlink()
        self.assertEqual(self.index(), (1, 2, 1))
        self.assertEqual(self.made, ["02-new.mp3"])
        self.assertEqual(sorted(json.loads(self.text())["files"]),
                         ["a/02-y.mp3", "b/01-z.mp3", "b/02-new.mp3"])
        self.assertFalse(Path("dna/a/01-x.mp3.fp").exists())

    def test_a_missing_index_is_seeded(self):
        self.index()
        before = self.text()
        Path("dna/index.json").unlink()
        # fresh-clone dates: every .fp checked out before its audio
        for f in Path("dna").rglob("*.fp"):
            self.date(f, -16)
        known = {"a/01-x.mp3": json.loads(before)["files"]["a/01-x.mp3"]["sha"]}
        # the catalog names a/01-x's bytes; b/01-z's .fp is no older than its
        # audio; a/02-y has neither, and is the only one fingerprinted again
        self.date("dna/b/01-z.mp3.fp", 32)
        self.assertEqual(self.index(known=known)[0], 1)
        self.assertEqual(self.made, ["02-y.mp3"])
        self.assertEqual(self.text(), before, "the same index, by hashing alone")
        # a .fp that is not a fingerprint is never kept
        Path("dna/index.json").unlink()
        Path("dna/b/01-z.mp3.fp").write_bytes(b"junk")
        self.index(known=known)
        self.assertEqual(self.made, ["01-z.mp3"])
        # an unreadable index is absent, not void: seeded again in seconds
        Path("dna/index.json").write_text("{")
        self.assertEqual(self.index(), (0, 3, 0))

    def test_a_new_fp_version_voids_every_entry(self):
        self.index()
        idx = json.loads(self.text())
        idx["fp_version"] = "MB8FP1/11025/0.37/0.023/33/300-2000/0"
        Path("dna/index.json").write_text(json.dumps(idx))
        self.assertEqual(self.index()[0], 3)
        self.assertEqual(json.loads(self.text())["fp_version"], fp.FP_VERSION)

    def test_index_refuses_a_missing_audio_tree(self):
        self.index()
        self.assertEqual(fp.main(["index", "--audio", "nowhere", "--dna", "dna"]), 2)
        self.assertEqual(len(list(Path("dna").rglob("*.fp"))), 3, "nothing pruned")


# ---------------------------------------------------------------- features

class TestFeatures(unittest.TestCase):
    def test_beatless_reads_bpm_zero(self):
        pad = 0.2 * np.sin(2 * np.pi * 110 * np.arange(12 * 44100) / 44100)
        pad *= 0.5 + 0.5 * np.sin(2 * np.pi * 0.05 * np.arange(len(pad)) / 44100)
        p = Path(__file__).parent / "_tmp_pad.wav"
        write_wav(p, pad)
        try:
            raw = ft.extract(p)
            self.assertEqual(raw["bpm"], 0.0)
        finally:
            p.unlink()

    def test_beat_material_reads_tempo(self):
        p = Path(__file__).parent / "_tmp_beat.wav"
        write_wav(p, synth_track(5, dur=16.0, bpm=124.0))
        try:
            raw = ft.extract(p)
            self.assertGreater(raw["bpm"], 0.0)
            # fold-equivalence: accept 124 or an octave of it inside 70–180
            ratio = raw["bpm"] / 124.0
            self.assertTrue(any(abs(ratio - r) < 0.08 for r in (0.5, 1.0, 2.0)),
                            f"bpm {raw['bpm']}")
        finally:
            p.unlink()

    def test_normalization_spans_catalog(self):
        raws = [{"lufs": -20 + i, "dynamics": 5, "centroid": 500 * (i + 1),
                 "entropy": 0.5, "onset_rate": i, "bpm": 0} for i in range(5)]
        normd = ft.normalize_catalog(raws)
        self.assertLess(normd[0]["energy"], normd[-1]["energy"])
        self.assertLess(normd[0]["brightness"], normd[-1]["brightness"])
        self.assertTrue(all(0 <= f["energy"] <= 1 for f in normd))

    def test_catalog_bpm_is_the_grids_tempo_where_the_grid_is_sound(self):
        def mix(bpm, mixable):
            return {"bpm": bpm, "grid": 0.5, "mixable": mixable}
        cb = lambda ac, m: ft.catalog_bpm({"bpm": ac, "mix": m})
        self.assertEqual(cb(119.8, mix(120.006, 0.66)), 120.0, "a stable grid's precision")
        self.assertEqual(cb(83.8, mix(62.915, 0.68)), 125.8, "a stable grid, folded, beats a 2:3 guess")
        self.assertEqual(cb(150.2, mix(75.05, 0.8)), 150.1, "an octave apart: the grid, in the guess's octave")
        self.assertEqual(cb(0.0, mix(128.017, 0.56)), 128.0, "quantum-jukebox-1: no guess, a sound grid")
        self.assertEqual(cb(170.4, mix(128.011, 0.34)), 128.0, "unstable, 4:3 off: the three-beat lag")
        self.assertEqual(cb(145.7, mix(97.683, 0.14)), 97.7, "unstable, 3:2 off")
        self.assertEqual(cb(140.0, mix(100.0, 0.2)), 140.0, "unstable and unrelated: the guess stands")
        self.assertEqual(cb(0.0, mix(100.0, 0.2)), 0.0, "and 0 stays the wildcard")
        self.assertEqual(cb(124.5, None), 124.5, "no mix block: the guess")
        self.assertEqual(cb(124.5, {"v": 2, "mixable": 0.0}), 124.5, "no grid: the guess")
        raws = [{"lufs": -14, "dynamics": 5, "centroid": 900, "entropy": 0.5, "onset_rate": 2,
                 "bpm": 170.4, "mix": mix(128.011, 0.34)}] * 2
        self.assertEqual(ft.normalize_catalog(raws)[0]["bpm"], 128.0, "normalize_catalog emits it")


# ---------------------------------------------------------------- the meter

class TestLoudness(unittest.TestCase):
    """BS.1770-4 over the channels, a 4× true peak, and the gain law that reads
    both. The old meter heard a mono downmix: 3–6 dB under for a stereo record."""

    SR = 48000

    def tone(self, f, amp=0.1, secs=6.0, phase=0.0):
        t = np.arange(int(self.SR * secs)) / self.SR
        return amp * np.sin(2 * np.pi * f * t + phase)

    def test_stereo_sums_the_channels_rather_than_hearing_a_downmix(self):
        m = self.tone(1000)
        mono, _ = ft.integrated_lufs(m, self.SR)
        both, _ = ft.integrated_lufs(np.stack([m, m], axis=1), self.SR)
        self.assertAlmostEqual(both - mono, 3.01, places=1, msg="L = R: +3.01 dB over one channel")
        rng = np.random.default_rng(3)
        a, b = 0.1 * rng.standard_normal(len(m)), 0.1 * rng.standard_normal(len(m))
        down, _ = ft.integrated_lufs((a + b) / 2, self.SR)
        st, _ = ft.integrated_lufs(np.stack([a, b], axis=1), self.SR)
        self.assertAlmostEqual(st - down, 6.02, delta=0.15, msg="uncorrelated: the downmix under-reads by 6 dB")
        # a mono record is one channel: the old numbers, exactly
        one, _ = ft.integrated_lufs(m[:, None], self.SR)
        self.assertAlmostEqual(one, mono, places=6)

    def test_the_true_peak_reads_between_the_samples(self):
        # fs/4 at phase π/4: every sample sits at 0.707, the waveform reaches 1.0
        x = self.tone(self.SR / 4, amp=1.0, phase=np.pi / 4)
        self.assertAlmostEqual(20 * np.log10(np.abs(x).max()), -3.01, places=2)
        self.assertGreater(ft.true_peak_dbtp(x, self.SR), -0.3, "the inter-sample peak is heard")
        self.assertLessEqual(ft.true_peak_dbtp(x, self.SR), 0.1)
        # a half-scale tone is -6.02 dBTP; silence is the floor; the loudest channel counts
        self.assertAlmostEqual(ft.true_peak_dbtp(self.tone(997, amp=0.5), self.SR), -6.02, places=1)
        self.assertEqual(ft.true_peak_dbtp(np.zeros(4800), self.SR), -70.0)
        two = np.stack([self.tone(997, amp=0.25), self.tone(997, amp=0.5)], axis=1)
        self.assertAlmostEqual(ft.true_peak_dbtp(two, self.SR), -6.02, places=1)

    def test_the_gain_law_aims_at_minus_14_and_a_boost_stops_at_the_true_peak_ceiling(self):
        self.assertEqual(ft.track_gain(-20, -6), 5.0, "toward -14 when the peaks allow it (-6 → -1)")
        self.assertEqual(ft.track_gain(-20, -3), 2.0, "a quiet record with tall peaks: only as far as -1 dBTP")
        self.assertEqual(ft.track_gain(-20, 1.0), 0.0, "…and none at all when its peaks are already past it")
        self.assertEqual(ft.track_gain(-8, -0.1), -6.0, "a loud record is cut to -14")
        self.assertEqual(ft.track_gain(-13.9, 3.4), -0.1, "a cut is the loudness's alone: codec overshoot does not deepen it")
        self.assertEqual(ft.track_gain(-30, -10), 6.0, "boost capped at +6")
        self.assertEqual(ft.track_gain(0, -0.1), -12.0, "cut capped at -12")
        self.assertEqual(ft.track_gain(-20, None), 6.0, "no peak known: the old law")
        self.assertIsNone(ft.track_gain(-70, -1), "silence is not metered")
        self.assertIsNone(ft.track_gain(None))
        self.assertIsNone(ft.track_gain("loud"))

    def test_loudness_stats_carry_the_meter_version(self):
        st = ft.loudness_stats(np.stack([self.tone(440), self.tone(660)], axis=1), self.SR)
        self.assertEqual(st["lv"], ft.LOUDNESS_VERSION)
        for k in ("lufs", "dynamics", "peak"):
            self.assertIsInstance(st[k], float)

    def test_decode_audio_hands_the_meter_the_two_channels_the_player_plays(self):
        d = Path(__file__).parent / "_tmp_decode"
        d.mkdir(exist_ok=True)
        try:
            m = self.tone(440, secs=1.0)
            write_wav(d / "mono.wav", m, sr=self.SR)
            write_wav(d / "stereo.wav", np.stack([m, self.tone(660, secs=1.0)], axis=1), sr=self.SR)
            write_wav(d / "doubled.wav", np.stack([m, m], axis=1), sr=self.SR)
            write_wav(d / "mono441.wav", self.tone(440, secs=1.0)[:44100], sr=44100)
            x, sr = fp.decode_audio(d / "mono.wav")
            self.assertEqual((x.shape[1], sr), (2, 48000), "a mono source is heard on both speakers: two identical channels")
            self.assertTrue(np.array_equal(x[:, 0], x[:, 1]))
            self.assertAlmostEqual(float(np.abs(x).max()), float(np.abs(m).max()), places=3, msg="at unity, not panned down")
            x, _ = fp.decode_audio(d / "stereo.wav")
            self.assertEqual(x.shape[1], 2)
            x, _ = fp.decode_audio(d / "doubled.wav")
            self.assertEqual(x.shape[1], 2, "a two-channel file whose channels coincide is still two channels")
            mono_st, dbl_st = ft.loudness_stats(*fp.decode_audio(d / "mono.wav")), ft.loudness_stats(*fp.decode_audio(d / "doubled.wav"))
            self.assertAlmostEqual(mono_st["lufs"], dbl_st["lufs"], places=1, msg="…and a mono record meters the same as its dual-mono bounce")
            self.assertAlmostEqual(mono_st["lufs"] - ft.integrated_lufs(m, self.SR)[0], 3.01, places=1, msg="3 dB over one channel alone: what two speakers make of it")
            x, sr = fp.decode_audio(d / "mono441.wav")
            self.assertEqual(sr, 48000)
            self.assertAlmostEqual(len(x) / 48000, 1.0, places=2)
            # the mono decoder is unchanged: the mean of the channels
            y, _ = fp.decode_mono(d / "stereo.wav", sr=self.SR)
            self.assertEqual(y.ndim, 1)
        finally:
            shutil.rmtree(d, ignore_errors=True)


# ---------------------------------------------------------------- mix analysis

def synth_beat_track(bpm, dur=20.0, sr=44100, offset=0.5, key_pcs=None):
    """A four-on-the-floor click/kick track with a known grid, plus an
    optional sustained chord (pitch classes) for key detection."""
    n = int(dur * sr)
    t = np.arange(n) / sr
    x = np.zeros(n)
    spb = 60.0 / bpm
    beat = 0
    tt = offset
    while tt < dur - 0.1:
        i0 = int(tt * sr)
        ln = min(int(0.1 * sr), n - i0)
        env = np.exp(-np.arange(ln) / (0.012 * sr))
        x[i0:i0 + ln] += (1.0 if beat % 4 == 0 else 0.55) * env * np.sin(
            2 * np.pi * 70 * np.arange(ln) / sr)
        # a hat on the beat keeps the onset envelope honest up high
        x[i0:i0 + ln // 4] += 0.2 * env[:ln // 4] * np.random.default_rng(beat).standard_normal(ln // 4)
        tt += spb
        beat += 1
    if key_pcs:
        for pc in key_pcs:
            f0 = 220.0 * 2 ** (pc / 12)
            x += 0.12 * np.sin(2 * np.pi * f0 * t)
            x += 0.05 * np.sin(2 * np.pi * f0 * 2 * t)
    return 0.85 * x / (np.abs(x).max() + 1e-9)


# The KEY BENCH. Held out: none of this material was used to choose the
# detector, only to judge it. 24 keys x 6 pieces — the tonic triad bare and
# over drums, and four progressions (the I-ii-V-I cadence; I-IV-V-I and
# I-vi-IV-V with the tonic held longest; a cadence over drums and a bass
# line; minor keys take the harmonic minor's major V) — each in one of five
# timbres (1/k, 1/k², a stiff-string piano at 1/k^1.5, a detuned pad, a
# lowpassed saw), cycled so no key is judged in one sound only.

KEY_SR = 22050
KEY_TIMBRES = ("1/k", "1/k2", "piano", "pad", "saw")
_MAJ = {"I": (0, 4, 7), "ii": (2, 5, 9), "IV": (5, 9, 0), "V": (7, 11, 2), "vi": (9, 0, 4)}
_MIN = {"I": (0, 3, 7), "ii": (2, 5, 8), "IV": (5, 8, 0), "V": (7, 11, 2), "vi": (8, 0, 3)}   # i ii° iv V VI
KEY_PIECES = (
    ("triad",            (("I", 1),),                                   False, False),
    ("triad + drums",    (("I", 1),),                                   True,  False),
    ("I-ii-V-I",         (("I", 1), ("ii", 1), ("V", 1), ("I", 1)),     False, False),
    ("I-IV-V-I, tonic held", (("I", 3), ("IV", 1), ("V", 1), ("I", 3)), False, True),
    ("I-vi-IV-V, tonic held", (("I", 3), ("vi", 1), ("IV", 1), ("V", 1)), True, False),
    ("I-ii-V-I + drums + bass", (("I", 2), ("ii", 1), ("V", 1), ("I", 2)), True, True),
)


def _key_note(f0, n, timbre, rng, sr=KEY_SR):
    t = (np.arange(n) / sr).astype(np.float32)
    if timbre == "pad":                                # three detuned voices, soft partials, slow swell
        x = sum(np.sin(2 * np.pi * f0 * (1 + d) * k * t + rng.uniform(0, 6.3)) / (k * k)
                for d in (-0.006, 0.0, 0.007) for k in range(1, 6)) / 3
        return x * np.minimum(1.0, t / 0.4)
    x = np.zeros(n, dtype=np.float32)
    for k in range(1, 40):
        fk = f0 * k * (np.sqrt(1 + 0.0004 * k * k) if timbre == "piano" else 1.0)
        if fk > 2600:                                 # the chroma reads 65–2500 Hz
            break
        a = {"1/k": 1 / k, "1/k2": 1 / k ** 2, "piano": 1 / k ** 1.5,
             "saw": (1 / k) / np.sqrt(1 + (fk / 1200.0) ** 4)}[timbre]
        x += a * np.sin(2 * np.pi * fk * t + rng.uniform(0, 6.3))
    return x * np.exp(-t / 1.5) if timbre == "piano" else x


def _key_drums(n, rng, sr=KEY_SR, bpm=124.0):
    x = np.zeros(n)
    spb = int(sr * 60 / bpm)
    ln = int(0.25 * sr)
    tt = np.arange(ln) / sr
    kick = np.sin(2 * np.pi * np.cumsum(45 + 90 * np.exp(-tt / 0.03)) / sr) * np.exp(-tt / 0.08)
    hat = np.diff(rng.standard_normal(ln // 5 + 1)) * np.exp(-np.arange(ln // 5) / (0.01 * sr))
    for i in range(0, n, spb):
        x[i:i + ln] += kick[:n - i]
        j = i + spb // 2
        if j < n:
            x[j:j + len(hat)] += 0.15 * hat[:n - j]
    return x


def synth_key_piece(tonic, minor, piece, timbre, seed, dur=4.0, sr=KEY_SR):
    _, chords, drums, bass = KEY_PIECES[piece]
    table = _MIN if minor else _MAJ
    rng = np.random.default_rng(seed)
    n = int(dur * sr)
    x = np.zeros(n)
    total = sum(w for _, w in chords)
    at = 0
    for i, (deg, w) in enumerate(chords):
        seg = n - at if i == len(chords) - 1 else int(n * w / total)
        pcs = table[deg]
        for pc in pcs:                                  # close voicing, G3 up to F#4
            m = 55 + (tonic + pc - 55) % 12
            x[at:at + seg] += rng.uniform(0.8, 1.2) * _key_note(440 * 2 ** ((m - 69) / 12), seg, timbre, rng)
        root = 43 + (tonic + pcs[0] - 43) % 12          # the root an octave down
        x[at:at + seg] += 0.6 * _key_note(440 * 2 ** ((root - 69) / 12), seg, timbre, rng)
        if bass:                                        # a bass line on the root, C2..B2
            b = 36 + (tonic + pcs[0]) % 12
            x[at:at + seg] += 0.9 * _key_note(440 * 2 ** ((b - 69) / 12), seg, "1/k2", rng)
        at += seg
    x /= np.abs(x).max() + 1e-9
    if drums:
        x += 1.2 * _key_drums(n, rng)
    return 0.8 * x / (np.abs(x).max() + 1e-9)


def key_bench():
    """[(truth camelot, piece name, timbre, samples)] — 24 keys x 6 pieces."""
    out = []
    for minor in (False, True):
        for tonic in range(12):
            truth = (ft._CAMELOT_MINOR if minor else ft._CAMELOT_MAJOR)[tonic]
            for p in range(len(KEY_PIECES)):
                timbre = KEY_TIMBRES[(tonic + p + 3 * minor) % len(KEY_TIMBRES)]
                seed = 7100 + 100 * minor + 10 * tonic + p
                out.append((truth, KEY_PIECES[p][0], timbre, synth_key_piece(tonic, minor, p, timbre, seed)))
    return out


def camelot_step(truth, got):
    """'exact', 'fifth up', 'fifth down', 'relative', 'parallel' or 'other'."""
    if got == truth:
        return "exact"
    if got is None:
        return "other"
    nt, lt = int(truth[:-1]), truth[-1]
    ng, lg = int(got[:-1]), got[-1]
    if lg == lt and (ng - nt) % 12 == 1:
        return "fifth up"
    if lg == lt and (nt - ng) % 12 == 1:
        return "fifth down"
    if ng == nt:
        return "relative"
    # parallel: same tonic, other mode — major n B ↔ minor (n-3) A
    if lt == "B" and lg == "A" and (nt - ng) % 12 == 3:
        return "parallel"
    if lt == "A" and lg == "B" and (ng - nt) % 12 == 3:
        return "parallel"
    return "other"


class TestMixAnalysis(unittest.TestCase):
    def _mix(self, samples):
        p = Path(__file__).parent / "_tmp_mix.wav"
        write_wav(p, samples)
        try:
            return ft.extract(p)["mix"]
        finally:
            p.unlink()

    def test_beat_grid_bpm_and_offset(self):
        for bpm in (124.0, 128.0, 140.0):
            mix = self._mix(synth_beat_track(bpm, offset=0.5))
            self.assertGreater(mix["mixable"], 0.5, f"{bpm}: mixable {mix['mixable']}")
            self.assertLess(abs(mix["bpm"] - bpm) / bpm, 0.02,
                            f"{bpm}: read {mix['bpm']}")
            spb = 60.0 / bpm
            # grid must land on SOME beat of the true grid (phase-accurate)
            err = (mix["grid"] - 0.5) % spb
            err = min(err, spb - err)
            self.assertLess(err, 0.030, f"{bpm}: grid {mix['grid']} err {err * 1000:.0f} ms")

    def test_downbeat_prefers_the_accented_beat(self):
        mix = self._mix(synth_beat_track(126.0, offset=0.5))
        spb = 60.0 / 126.0
        bar = 4 * spb
        err = (mix["grid"] - 0.5) % bar
        err = min(err, bar - err)
        self.assertLess(err, 0.045, f"downbeat off by {err * 1000:.0f} ms")

    def test_key_detection_major_and_minor(self):
        # A minor: A C E → Camelot 8A. C major: C E G → 8B.
        a_minor = self._mix(synth_beat_track(124.0, key_pcs=[0, 3, 7]))     # A, C, E from A3
        self.assertEqual(a_minor["key"], "8A", a_minor)
        c_major = self._mix(synth_beat_track(124.0, key_pcs=[3, 7, 10]))    # C, E, G
        self.assertEqual(c_major["key"], "8B", c_major)

    def test_the_held_out_key_bench(self):
        # v2's log-compressed chroma read 92 of these 144 exactly, 27 of them a
        # fifth up, and missed 15 of the 48 bare triads; summed power reads 140
        from collections import Counter
        got, misses = Counter(), []
        for truth, piece, timbre, x in key_bench():
            key, _ = ft.detect_key(x, KEY_SR)
            step = camelot_step(truth, key)
            got[step] += 1
            if step != "exact":
                misses.append(f"{truth} {piece} ({timbre}) -> {key}")
            if piece.startswith("triad"):
                self.assertEqual(key, truth, f"a bare {truth} triad is its own key ({piece}, {timbre})")
        n = sum(got.values())
        self.assertEqual(n, 144)
        self.assertGreaterEqual(got["exact"], 0.85 * n, f"{dict(got)}: {misses}")
        self.assertLessEqual(got["fifth up"], 0.05 * n, f"the fifth-up lean: {dict(got)}")
        self.assertLessEqual(got["fifth down"], 0.05 * n, f"{dict(got)}")

    def test_the_mix_fixtures_e_minor_reads_9a(self):
        # tools/make_mix_fixture.py's deck beta, which tools/mix_acceptance.mjs
        # needs adjacent (9A) to alpha's 8A: v2 read it a fifth up, 9B
        x = synth_beat_track(126.0, dur=30.0, key_pcs=[7, 10, 14])        # E G B
        key, conf = ft.detect_key(x, 44100)
        self.assertEqual(key, "9A")
        self.assertGreater(conf, 0.5)

    def test_the_piano_rule_beatless_is_unmixable(self):
        t = np.arange(int(16 * 44100)) / 44100
        pad = 0.3 * np.sin(2 * np.pi * 220 * t) * (0.6 + 0.4 * np.sin(2 * np.pi * 0.07 * t))
        mix = self._mix(pad)
        self.assertLess(mix["mixable"], 0.5, mix)

    def test_the_score_band_envelopes(self):
        """env: four quantized voices at the rate `hz` says, sized to the
        track, with the kick landing in the bass voice and hits in the punch
        voice."""
        p = Path(__file__).parent / "_tmp_env.wav"
        write_wav(p, synth_beat_track(124.0))
        try:
            raw = ft.extract(p)
        finally:
            p.unlink()
        env = raw.get("env")
        self.assertIsInstance(env, dict)
        dur = raw["duration"]
        for k in ("b", "m", "t", "o"):
            self.assertIn(k, env)
            # two-sided: the label is the rate the steps have, not a target
            # (a 12 Hz label on 12.3 Hz steps passed the one-sided check)
            self.assertLessEqual(abs(len(env[k]) - dur * env["hz"]), 2,
                                 f"{k}: {len(env[k])} steps for {dur} s at {env['hz']} Hz")
            self.assertTrue(all(c.isdigit() for c in env[k]))
        self.assertEqual(max(env["b"]), "9")      # the kick maxes the bass voice
        self.assertEqual(max(env["o"]), "9")      # and the punch voice sees hits

    def test_the_score_places_a_late_hit_where_it_is_heard(self):
        # bass bursts every 20 s of a 150 s record, read back the way the
        # players read the score (step i is at i / hz): labelled 12 Hz, the
        # 140 s burst read at 143.5 s and the visuals ran 3.4 s late
        sr, dur = 44100, 150.0
        t = np.arange(int(dur * sr)) / sr
        x = 1e-4 * np.random.default_rng(140).standard_normal(len(t))
        marks = np.arange(20.0, 141.0, 20.0)
        for m in marks:                                 # 1.5 s of 60 Hz, centred on the mark
            on = np.abs(t - m) <= 0.75
            x[on] += 0.8 * np.sin(2 * np.pi * 60 * t[on])
        spec, freqs = ft.stft_power(x, sr)
        flux, _ = ft.onset_curve(spec, sr)
        env = ft.band_env(spec, freqs, flux, sr)
        hz = env["hz"]
        self.assertLess(abs(hz - len(env["b"]) / dur), 0.01, f"{hz} Hz against {len(env['b'])} steps in {dur} s")
        b = np.array([int(c) for c in env["b"]], dtype=float)
        at = np.arange(len(b)) / hz
        for m in marks:
            near = np.abs(at - m) <= 3.0
            heard = float((at[near] * b[near]).sum() / b[near].sum())
            self.assertLess(abs(heard - m), 0.1, f"the burst at {m} s reads at {heard:.2f} s")

    def test_regions_sit_inside_the_track(self):
        mix = self._mix(synth_beat_track(128.0, dur=30.0))
        spb = 60.0 / mix["bpm"]
        self.assertGreaterEqual(mix["in"]["start"], 0)
        self.assertLessEqual(mix["out"]["start"] + mix["out"]["beats"] * spb, 30.5)
        self.assertEqual(mix["in"]["beats"] % 4, 0, "bar-aligned regions")


# ---------------------------------------------------------------- catalog build

class TestCatalogBuild(TmpRepo):
    def test_v2_with_mandatory_fields(self):
        self.masters({"Album One": {"01-alpha.mp3": 11, "02-beta.mp3": 12}})
        self.assertEqual(self.build(), 0)
        cat = self.catalog()
        self.assertEqual(cat["version"], 2)
        self.assertIn("license", cat)
        for _, tr in self.flat(cat):
            for field in ("duration", "sha256", "published", "features"):
                self.assertIn(field, tr)
            for k in ("bpm", "energy", "brightness", "entropy", "onsets"):
                self.assertIn(k, tr["features"])

    def test_noop_rerun_is_stable(self):
        self.masters({"Album One": {"01-alpha.mp3": 11}})
        self.build()
        first = Path("docs/catalog.json").read_text()
        self.build()
        self.assertEqual(first, Path("docs/catalog.json").read_text())

    def test_move_keeps_published_date(self):
        self.masters({"Album One": {"01-alpha.mp3": 11}})
        self.build()
        (_, tr) = self.flat()[0]
        published = tr["published"]
        # stamp an old date to prove the move preserves it
        cat = self.catalog()
        cat["albums"][0]["tracks"][0]["published"] = "2020-01-01"
        Path("docs/catalog.json").write_text(json.dumps(cat))
        shutil.move("masters/Album One", "masters/Album Two")
        self.build()
        cat = self.catalog()
        self.assertEqual(len(self.flat(cat)), 1)
        tag, tr = self.flat(cat)[0]
        self.assertEqual(tag, "album-two")
        self.assertEqual(tr["published"], "2020-01-01")
        self.assertTrue(Path("docs/audio/album-two", tr["file"]).exists())

    def test_duplicate_hash_impossible(self):
        x = synth_track(21)
        self.masters({"A": {"01-one.mp3": x}, "B": {"01-one-again.mp3": x}})
        self.build()
        shas = [tr["sha256"] for _, tr in self.flat()]
        self.assertEqual(len(shas), len(set(shas)))
        self.assertEqual(len(shas), 1)

    def test_clone_refused_then_forced_with_stamp(self):
        x = synth_track(31)
        self.masters({"A": {"01-original.mp3": x}})
        self.build()
        # a different-hash re-encode-alike: gain change + noise + offset
        clone = np.concatenate([np.zeros(int(0.2 * 44100)), 0.7 * x])
        clone += 0.002 * np.random.default_rng(1).standard_normal(len(clone))
        write_wav("masters/B/01-sneaky.mp3", clone)
        self.build()
        cat = self.catalog()
        files = [tr["file"] for _, tr in self.flat(cat)]
        self.assertNotIn("01-sneaky.mp3", files, "clone must be refused")
        self.build(force=True)
        cat = self.catalog()
        sneaky = [tr for _, tr in self.flat(cat) if "sneaky" in tr["file"]]
        self.assertEqual(len(sneaky), 1)
        self.assertIn("fingerprint_override", sneaky[0])
        self.assertIn("matched", sneaky[0]["fingerprint_override"])

    def test_features_cache_hit_on_rerun(self):
        self.masters({"A": {"01-x.mp3": 41}})
        self.build()
        calls = []
        orig = ft.extract
        ft.extract = lambda p: calls.append(p) or orig(p)
        try:
            self.build()
        finally:
            ft.extract = orig
        self.assertEqual(calls, [], "re-run must recompute nothing")

    def test_stems_survive_a_cache_hit_and_a_reextract(self):
        # mix.stems is written into the catalog by tools/stems.py, never into
        # the cache: a rebuild used to strip it from every record
        self.masters({"A": {"01-x.mp3": synth_beat_track(124.0), "02-y.mp3": 12}})
        self.build()
        cat = self.catalog()
        banked = {}
        for i, (tag, tr) in enumerate(self.flat(cat)):
            # the second block is an outdated version: carried as it is all the same
            banked[f"{tag}/{tr['file']}"] = {
                "sv": stemsmod.STEMS_VERSION - i, "hz": 12.0,
                "d": "0919" * (3 + i), "b": "5555", "v": "0000", "o": "1234"}
        self.assertEqual(stemsmod.reapply(cat, banked), 2)
        Path("docs/catalog.json").write_text(json.dumps(cat, indent=1, ensure_ascii=False) + "\n")
        want = {tr["sha256"]: json.dumps(tr["mix"]["stems"]) for _, tr in self.flat()}

        def stems_by_sha():
            return {tr["sha256"]: json.dumps(tr["mix"].get("stems")) for _, tr in self.flat()}

        self.build()                                   # every record a cache hit
        self.assertEqual(stems_by_sha(), want)
        Path("features-cache.json").unlink()           # every record re-extracted
        calls = []
        orig = ft.extract
        ft.extract = lambda p: calls.append(p) or orig(p)
        try:
            self.build()
        finally:
            ft.extract = orig
        self.assertEqual(len(calls), 2)
        self.assertEqual(stems_by_sha(), want, "byte-identical, sha by sha")
        # a new sha arrives without stems; the known ones keep theirs
        write_wav("masters/A/03-z.mp3", synth_track(13))
        self.build()
        got = stems_by_sha()
        self.assertEqual(len(got), 3)
        self.assertEqual({s: v for s, v in got.items() if s in want}, want)
        self.assertEqual([v for s, v in got.items() if s not in want], ["null"])

    def test_wav_in_audio_fails_build(self):
        self.masters({"A": {"01-x.mp3": 51}})
        self.build()
        write_wav("docs/audio/a/leaked-master.wav", synth_track(52))
        with self.assertRaises(SystemExit):
            self.build()


FFMPEG = (os.environ.get("MB8_FFMPEG") or shutil.which("ffmpeg")
          or (str(Path.home() / "bin" / "ffmpeg")
              if (Path.home() / "bin" / "ffmpeg").exists() else None))


class TestNamesAndDates(TmpRepo):
    def test_clone_use_new_replaces_and_keeps_the_date(self):
        x = synth_track(61)
        self.masters({"A": {"01-first-name.mp3": x}})
        self.build()
        old = [tr for _, tr in self.flat() if "first-name" in tr["file"]][0]
        clone = np.concatenate([np.zeros(int(0.2 * 44100)), 0.7 * x])
        clone += 0.002 * np.random.default_rng(2).standard_normal(len(clone))
        write_wav("masters/A/01-better-name.mp3", clone)
        self.build(extra=["--on-clone", "use-new"])
        cat = self.catalog()
        files = [tr["file"] for _, tr in self.flat(cat)]
        self.assertNotIn(old["file"], files, "the old name retires")
        new = [tr for _, tr in self.flat(cat) if "better-name" in tr["file"]]
        self.assertEqual(len(new), 1)
        self.assertEqual(new[0]["published"], old["published"],
                         "the publish date survives the rename — same song")
        self.assertIn("replaced", new[0]["fingerprint_override"])
        self.assertFalse((Path("docs/audio/a") / old["file"]).exists(),
                         "the retired audio leaves the public tree")

    def test_clone_default_keeps_existing_without_a_terminal(self):
        x = synth_track(62)
        self.masters({"A": {"01-original.mp3": x}})
        self.build()
        clone = np.concatenate([np.zeros(int(0.15 * 44100)), 0.72 * x])
        clone += 0.002 * np.random.default_rng(3).standard_normal(len(clone))
        write_wav("masters/A/01-duplicate.mp3", clone)
        self.build()                       # --on-clone ask, no TTY → keep
        files = [tr["file"] for _, tr in self.flat()]
        self.assertIn("01-original.mp3", files)
        self.assertTrue(all("duplicate" not in f for f in files), files)

    def test_filename_collision_steps_past_a_different_song_on_disk(self):
        self.masters({"A": {"01-t.mp3": 63}})
        self.build()
        shutil.rmtree("masters")
        self.masters({"A": {"01-t.mp3": 199}})   # a DIFFERENT song, same name
        self.build()
        files = [tr["file"] for _, tr in self.flat()]
        self.assertEqual(files, ["01-t-2.mp3"],
                         "two songs never share a public filename")

    def test_loose_files_become_their_own_singles(self):
        # the folder is the album; no folder means SINGLE — one one-track
        # album per loose file, named after the song, like the starter
        # catalog ships its singles
        write_wav("masters/Solo One.mp3", synth_track(81))
        write_wav("masters/Solo Two.mp3", synth_track(82))
        self.masters({"Real Album": {"01-a.mp3": 83, "02-b.mp3": 84}})
        self.build()
        cat = self.catalog()
        by_tag = {al["tag"]: al for al in cat["albums"]}
        self.assertIn("solo-one", by_tag)
        self.assertIn("solo-two", by_tag)
        self.assertIn("real-album", by_tag)
        self.assertEqual(len(by_tag["solo-one"]["tracks"]), 1)
        self.assertEqual(by_tag["solo-one"]["title"], "Solo One")
        self.assertEqual(by_tag["solo-one"]["tracks"][0]["title"], "Solo One")
        self.assertEqual(len(by_tag["real-album"]["tracks"]), 2)

    def test_interrupted_run_orphans_are_swept_not_read_as_clones(self):
        # round one dies after copying audio but before the catalog write;
        # round two must NOT refuse the artist's own songs as clones of
        # those ghosts — the sweep clears anything the catalog doesn't own
        x = synth_track(90)
        self.masters({"A": {"01-real.mp3": x}})
        write_wav("docs/audio/ghost-album/01-real.mp3", x)   # the orphan copy
        fp.build_index(Path("docs/audio"), Path("dna"), verbose=False)
        self.build()
        files = [tr["file"] for _, tr in self.flat()]
        self.assertEqual(files, ["01-real.mp3"],
                         "the real file publishes — no clone refusal")
        self.assertFalse(Path("docs/audio/ghost-album/01-real.mp3").exists(),
                         "the ghost is gone")
        self.assertEqual([t for t, _ in self.flat()], ["a"])

    def test_ask_clone_capital_answer_applies_to_all(self):
        import io
        old = {"album_tag": "a", "track": {"title": "T", "file": "01-t.mp3",
                                           "published": "2025-01-01", "sha256": "s"}}
        keep_stdin = sys.stdin
        try:
            sys.stdin = io.StringIO("K\n")
            self.assertEqual(mc.ask_clone(Path("x.mp3"), "X", "a/01-t.mp3", old, 0.0),
                             ("keep", True))
            sys.stdin = io.StringIO("n\n")
            self.assertEqual(mc.ask_clone(Path("x.mp3"), "X", "a/01-t.mp3", old, 0.0),
                             ("use-new", False))
            sys.stdin = io.StringIO("B\n")
            self.assertEqual(mc.ask_clone(Path("x.mp3"), "X", "a/01-t.mp3", old, 0.0),
                             ("both", True))
            sys.stdin = io.StringIO("\n")
            self.assertEqual(mc.ask_clone(Path("x.mp3"), "X", "a/01-t.mp3", old, 0.0),
                             ("keep", False))
        finally:
            sys.stdin = keep_stdin

    def test_titles_are_tidied(self):
        self.assertEqual(mc.tidy_title("  mobius__walking   (bounce)​ "),
                         "mobius walking (bounce)")
        self.assertEqual(mc.tidy_title("— Final Countdown —"), "Final Countdown")
        self.assertEqual(mc.tidy_title("‎"), "Untitled")

    def test_published_reads_the_files_own_date(self):
        self.masters({"A": {"01-old.mp3": 65}})
        ts = mc._dt.datetime(2025, 9, 1, 12, 0).timestamp()
        os.utime("masters/A/01-old.mp3", (ts, ts))
        self.build()
        tr = self.flat()[0][1]
        self.assertEqual(tr["published"], "2025-09-01",
                         "the catalog carries the day the song was made")

    def test_insane_file_dates_fall_back_to_today(self):
        self.masters({"A": {"01-epoch.mp3": 66}})
        os.utime("masters/A/01-epoch.mp3", (1, 1))          # 1970
        self.build()
        self.assertEqual(self.flat()[0][1]["published"], mc.today())


@unittest.skipUnless(FFMPEG, "ffmpeg not available")
@unittest.skipUnless(FFMPEG, "ffmpeg not available")
class TestLoudnessDecode(TmpRepo):
    """ffmpeg's -ac 2 pans a mono stream down to 0.707 a side (swresample's
    centre mix): a mono MP3 metered through it read 3 dB under and was boosted
    past every stereo neighbour. The meter decodes a mono source as one."""

    def test_a_mono_mp3_is_not_panned_down(self):
        sr = 48000
        t = np.arange(sr * 3) / sr
        m = 0.5 * np.sin(2 * np.pi * 440 * t)
        write_wav("mono.wav", m, sr=sr)
        write_wav("stereo.wav", np.stack([m, 0.5 * np.sin(2 * np.pi * 660 * t)], axis=1), sr=sr)
        for src in ("mono", "stereo"):
            subprocess.run([FFMPEG, "-v", "error", "-y", "-i", f"{src}.wav", "-b:a", "192k", f"{src}.mp3"], check=True)
        x, _ = fp.decode_audio("mono.mp3")
        self.assertEqual(x.shape[1], 2)
        self.assertAlmostEqual(float(np.abs(x).max()), 0.5, delta=0.03, msg="decoded at unity (a 0.707 here is the pan)")
        wav, mp3 = ft.loudness_stats(*fp.decode_audio("mono.wav")), ft.loudness_stats(*fp.decode_audio("mono.mp3"))
        self.assertAlmostEqual(wav["lufs"], mp3["lufs"], delta=0.3, msg="the MP3 meters as its master")
        self.assertAlmostEqual(wav["peak"], mp3["peak"], delta=0.5)
        x, _ = fp.decode_audio("stereo.mp3")
        self.assertEqual(x.shape[1], 2)
        self.assertFalse(np.array_equal(x[:, 0], x[:, 1]))

    def test_the_loudness_journal_resumes_a_run(self):
        self.masters({"A": {"01-x.mp3": synth_beat_track(124.0), "02-y.mp3": 42}})
        self.build()
        before = {tr["file"]: tr["gain"] for _, tr in self.flat()}
        cache = json.loads(Path("features-cache.json").read_text())
        for k in cache["by_sha"]:
            cache["by_sha"][k].pop("lv", None)
        Path("features-cache.json").write_text(json.dumps(cache))
        self.assertEqual(mc.main(["loudness", "--quiet", "--journal", "loud.jsonl"]), 0)
        rows = [json.loads(l) for l in Path("loud.jsonl").read_text().splitlines()]
        self.assertEqual(len(rows), 2, "each record metered once, journaled")
        # a second run with the journal meters nothing and lands the same gains
        cache = json.loads(Path("features-cache.json").read_text())
        for k in cache["by_sha"]:
            cache["by_sha"][k].pop("lv", None)
        Path("features-cache.json").write_text(json.dumps(cache))
        calls = []
        orig = ft.refresh_loudness
        ft.refresh_loudness = lambda p: calls.append(p) or orig(p)
        try:
            self.assertEqual(mc.main(["loudness", "--quiet", "--journal", "loud.jsonl"]), 0)
        finally:
            ft.refresh_loudness = orig
        self.assertEqual(calls, [], "the journal stands in for the meter")
        self.assertEqual({tr["file"]: tr["gain"] for _, tr in self.flat()}, before)


class TestIngestConversion(TmpRepo):
    def setUp(self):
        super().setUp()
        os.environ["MB8_FFMPEG"] = FFMPEG
        self._path = os.environ.get("PATH", "")
        os.environ["PATH"] = str(Path(FFMPEG).parent) + os.pathsep + self._path

    def tearDown(self):
        os.environ.pop("MB8_FFMPEG", None)
        os.environ["PATH"] = self._path
        super().tearDown()

    def test_wav_and_m4a_become_web_mp3s_and_keep_their_dates(self):
        write_wav("masters/A/01-fromwav.wav", synth_track(70))
        write_wav("scratch.wav", synth_track(171))
        subprocess.run([FFMPEG, "-nostdin", "-loglevel", "error",
                        "-i", "scratch.wav", "-c:a", "aac",
                        "masters/A/02-fromaac.m4a"], check=True)
        ts = mc._dt.datetime(2025, 11, 5, 10, 0).timestamp()
        os.utime("masters/A/01-fromwav.wav", (ts, ts))
        os.utime("masters/A/02-fromaac.m4a", (ts, ts))
        self.build()
        cat = self.catalog()
        files = sorted(tr["file"] for _, tr in self.flat(cat))
        self.assertEqual(files, ["01-fromwav.mp3", "02-fromaac.mp3"])
        for _, tr in self.flat(cat):
            self.assertEqual(tr["published"], "2025-11-05",
                             "conversion must not erase the day it was made")
        pub_audio = [p for p in Path("docs/audio").rglob("*") if p.is_file()]
        self.assertTrue(all(p.suffix == ".mp3" for p in pub_audio), pub_audio)
        # a re-run converts nothing (mp3 twins exist) and adds nothing
        self.build()
        self.assertEqual(len(self.flat()), 2)

    def test_the_folder_beats_the_embedded_album_tag(self):
        # a stale iTunes album tag must never override the drag: the folder
        # a song sits in IS the artist's statement of its album
        write_wav("scratch2.wav", synth_track(85))
        Path("masters/Night Drives").mkdir(parents=True)
        subprocess.run([FFMPEG, "-nostdin", "-loglevel", "error",
                        "-i", "scratch2.wav",
                        "-metadata", "album=Echoes of Us Album II",
                        "-metadata", "title=Neon Rain",
                        "-codec:a", "libmp3lame", "-b:a", "128k",
                        "masters/Night Drives/01-neon-rain.mp3"], check=True)
        self.build()
        cat = self.catalog()
        self.assertEqual([al["tag"] for al in cat["albums"]], ["night-drives"])
        self.assertEqual(cat["albums"][0]["title"], "Night Drives")
        self.assertEqual(cat["albums"][0]["tracks"][0]["title"], "Neon Rain",
                         "the TRACK title still comes from the tag")


class TestCatalogMix(TmpRepo):
    def test_tracks_carry_mix_blocks(self):
        self.masters({"A": {"01-x.mp3": synth_beat_track(126.0), "02-y.mp3": 12}})
        self.build()
        for _, tr in self.flat():
            self.assertIn("mix", tr)
            self.assertIn("mixable", tr["mix"])
        beaty = [tr for _, tr in self.flat() if "01-x" in tr["file"]][0]
        self.assertGreater(beaty["mix"]["mixable"], 0.5)
        self.assertLess(abs(beaty["mix"]["bpm"] - 126.0) / 126.0, 0.02)
        # the tempo the journey solvers plan by is the stable grid's (the
        # autocorrelation reads this record 125.8), not a second opinion
        self.assertEqual(beaty["features"]["bpm"], round(beaty["mix"]["bpm"], 1))

    def test_mixfix_grid_delta_and_pairs_graduate_to_canon(self):
        self.masters({"A": {"01-x.mp3": synth_beat_track(124.0)}})
        self.build()
        tag, tr = self.flat()[0]
        sha, grid0 = tr["sha256"], tr["mix"]["grid"]
        Path("mixfix.json").write_text(json.dumps({
            "grids": {sha: 0.02},
            "pairs": {f"{sha}|deadbeef": {"type": "fade"}},
        }))
        self.build()
        tag, tr = self.flat()[0]
        self.assertAlmostEqual(tr["mix"]["grid"], round(grid0 + 0.02, 3), places=3)
        self.assertTrue(tr["mix"].get("gridFixed"))
        cat = self.catalog()
        self.assertIn(f"{sha}|deadbeef", cat["mixfix"]["pairs"])

    def test_cache_upgrade_adds_mix_without_refeaturing(self):
        self.masters({"A": {"01-x.mp3": synth_beat_track(124.0)}})
        self.build()
        # simulate a pre-mix-engine cache: strip mix from the cached raw
        cache = json.loads(Path("features-cache.json").read_text())
        for k in cache["by_sha"]:
            cache["by_sha"][k].pop("mix", None)
        Path("features-cache.json").write_text(json.dumps(cache))
        calls = []
        orig = ft.extract
        ft.extract = lambda p: calls.append(p) or orig(p)
        try:
            self.build()
        finally:
            ft.extract = orig
        self.assertEqual(calls, [], "full re-extraction must not happen")
        _, tr = self.flat()[0]
        self.assertIn("bpm", tr["mix"], "mix block was upgraded in place")

    def test_cache_upgrade_remeters_loudness_without_refeaturing(self):
        self.masters({"A": {"01-x.mp3": synth_beat_track(124.0)}})
        self.build()
        _, tr0 = self.flat()[0]
        # simulate a record metered by the old meter: no version, no peak, a mono-downmix number
        cache = json.loads(Path("features-cache.json").read_text())
        for k in cache["by_sha"]:
            cache["by_sha"][k].pop("lv", None)
            cache["by_sha"][k].pop("peak", None)
            cache["by_sha"][k]["lufs"] = -30.0
        Path("features-cache.json").write_text(json.dumps(cache))
        calls = []
        orig = ft.extract
        ft.extract = lambda p: calls.append(p) or orig(p)
        try:
            self.build()
        finally:
            ft.extract = orig
        self.assertEqual(calls, [], "full re-extraction must not happen")
        cache = json.loads(Path("features-cache.json").read_text())
        raw = next(iter(cache["by_sha"].values()))
        self.assertEqual(raw["lv"], ft.LOUDNESS_VERSION, "re-metered in place")
        self.assertIn("peak", raw)
        self.assertNotEqual(raw["lufs"], -30.0)
        _, tr = self.flat()[0]
        self.assertEqual(tr["gain"], ft.track_gain(raw["lufs"], raw["peak"]))
        self.assertEqual(tr["gain"], tr0["gain"], "the same record meters the same")

    def to_v3(self):
        """The shipped cache's shape: a v3 file whose entries lack the
        instrumentation, were metered by the old meter and carry a v2 mix."""
        cache = json.loads(Path("features-cache.json").read_text())
        cache["v"] = 3
        for r in cache["by_sha"].values():
            r["v"] = 3
            for k in ("instr", "lv", "peak"):
                r.pop(k, None)
            r["mix"]["v"] = 2
        Path("features-cache.json").write_text(json.dumps(cache, indent=0) + "\n")
        return cache

    def test_a_v3_cache_upgrades_without_a_full_extract(self):
        self.masters({"A": {"01-x.mp3": synth_beat_track(124.0), "02-y.mp3": 42}})
        self.build()
        want = {tr["sha256"]: tr for _, tr in self.flat()}
        v3 = self.to_v3()

        def refuse(p):
            raise AssertionError(f"full extract of {p}")
        orig = ft.extract
        ft.extract = refuse
        try:
            self.assertEqual(self.build(), 0)
        finally:
            ft.extract = orig
        cache = json.loads(Path("features-cache.json").read_text())
        self.assertEqual(cache["v"], ft.FEATURES_VERSION, "written back as v4")
        for sha, r in cache["by_sha"].items():
            self.assertEqual((r["v"], r["lv"], r["mix"]["v"]),
                             (ft.FEATURES_VERSION, ft.LOUDNESS_VERSION, ft.MIX_VERSION))
            for k in ("duration", "centroid", "entropy", "onset_rate", "bpm", "env"):
                self.assertEqual(r[k], v3["by_sha"][sha][k], f"{k} kept as cached")
        for _, tr in self.flat():
            w = want[tr["sha256"]]
            self.assertEqual(tr["features"], w["features"], "instr and texture come back")
            self.assertEqual(tr["gain"], w["gain"])

    def test_refresh_v4_matches_a_fresh_extract(self):
        for name, x in (("a.wav", synth_beat_track(124.0)), ("b.wav", synth_track(42))):
            write_wav(name, x)
            full = ft.extract(name)
            old = {k: v for k, v in full.items() if k not in ("instr", "lv", "peak")}
            old.update(v=3, lufs=-30.0, dynamics=1.0)
            up = ft.refresh_v4(name, old)
            self.assertEqual(up, full, f"{name}: instr and the meter, bit for bit")
            # an entry whose meter is current is not decoded for the meter again
            cur = dict(full, v=3)
            cur.pop("instr")
            orig = ft.decode_audio
            ft.decode_audio = lambda *a, **k: (_ for _ in ()).throw(AssertionError("meter decode"))
            try:
                self.assertEqual(ft.refresh_v4(name, cur), full)
            finally:
                ft.decode_audio = orig

    def test_a_killed_upgrade_resumes(self):
        self.masters({"A": {"01-x.mp3": synth_beat_track(124.0), "02-y.mp3": 42}})
        self.build()
        self.to_v3()
        calls = []
        orig, ck = ft.refresh_v4, mc.CACHE_CHECKPOINT_S

        def dies_on_the_second(p, raw):
            calls.append(p)
            if len(calls) == 2:
                raise KeyboardInterrupt
            return orig(p, raw)
        mc.CACHE_CHECKPOINT_S = 0.0
        ft.refresh_v4 = dies_on_the_second
        try:
            with self.assertRaises(KeyboardInterrupt):
                self.build()
            cache = json.loads(Path("features-cache.json").read_text())
            self.assertEqual(sorted(r["v"] for r in cache["by_sha"].values()), [3, 4],
                             "the first record's upgrade was checkpointed")
            calls.clear()
            ft.refresh_v4 = lambda p, raw: calls.append(p) or orig(p, raw)
            self.assertEqual(self.build(), 0)
        finally:
            ft.refresh_v4, mc.CACHE_CHECKPOINT_S = orig, ck
        self.assertEqual(len(calls), 1, "the resumed run upgrades only what was left")
        cache = json.loads(Path("features-cache.json").read_text())
        self.assertTrue(all(r["v"] == ft.FEATURES_VERSION for r in cache["by_sha"].values()))

    def test_the_gain_in_the_catalog_is_the_law(self):
        self.masters({"A": {"01-x.mp3": synth_beat_track(124.0)}})
        self.build()
        cache = json.loads(Path("features-cache.json").read_text())
        raw = next(iter(cache["by_sha"].values()))
        _, tr = self.flat()[0]
        self.assertEqual(tr["gain"], ft.track_gain(raw["lufs"], raw["peak"]))
        if tr["gain"] > 0:
            self.assertLessEqual(tr["gain"] + raw["peak"], ft.TRUE_PEAK_CEILING + 1e-9,
                                 "no boost pushes the true peak past the ceiling")

    def test_loudness_subcommand_remeters_the_published_records(self):
        self.masters({"A": {"01-x.mp3": synth_beat_track(124.0), "02-y.mp3": 42}})
        self.build()
        before = {tr["file"]: tr["gain"] for _, tr in self.flat()}
        # a catalog whose gains are stale and a cache metered by the old meter
        cat = self.catalog()
        for al in cat["albums"]:
            for tr in al["tracks"]:
                tr["gain"] = 0.0
        Path("docs/catalog.json").write_text(json.dumps(cat, indent=1) + "\n")
        cache = json.loads(Path("features-cache.json").read_text())
        for k in cache["by_sha"]:
            cache["by_sha"][k].pop("lv", None)
        Path("features-cache.json").write_text(json.dumps(cache))
        self.assertEqual(mc.main(["loudness", "--quiet"]), 0)
        after = {tr["file"]: tr["gain"] for _, tr in self.flat()}
        self.assertEqual(after, before, "the gains come back from the audio tree alone")
        cache = json.loads(Path("features-cache.json").read_text())
        self.assertTrue(all(r.get("lv") == ft.LOUDNESS_VERSION for r in cache["by_sha"].values()),
                        "a current cache is brought up to the meter in place")
        # a cache from an older FEATURES_VERSION is left for the next build; the gains still land
        cache["v"] = ft.FEATURES_VERSION - 1
        for k in cache["by_sha"]:
            cache["by_sha"][k].pop("lv", None)
        stale = json.dumps(cache)
        Path("features-cache.json").write_text(stale)
        cat = self.catalog()
        cat["albums"][0]["tracks"][0]["gain"] = 0.0
        Path("docs/catalog.json").write_text(json.dumps(cat, indent=1) + "\n")
        self.assertEqual(mc.main(["loudness", "--quiet"]), 0)
        self.assertEqual({tr["file"]: tr["gain"] for _, tr in self.flat()}, before)
        self.assertEqual(Path("features-cache.json").read_text(), stale, "a stale cache is not touched")
        # a record whose bytes are not the catalog's is skipped, not metered
        tag, tr = self.flat()[0]
        write_wav(Path("docs/audio") / tag / tr["file"], synth_track(99))
        cat = self.catalog()
        cat["albums"][0]["tracks"][0]["gain"] = 0.0
        Path("docs/catalog.json").write_text(json.dumps(cat, indent=1) + "\n")
        self.assertEqual(mc.main(["loudness", "--quiet"]), 0)
        self.assertEqual(self.flat()[0][1]["gain"], 0.0, "not the bytes the catalog names: left alone")


# ---------------------------------------------------------------- doctor

class TestDoctor(TmpRepo):
    def seed(self):
        self.masters({"Album One": {"01-alpha.mp3": 61, "02-beta.mp3": 62}})
        # a stray non-audio file in masters is ignored by the scan
        # (.wav is no longer junk — it converts — so the stray is a .txt)
        Path("masters/Album One/session-notes.txt").write_text("takes 3 and 7")
        # give the album explicit art so doctor's art check passes
        Path("masters/Album One/cover.png").write_bytes(
            b"\x89PNG\r\n\x1a\n" + b"\x00" * 32)
        self.build()

    def doctor(self):
        return mc.main(["doctor", "--no-net"])

    def test_clean_pass(self):
        self.seed()
        self.assertEqual(self.doctor(), 0)

    def test_fails_on_missing_field(self):
        self.seed()
        cat = json.loads(Path("docs/catalog.json").read_text())
        del cat["albums"][0]["tracks"][0]["sha256"]
        Path("docs/catalog.json").write_text(json.dumps(cat))
        self.assertEqual(self.doctor(), 1)

    def test_fails_on_duplicate_hash(self):
        self.seed()
        cat = json.loads(Path("docs/catalog.json").read_text())
        trs = cat["albums"][0]["tracks"]
        trs[1]["sha256"] = trs[0]["sha256"]
        Path("docs/catalog.json").write_text(json.dumps(cat))
        self.assertEqual(self.doctor(), 1)

    def test_fails_on_master_in_tree(self):
        self.seed()
        write_wav("docs/audio/album-one/oops.wav", synth_track(1, dur=1.0))
        self.assertEqual(self.doctor(), 1)

    def test_fails_on_stale_fingerprint(self):
        self.seed()
        for f in Path("dna").rglob("*.fp"):
            f.unlink()
        self.assertEqual(self.doctor(), 1)

    def test_a_fresh_clone_is_clean_and_its_build_refingerprints_nothing(self):
        # a checkout dates files by checkout order: every .fp older than its
        # MP3 read 'stale' and failed the doctor on every fresh clone
        self.seed()
        index = Path("dna/index.json").read_text()
        for f in Path("dna").rglob("*.fp"):
            st = f.stat()
            os.utime(f, (st.st_atime, st.st_mtime - 16))
        self.assertEqual(self.doctor(), 0, "with the committed index")
        Path("dna/index.json").unlink()
        self.assertEqual(self.doctor(), 0, "with no index: the catalog's sha names the bytes")
        calls = []
        orig = fp.fingerprint_file
        fp.fingerprint_file = lambda p: calls.append(p) or orig(p)
        try:
            self.build()
        finally:
            fp.fingerprint_file = orig
        self.assertEqual(calls, [], "seeded by hashing, not by fingerprinting")
        self.assertEqual(Path("dna/index.json").read_text(), index)
        self.assertEqual(self.doctor(), 0)

    def test_fails_on_an_mp3_replaced_without_a_rebuild(self):
        self.seed()
        tag, tr = self.flat()[0]
        write_wav(Path("docs/audio") / tag / tr["file"], synth_track(64))
        self.assertEqual(self.doctor(), 1)

    def test_fails_when_the_fingerprint_algorithm_moved(self):
        self.seed()
        idx = json.loads(Path("dna/index.json").read_text())
        idx["fp_version"] = "MB8FP1/11025/0.37/0.023/33/300-2000/0"
        Path("dna/index.json").write_text(json.dumps(idx))
        self.assertEqual(self.doctor(), 1)

    def test_fails_on_missing_file(self):
        self.seed()
        cat = json.loads(Path("docs/catalog.json").read_text())
        first = Path("docs/audio/album-one") / cat["albums"][0]["tracks"][0]["file"]
        first.unlink()
        self.assertEqual(self.doctor(), 1)

    def test_stems_gate_compares_by_sha_with_the_committed_catalog(self):
        self.seed()

        def git(*a):
            subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t",
                            "-c", "commit.gpgsign=false", *a],
                           check=True, capture_output=True)

        def save(cat):
            Path("docs/catalog.json").write_text(json.dumps(cat, indent=1, ensure_ascii=False) + "\n")

        git("init", "-q")
        cat = self.catalog()
        cat["albums"][0]["tracks"][0]["mix"]["stems"] = {"sv": 2, "hz": 12.0, "d": "0919"}
        save(cat)
        git("add", "docs/catalog.json")
        git("commit", "-q", "-m", "shipped")
        self.assertEqual(self.doctor(), 0, "kept, and a record never separated is no loss")
        # a new record (a new sha) arrives without stems: tolerated
        write_wav("masters/Album One/03-gamma.mp3", synth_track(63))
        self.build()
        self.assertEqual(len(self.flat()), 3)
        self.assertEqual(self.doctor(), 0)
        # a build that drops a block HEAD shipped fails the publish
        cat = self.catalog()
        stems = cat["albums"][0]["tracks"][0]["mix"].pop("stems")
        save(cat)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(self.doctor(), 1)
        self.assertIn("1 record(s) lost the mix.stems block", out.getvalue())
        # …but a sha the catalog no longer carries (replaced by a new name) is not a loss
        cat["albums"][0]["tracks"][0]["sha256"] = "0" * 64
        save(cat)
        self.assertEqual(self.doctor(), 0)
        self.assertTrue(stems)

    def test_size_budget_holds_the_shipped_catalog(self):
        # the shipped catalog is 1617 KB gzipped (stems ~759 KB + score
        # ~807 KB): the old 1536 KB ceiling failed it and stopped publish.sh
        self.seed()
        cat = self.catalog()
        rng = np.random.default_rng(5)

        def pad_to(kb):
            n = kb * 1024
            for _ in range(4):
                cat["pad"] = base64.b64encode(rng.bytes(max(0, n))).decode()
                text = (json.dumps(cat, indent=1, ensure_ascii=False) + "\n").encode()
                n += kb * 1024 - len(gzip.compress(text))
            Path("docs/catalog.json").write_bytes(text)
            got = len(gzip.compress(text)) / 1024
            self.assertAlmostEqual(got, kb, delta=2)

        pad_to(1617)
        self.assertEqual(self.doctor(), 0)
        pad_to(1860)
        self.assertEqual(self.doctor(), 1)


class TestShippedCatalog(unittest.TestCase):
    """The catalog the repo actually ships (docs/catalog.json) must be a
    valid v2 album catalog whose hashes match the audio on disk — the
    label's word is checked, not assumed."""

    @classmethod
    def setUpClass(cls):
        cls.root = Path(__file__).resolve().parent.parent
        cls.cat = json.loads((cls.root / "docs/catalog.json").read_text("utf-8"))

    def test_schema_and_hashes(self):
        cat = self.cat
        self.assertEqual(cat["version"], 2)
        self.assertTrue(cat["albums"], "ships at least one record")
        # The MASTER COPY is always docs/audio/, whatever `base` says. `base`
        # is where LISTENERS fetch from — once it graduates to a CDN it is an
        # absolute URL, and joining that onto a path yields
        # docs/https:/media.aethrakairos.com/audio, so every track would read
        # as missing from disk when nothing had moved at all.
        base = self.root / "docs" / "audio"
        for al in cat["albums"]:
            for k in ("title", "tag", "tracks"):
                self.assertIn(k, al)
            if al.get("art"):
                self.assertTrue((base / al["tag"] / al["art"]).exists(),
                                al["tag"] + " cover art exists")
            for t in al["tracks"]:
                f = base / al["tag"] / t["file"]
                self.assertTrue(f.exists(), str(f))
                self.assertEqual(hashlib.sha256(f.read_bytes()).hexdigest(),
                                 t["sha256"], t["title"] + " hash matches disk")
                self.assertGreater(t["mix"]["bpm"], 0)
                self.assertRegex(t["mix"]["key"], r"^\d{1,2}[AB]$")
                for k in ("energy", "brightness", "entropy", "onsets"):
                    self.assertIn(k, t["features"])

    def test_the_shipped_data_is_what_the_current_pipeline_says(self):
        # the score's label is the rate its steps have (tools/migrate_env_bpm.py:
        # labelled 12, the light ran seconds late), every key was read by the
        # current detector (tools/rekey.py), and the tempo the journey solvers
        # plan by is the grid's where the grid is sound — catalog_bpm leaves
        # the shipped value where it is
        for al in self.cat["albums"]:
            for t in al["tracks"]:
                name = f"{al['tag']}/{t['file']}"
                env = t["env"]
                self.assertEqual(env["hz"], 12.3047, name)
                for k in ("b", "m", "t", "o"):
                    self.assertLessEqual(abs(len(env[k]) - t["duration"] * env["hz"]), 3, f"{name}: {k}")
                self.assertEqual(t["mix"]["kv"], ft.KEY_VERSION, name)
                bpm = t["features"]["bpm"]
                self.assertEqual(ft.catalog_bpm({"bpm": bpm, "mix": t["mix"]}), bpm, name)

    def test_every_shipped_record_carries_a_gain_inside_the_law(self):
        # the per-record loudness gain the player applies: present, bounded,
        # and never a boost past +6 or a cut past -12 (ftmod.track_gain)
        gains = [t.get("gain") for al in self.cat["albums"] for t in al["tracks"]]
        self.assertTrue(all(isinstance(g, (int, float)) for g in gains), "every record is metered")
        self.assertTrue(all(-12.0 <= g <= 6.0 for g in gains), "inside the law's clamps")


if __name__ == "__main__":
    unittest.main(verbosity=2)
