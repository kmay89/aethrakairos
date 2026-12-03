#!/usr/bin/env python3
"""features.py — the Python fallback feature extractor for the Möbius⁸ catalog.

Definitions mirror the wizard's calibrated meters and the player's DSP engine:

  lufs       ITU-R BS.1770-4 integrated loudness. The K-weighting biquads are
             the wizard's exact 48 kHz coefficients, so audio is resampled to
             48 kHz for this measurement only.
  dynamics   a loudness-range-like spread: p95 − p10 of the 400 ms / 100 ms
             K-weighted block loudnesses that survive the −70 LUFS gate.
  centroid   power-weighted spectral centroid in Hz (the DSP engine's
             definition: power-weighted, band edges from the real sample rate).
  entropy    power-weighted normalized spectral entropy, 0–1 (H / log2 N).
  onset_rate SuperFlux-lite onsets per second: log-magnitude flux half-wave
             rectified against a ±1-bin max filter of the previous frame,
             thresholded at 1.6× a running median (median, not mean+σ —
             flux is heavy-tailed).
  bpm        autocorrelation of a 100 Hz onset envelope, smallest strong local
             maximum (the fundamental, not a subharmonic), parabolic
             refinement, folded into 70–180. 0 when the material is unpitched
             or beatless — the solver treats 0 as a wildcard.

These are the RAW measures. make_catalog.py computes the catalog-wide 0–1
normalization (energy from lufs+dynamics, brightness from centroid, onsets
from onset_rate) and re-emits it every build so the space stays calibrated
as the library grows. Raw measures are what features-cache.json stores,
keyed by content SHA-256 — recomputing is never needed for a known hash.

Requires numpy. WAV decodes natively; anything else goes through ffmpeg.
"""

import argparse
import json
import sys
from pathlib import Path

try:
    import numpy as np
except ImportError:  # pragma: no cover
    sys.exit("features.py needs numpy:  pip install numpy")

from fingerprint import decode_audio, decode_mono, resample_poly

try:  # optional ~100× speedup for the sample-loop IIR; numpy-only path remains
    from scipy.signal import lfilter as _lfilter
except ImportError:  # pragma: no cover
    _lfilter = None

try:
    from scipy.ndimage import median_filter
except ImportError:  # pragma: no cover — a slower pure-numpy fallback
    def median_filter(a, size):
        """A tiny 2-D median filter (edge-replicated), used only when scipy
        is unavailable. size=(t,1) or (1,f): exactly what instrumentation()
        calls with, so a full general implementation isn't needed."""
        ta, fa = size
        pt, pf = ta // 2, fa // 2
        padded = np.pad(a, ((pt, ta - 1 - pt), (pf, fa - 1 - pf)), mode="edge")
        out = np.empty_like(a)
        if ta > 1:
            for i in range(a.shape[0]):
                out[i] = np.median(padded[i:i + ta, pf:pf + a.shape[1]], axis=0)
        else:
            for j in range(a.shape[1]):
                out[:, j] = np.median(padded[pt:pt + a.shape[0], j:j + fa], axis=1)
        return out

FFT = 2048
HOP = 512
ONSET_ENV_HZ = 100.0
BPM_LO, BPM_HI = 70.0, 180.0

FEATURES_VERSION = 4      # v4: adds instrumentation/texture (bass/perc/tonal/air via median-filter HPSS)
# THE METER. v2: BS.1770-4 over the two channels the player plays (it metered
# a mono downmix, which under-reads a stereo record by 3–6 dB — correlated
# channels sum to +3, uncorrelated to +6 — so the gain law boosted most of the
# catalog 3–6 dB past its target, into the limiter; a mono source is heard on
# both speakers and is metered as two) and a 4× true peak (dBTP), which the
# gain law reads as a ceiling. A cached record metered before this is
# re-metered in place (refresh_loudness), nothing else recomputed.
LOUDNESS_VERSION = 2
LOUDNESS_TARGET = -14.0   # LUFS: the street level the per-record gain aims at
TRUE_PEAK_CEILING = -1.0  # dBTP: no BOOST pushes a record's true peaks past this


# ------------------------------------------------------- BS.1770-4 loudness

def _biquad(x, b0, b1, b2, a1, a2):
    if _lfilter is not None:
        return _lfilter([b0, b1, b2], [1.0, a1, a2], x)
    y = np.empty_like(x)
    x1 = x2 = y1 = y2 = 0.0
    for i in range(len(x)):
        yi = b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
        x2, x1, y2, y1 = x1, x[i], y1, yi
        y[i] = yi
    return y


def _k_weight_48k(x):
    """The wizard's exact 48 kHz K-weighting chain (shelf then high-pass)."""
    s1 = _biquad(x, 1.53512485958697, -2.69169618940638, 1.19839281085285,
                 -1.69065929318241, 0.73248077421585)
    return _biquad(s1, 1.0, -2.0, 1.0, -1.99004745483398, 0.99007225036621)


_CH_WEIGHTS = (1.0, 1.0)  # L, R per BS.1770-4 (decode_audio hands over two channels at most)


def loudness_blocks(x, sr):
    """Gated 400 ms block loudnesses (LUFS) at 48 kHz, per BS.1770-4. x is
    mono (n,) or channels (n, ch): every channel is K-weighted on its own and
    the weighted mean-squares are SUMMED — a stereo record is not its mono
    downmix."""
    x = np.asarray(x, dtype=np.float64)
    if x.ndim == 1:
        x = x[:, None]
    if sr != 48000:
        x = np.stack([resample_poly(x[:, c], sr, 48000) for c in range(x.shape[1])], axis=1)
        sr = 48000
    bl, hop = int(sr * 0.4), int(sr * 0.1)
    if len(x) < bl:
        return np.array([])
    sq = np.zeros(len(x))
    for ch in range(x.shape[1]):
        f = _k_weight_48k(np.ascontiguousarray(x[:, ch]))
        sq += (_CH_WEIGHTS[ch] if ch < len(_CH_WEIGHTS) else 1.0) * f * f
    c = np.concatenate(([0.0], np.cumsum(sq)))
    starts = np.arange(0, len(f) - bl + 1, hop)
    z = (c[starts + bl] - c[starts]) / bl
    lb = -0.691 + 10 * np.log10(z + 1e-15)
    return lb[lb > -70.0]


def integrated_lufs(x, sr):
    lb = loudness_blocks(x, sr)
    if len(lb) == 0:
        return float("-inf"), 0.0
    z = 10 ** ((lb + 0.691) / 10)
    rel_thr = -0.691 + 10 * np.log10(z.mean()) - 10
    kept = lb[lb > rel_thr]
    if len(kept) == 0:
        return float("-inf"), 0.0
    zk = 10 ** ((kept + 0.691) / 10)
    lufs = -0.691 + 10 * np.log10(zk.mean())
    dyn = float(np.percentile(lb, 95) - np.percentile(lb, 10))
    return float(lufs), dyn


def _tp_phases(over=4, taps=48):
    """The 4× interpolator of BS.1770-4 Annex 2 as polyphase branches (12 taps
    each): a Kaiser-windowed sinc, each branch DC-exact. Branch 0 is the
    samples themselves and is left out — the caller reads them directly."""
    k = np.arange(taps) - (taps - 1) / 2
    h = np.sinc(k / over) * np.kaiser(taps, 7.0)
    return [h[p::over] / h[p::over].sum() for p in range(1, over)]


_TP_PHASES = _tp_phases()


def true_peak_dbtp(x, sr=48000):
    """The record's true peak in dBTP: the largest absolute value of the 4×
    oversampled signal over every channel — what a converter's reconstruction
    filter reaches BETWEEN samples, which on a brickwalled master sits above
    the sample peak. (Annex 2 allows the 4× filter down to 44.1 kHz; sr is
    only documentary here.)"""
    x = np.asarray(x, dtype=np.float64)
    if x.ndim == 1:
        x = x[:, None]
    if len(x) == 0:
        return -70.0
    peak = 0.0
    for ch in range(x.shape[1]):
        c = np.ascontiguousarray(x[:, ch])
        peak = max(peak, float(np.abs(c).max()))
        for hp in _TP_PHASES:
            peak = max(peak, float(np.abs(np.convolve(c, hp, mode="full")).max()))
    return round(float(20 * np.log10(peak)), 2) if peak > 1e-7 else -70.0


def loudness_stats(x, sr):
    """The meter's block of a raw: integrated LUFS, dynamics (95th–10th
    percentile of the block loudnesses), the true peak, and the meter's version."""
    lufs, dyn = integrated_lufs(x, sr)
    return {"lufs": round(lufs, 2) if lufs != float("-inf") else -70.0,
            "dynamics": round(dyn, 2),
            "peak": true_peak_dbtp(x, sr),
            "lv": LOUDNESS_VERSION}


def refresh_loudness(path):
    """The cache-upgrade path for a record metered before LOUDNESS_VERSION:
    one decode of the channels the player plays, the meter, nothing else
    recomputed."""
    x, sr = decode_audio(path)
    return loudness_stats(x, sr)


def track_gain(lufs, peak=None):
    """THE GAIN LAW: the catalog's per-record gain in dB, toward the -14 LUFS
    street level — boost capped at +6 (headroom), cut at -12 (sanity). A
    BOOST stops where the record's true peaks would pass -1 dBTP: a quiet
    record with tall peaks is lifted only as far as its peaks allow, not into
    the limiter. A cut is the loudness's alone — peaks never deepen it, so a
    brickwalled master that decodes with codec overshoot (+3 dBFS samples
    are common) is not pulled under the level everything else plays at; the
    player's limiter is there for those. None when the record was not
    metered (a hand-edited catalog without it plays at unity)."""
    if not isinstance(lufs, (int, float)) or isinstance(lufs, bool) or lufs <= -70:
        return None
    g = LOUDNESS_TARGET - float(lufs)
    if g > 0 and isinstance(peak, (int, float)) and not isinstance(peak, bool) and peak > -70:
        g = min(g, max(0.0, TRUE_PEAK_CEILING - float(peak)))
    return round(max(-12.0, min(6.0, g)), 2)


# ------------------------------------------------------- spectral features

def stft_power(mono, sr):
    if len(mono) < FFT:
        mono = np.pad(mono, (0, FFT - len(mono)))
    n_frames = 1 + (len(mono) - FFT) // HOP
    win = np.hanning(FFT)
    frames = np.lib.stride_tricks.as_strided(
        mono, shape=(n_frames, FFT),
        strides=(mono.strides[0] * HOP, mono.strides[0])).copy()
    spec = np.abs(np.fft.rfft(frames * win, axis=1)) ** 2
    freqs = np.fft.rfftfreq(FFT, 1.0 / sr)
    return spec, freqs


def spectral_stats(spec, freqs):
    """Power-weighted centroid (Hz) and normalized entropy (0–1),
    averaged over frames that carry signal."""
    power = spec.sum(axis=1)
    gate = power > max(1e-12, np.percentile(power, 20) * 0.1)
    if not gate.any():
        return 0.0, 0.0
    s = spec[gate]
    cent = (s * freqs).sum(axis=1) / (s.sum(axis=1) + 1e-30)
    p = s / (s.sum(axis=1, keepdims=True) + 1e-30)
    H = -(p * np.log2(p + 1e-30)).sum(axis=1) / np.log2(s.shape[1])
    return float(cent.mean()), float(H.mean())


def onset_curve(spec, sr):
    """SuperFlux-lite onset strength per STFT frame + boolean onset flags."""
    logm = np.log1p(1e4 * np.sqrt(spec))
    # ±1-bin max filter of the PREVIOUS frame kills vibrato false hits
    prev = logm[:-1]
    prev_max = np.maximum(prev, np.maximum(
        np.pad(prev[:, 1:], ((0, 0), (0, 1)), mode="edge"),
        np.pad(prev[:, :-1], ((0, 0), (1, 0)), mode="edge")))
    flux = np.maximum(0.0, logm[1:] - prev_max).sum(axis=1)
    if len(flux) == 0:
        return np.array([]), np.array([], dtype=bool)
    # running median threshold (heavy-tailed distribution → median, not mean+σ)
    k = max(1, int(round(1.0 * sr / HOP)))  # ~1 s window
    med = np.empty_like(flux)
    for i in range(len(flux)):
        lo, hi = max(0, i - k), min(len(flux), i + k + 1)
        med[i] = np.median(flux[lo:hi])
    hits = flux > np.maximum(1.6 * med, 1e-9)
    # debounce 0.12 s
    min_gap = max(1, int(round(0.12 * sr / HOP)))
    onsets = np.zeros_like(hits)
    last = -min_gap
    for i in np.flatnonzero(hits):
        if i - last >= min_gap:
            onsets[i] = True
            last = i
    return flux, onsets


def estimate_bpm(flux, onsets, sr):
    """Autocorrelate a 100 Hz onset envelope; smallest strong local maximum,
    parabolic refinement, octave fold into 70–180. Returns 0.0 for beatless."""
    if len(flux) == 0 or onsets.sum() < 8:
        return 0.0
    frame_hz = sr / HOP
    t_env = np.arange(int(len(flux) * ONSET_ENV_HZ / frame_hz)) / ONSET_ENV_HZ
    idx = np.minimum((t_env * frame_hz).astype(int), len(flux) - 1)
    env = flux[idx]
    env = env - env.mean()
    if np.abs(env).sum() < 1e-9:
        return 0.0
    lag_min = int(ONSET_ENV_HZ * 60.0 / 200.0)     # 200 bpm
    lag_max = int(ONSET_ENV_HZ * 60.0 / 50.0)      # 50 bpm
    if len(env) < lag_max * 3:
        return 0.0
    ac = np.correlate(env, env, mode="full")[len(env) - 1:]
    ac = ac / (ac[0] + 1e-30)
    seg = ac[lag_min:lag_max + 1]
    if len(seg) < 3:
        return 0.0
    # local maxima, strong = above 0.25 and above 60% of global max in range
    strong = []
    thresh = max(0.25, 0.6 * seg.max())
    for i in range(1, len(seg) - 1):
        if seg[i] >= seg[i - 1] and seg[i] >= seg[i + 1] and seg[i] >= thresh:
            strong.append(i)
    if not strong:
        return 0.0
    i = strong[0] + lag_min                        # smallest lag = fundamental
    # parabolic interpolation around the peak
    if 1 <= i < len(ac) - 1:
        a, b, c = ac[i - 1], ac[i], ac[i + 1]
        denom = a - 2 * b + c
        i = i + (0.5 * (a - c) / denom if abs(denom) > 1e-12 else 0.0)
    bpm = 60.0 * ONSET_ENV_HZ / i
    while bpm < BPM_LO:
        bpm *= 2
    while bpm > BPM_HI:
        bpm /= 2
    return round(float(bpm), 1)


# ------------------------------------------------------- mix analysis
# The mix engine's substrate: a beat grid (Ellis dynamic-programming beat
# tracker over the same SuperFlux onset envelope the features use), a
# downbeat, a Camelot key (chromagram → Krumhansl–Schmuckler), 16-bar
# mixable in/out regions aligned to downbeats, and a `mixable` confidence
# that tells the player when NOT to beatmix (the piano rule).

MIX_VERSION = 3      # v3: adds structure (energy-arc sections, ported from analyzeStructure())
                     #     the key fields carry their own stamp (mix.kv = KEY_VERSION, below)

# Krumhansl–Kessler key profiles (major, minor)
_KK_MAJOR = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09,
                      2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
_KK_MINOR = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53,
                      2.54, 4.75, 3.98, 2.69, 3.34, 3.17])
# Camelot wheel: index = pitch class of the tonic. B = major, A = minor.
_CAMELOT_MAJOR = {0: '8B', 1: '3B', 2: '10B', 3: '5B', 4: '12B', 5: '7B',
                  6: '2B', 7: '9B', 8: '4B', 9: '11B', 10: '6B', 11: '1B'}
_CAMELOT_MINOR = {0: '5A', 1: '12A', 2: '7A', 3: '2A', 4: '9A', 5: '4A',
                  6: '11A', 7: '6A', 8: '1A', 9: '8A', 10: '3A', 11: '10A'}


# Three key profiles vote together. Krumhansl–Kessler (1982) are the classic
# probe-tone weights; Temperley (1999) sharpens the leading tone; Albrecht &
# Shanahan (2013) were fitted on a large corpus of real scores and carry the
# most tonic weight. One profile family alone mistakes a dominant-heavy chorus
# for its own key about a third of the time on synthetic songs; the ensemble
# halves that, and lands within one Camelot step better than nine times in ten.
_TP_MAJOR = np.array([5.0, 2.0, 3.5, 2.0, 4.5, 4.0, 2.0, 4.5, 2.0, 3.5, 1.5, 4.0])
_TP_MINOR = np.array([5.0, 2.0, 3.5, 4.5, 2.0, 4.0, 2.0, 4.5, 3.5, 2.0, 1.5, 4.0])
_AS_MAJOR = np.array([0.238, 0.006, 0.111, 0.006, 0.137, 0.094, 0.016, 0.214, 0.009, 0.080, 0.008, 0.081])
_AS_MINOR = np.array([0.220, 0.006, 0.104, 0.123, 0.019, 0.103, 0.012, 0.214, 0.062, 0.022, 0.061, 0.052])
_KEY_PROFILES = ((_KK_MAJOR, _KK_MINOR), (_TP_MAJOR, _TP_MINOR), (_AS_MAJOR, _AS_MINOR))

# KEY_VERSION stamps the key fields alone (mix.kv): the detector can be rebuilt
# without invalidating the beat grid, the regions and the structure, which are
# the expensive part of a mix block and did not change.
KEY_VERSION = 3      # v3: power summed per note, no log (v2's log leaned a fifth up); v2: tuning-corrected 2.7 Hz chroma, Pearson, profile ensemble


def key_chroma(mono, sr):
    """A pitch-class profile fit to be judged.

    The old chroma came off the 2048-point analysis STFT: 21.5 Hz bins, which
    below ~700 Hz are wider than a semitone, so most of the harmonic energy of
    any bass-driven track was smeared across neighbouring pitch classes — and
    the profile it produced read as C major (8B) for nearly the whole catalog.
    This one is built for the job: an 8192-point window at 22.05 kHz (2.7 Hz
    bins, finer than a semitone from the lowest note used), the band 65–2500 Hz
    where the harmony lives, a tuning estimate so a record mastered 20 cents
    flat still votes for its own notes, and per-frame normalisation so the
    loudest section does not own the vote. Returns (chroma[12] summing to 1,
    tuning offset in semitones) or (None, 0) with no usable signal.

    Each NOTE (MIDI 36–87) is its bins' power summed and square-rooted — an
    amplitude — and a pitch class is the sum of its notes. v2 log-compressed
    every bin instead, which lifted each note's quiet 3rd harmonic (a fifth up)
    toward its fundamental: the tonic fed the dominant, the dominant fed the
    second, and the profile slid a fifth up: on the held-out key bench
    (tests/test_pipeline.py) v2 read 92 of 144 exactly and 27 a fifth up,
    and the mix fixture's E minor read 9B. Summed power keeps a fundamental
    above its overtones: 140 of 144 exact, 4 a fifth up. Subtracting fixed
    3rd/5th-harmonic fractions (they delete real octave-plus-fifth voicings),
    a wider band and a bass tie-break (a tuned 808 hijacks it) were all
    tried and measured worse or no better, so they are not here."""
    if sr != 22050:
        mono = resample_poly(mono, sr, 22050)
        sr = 22050
    n, hop = 8192, 4096
    if len(mono) < n:
        mono = np.pad(mono, (0, n - len(mono)))
    nf = 1 + (len(mono) - n) // hop
    win = np.hanning(n)
    frames = np.lib.stride_tricks.as_strided(
        mono, shape=(nf, n), strides=(mono.strides[0] * hop, mono.strides[0])).copy()
    mag = np.abs(np.fft.rfft(frames * win, axis=1))
    freqs = np.fft.rfftfreq(n, 1.0 / sr)
    band = (freqs >= 65.0) & (freqs <= 2500.0)
    mag = mag[:, band]
    midi = 69.0 + 12.0 * np.log2(freqs[band] / 440.0)
    if not np.isfinite(mag).all() or mag.sum() <= 0:
        return None, 0.0
    # tuning: the cents offset that makes the energy-weighted pitch histogram peakiest
    frac = midi - np.round(midi)
    w = np.sqrt(mag).sum(axis=0)
    best, offset = -1.0, 0.0
    for off in np.arange(-0.5, 0.5, 0.05):
        d = ((frac - off + 0.5) % 1.0) - 0.5
        score = float((w * np.exp(-(d * d) / (2 * 0.12 * 0.12))).sum())
        if score > best:
            best, offset = score, float(off)
    note = np.round(midi - offset).astype(int)
    power = mag * mag
    chroma_f = np.zeros((power.shape[0], 12))
    for m in np.unique(note):                       # each note: sqrt of its bins' summed power
        chroma_f[:, m % 12] += np.sqrt(power[:, note == m].sum(axis=1))
    rows = chroma_f.sum(axis=1)
    keep = rows > np.percentile(rows, 15)          # drop near-silent frames
    if not keep.any():
        return None, 0.0
    chroma = (chroma_f[keep] / (rows[keep, None] + 1e-9)).mean(axis=0)
    tot = chroma.sum()
    return (chroma / tot if tot > 0 else None), offset


def _pearson(a, b):
    a = a - a.mean()
    b = b - b.mean()
    return float(np.dot(a, b) / (np.linalg.norm(a) * np.linalg.norm(b) + 1e-12))


def key_from_chroma(chroma):
    """Camelot code + confidence from a 12-bin chroma: every profile family
    scores all 24 keys by Pearson correlation (mean-removed — a plain dot
    product on positive vectors rewards the flattest profile whatever the
    music does, which is how one key came to own a catalog), the scores are
    averaged, and a near tie between a key and its relative is settled by
    which tonic the music actually leans on."""
    if chroma is None:
        return None, 0.0
    scores = np.zeros((2, 12))                      # [major, minor][tonic]
    for maj, mn in _KEY_PROFILES:
        for tonic in range(12):
            scores[0, tonic] += _pearson(chroma, np.roll(maj, tonic))
            scores[1, tonic] += _pearson(chroma, np.roll(mn, tonic))
    scores /= len(_KEY_PROFILES)
    flat = scores.ravel()
    order = np.argsort(flat)[::-1]
    mode, tonic = divmod(int(order[0]), 12)
    # the relative key shares every note; the tonic the bass keeps returning to
    # is the only thing that tells them apart
    rel_mode, rel_tonic = (1, (tonic + 9) % 12) if mode == 0 else (0, (tonic + 3) % 12)
    if scores[rel_mode, rel_tonic] > scores[mode, tonic] - 0.06:
        if chroma[rel_tonic] > chroma[tonic] * 1.08:
            mode, tonic = rel_mode, rel_tonic
    # …and a near tie with the parallel mode is settled by the third
    other = 1 - mode
    if scores[other, tonic] > scores[mode, tonic] - 0.04:
        maj3, min3 = chroma[(tonic + 4) % 12], chroma[(tonic + 3) % 12]
        mode = 0 if maj3 >= min3 else 1
    table = _CAMELOT_MAJOR if mode == 0 else _CAMELOT_MINOR
    conf = max(0.0, min(1.0, (flat[order[0]] - flat[order[1]]) * 4))
    return table[tonic], round(conf, 2)


def detect_key(mono, sr):
    """Camelot code + confidence for one decoded track."""
    chroma, _ = key_chroma(mono, sr)
    return key_from_chroma(chroma)


def beat_track(flux, sr, hop=HOP):
    """Ellis (2007) dynamic-programming beat tracker.
    Returns (beat_frame_indices, bpm) or (None, 0)."""
    if len(flux) < 32:
        return None, 0.0
    fps = sr / hop
    env = flux / (flux.std() + 1e-9)
    # global tempo estimate: autocorrelation of the envelope, 60–200 BPM
    ac = np.correlate(env - env.mean(), env - env.mean(), mode='full')[len(env) - 1:]
    lag_min, lag_max = int(fps * 60 / 200), int(fps * 60 / 60)
    if lag_max >= len(ac):
        return None, 0.0
    seg = ac[lag_min:lag_max + 1]
    # prefer the fundamental: weight against long lags' harmonics mildly
    lags = np.arange(lag_min, lag_max + 1)
    weight = np.exp(-0.5 * ((np.log2(lags / (fps * 60 / 120))) / 1.0) ** 2)
    period = lags[int(np.argmax(seg * weight))]
    alpha = 400.0                      # transition-cost weight (Ellis's tightness)
    window = np.arange(int(-2 * period), -int(period / 2))
    txcost = -alpha * (np.log(-window / period) ** 2)
    D = np.copy(env)
    P = np.zeros(len(env), dtype=int)
    for i in range(int(period / 2), len(env)):
        idx = i + window
        ok = idx >= 0
        if not ok.any():
            continue
        scores = txcost[ok] + D[idx[ok]]
        j = int(np.argmax(scores))
        D[i] = env[i] + scores[j]
        P[i] = idx[ok][j]
    # backtrack from the best late score
    tail = D[-int(period):]
    i = len(D) - int(period) + int(np.argmax(tail))
    beats = [i]
    while P[i] > 0:
        i = P[i]
        beats.append(i)
    beats = np.array(beats[::-1])
    if len(beats) < 8:
        return None, 0.0
    # snap each beat to its local onset peak — the DP prefers the climb, the
    # ear hears the hit
    snapped = np.array([max(0, b - 4) + int(np.argmax(flux[max(0, b - 4):b + 5]))
                        for b in beats])
    ibi = np.diff(snapped) / fps
    bpm = 60.0 / np.median(ibi)
    return snapped, round(float(bpm), 2)


# Constant analysis latency of the STFT/flux front end, measured against
# synthetic ground-truth grids (stable within ±0.3 ms across tempo, phase
# and offset). Beat times are frame indices / fps + this.
GRID_LATENCY = 0.0505


def fit_constant_grid(beat_times):
    """Count the grid from the beginning — the MixMeister move. Fit the
    tracked beat times to one constant lattice t = t0 + n*spb by iterated
    least squares (beat indices re-derived from cumulative rounded IBIs each
    pass, so a missed or doubled beat cannot shear the fit). Electronically
    produced music IS a constant grid; fitting the whole track at once
    averages the per-beat onset jitter away and yields a sub-millisecond
    anchor the per-beat tracker cannot reach.

    Returns (t0, spb, rms, drift):
      t0     lattice phase (time of beat index 0, may be < first tracked beat)
      spb    seconds per beat of the fitted lattice
      rms    RMS residual of tracked beats vs the lattice (seconds) — jitter
      drift  |mean residual, second half - first half| (seconds) — a tempo
             that is NOT constant shows here; the fit is then untrustworthy
    """
    t = np.asarray(beat_times, dtype=float)
    spb = float(np.median(np.diff(t)))
    for _ in range(3):
        n = np.concatenate([[0], np.cumsum(np.maximum(1, np.round(np.diff(t) / spb)))])
        A = np.vstack([n, np.ones_like(n)]).T
        (slope, intercept), *_ = np.linalg.lstsq(A, t, rcond=None)
        spb = float(slope)
        t0 = float(intercept)
    r = t - (t0 + n * spb)
    half = len(r) // 2
    drift = abs(float(r[half:].mean() - r[:half].mean())) if half >= 4 else 0.0
    return t0, spb, float(np.sqrt((r ** 2).mean())), drift


# ------------------------------------------------------- structure + texture
# No vocals in this catalog, so "verse/chorus" is the wrong vocabulary — the
# player already has a real one (intro/build/peak/drive/break/outro, in
# sectionLabel() in docs/index.html) derived purely from a loud/quiet energy
# shape. That function already exists and is already tested; what it lacks is
# a SERVER-SIDE map to read instead of decoding the track client-side. This
# is that map: the exact same hysteresis segmentation the browser's
# analyzeStructure() runs, over real per-frame spectral energy instead of a
# decoded amplitude envelope, computed once at publish time.

STRUCTURE_N = 300   # matches the player's own peak resolution


def extract_structure(spec, dur):
    """The catalog twin of analyzeStructure() in docs/index.html — same
    algorithm (two-threshold hysteresis, ~6%-of-track minimum run length,
    apex = middle of the loudest section, mixIn = first strong block, mixOut
    = end of the last loud block past the midpoint), so a section a listener
    sees in the booth is the same section the pipeline measured. Keep the
    two in sync by hand; there's no shared source between Python and JS."""
    energy = spec.sum(axis=1)
    n = len(energy)
    if n < 8:
        return {"ok": False, "sections": [], "apex": 0.6, "mixIn": 0.0, "mixOut": 0.9}
    idx = np.linspace(0, n - 1, STRUCTURE_N).astype(int)
    env = np.sqrt(np.maximum(energy[idx], 0.0))
    k = max(1, STRUCTURE_N // 24)
    if k > 1:
        pad = k // 2
        padded = np.pad(env, (pad, k - 1 - pad), mode="edge")
        env = np.convolve(padded, np.ones(k) / k, mode="valid")
    lo, hi = float(env.min()), float(env.max())
    span = max(1e-6, hi - lo)
    thr_hi, thr_lo = lo + span * 0.55, lo + span * 0.42
    loud_arr = np.zeros(STRUCTURE_N, dtype=bool)
    loud = env[0] > lo + span * 0.5
    for i in range(STRUCTURE_N):
        if loud and env[i] < thr_lo:
            loud = False
        elif not loud and env[i] > thr_hi:
            loud = True
        loud_arr[i] = loud
    min_len = max(4, round(STRUCTURE_N * 0.06))
    runs, start = [], 0
    for i in range(1, STRUCTURE_N + 1):
        if i == STRUCTURE_N or loud_arr[i] != loud_arr[start]:
            runs.append([start, i, bool(loud_arr[start])])
            start = i
    merged = []
    for r in runs:
        if merged and (r[1] - r[0]) < min_len:
            merged[-1][1] = r[1]
        else:
            merged.append(r)
    sections = []
    for s, e, ld in merged:
        seg = env[s:e]
        eavg = (float(seg.mean()) - lo) / span if len(seg) else 0.0
        sections.append({"s": round(s / STRUCTURE_N, 4), "e": round(e / STRUCTURE_N, 4),
                          "energy": round(eavg, 3), "loud": ld})
    apex, best = 0.6, -1e18
    for sec in sections:
        if sec["energy"] > best:
            best, apex = sec["energy"], (sec["s"] + sec["e"]) / 2
    mix_in = 0.0
    for sec in sections:
        if sec["loud"] and sec["s"] < 0.5:
            mix_in = sec["s"]
            break
    mix_out = 0.9
    for sec in sections:
        if sec["loud"] and sec["e"] > 0.45:
            mix_out = sec["e"] if sec["e"] < 0.97 else 0.97
    return {"ok": True, "sections": sections, "apex": round(apex, 4),
            "mixIn": round(mix_in, 4), "mixOut": round(mix_out, 4)}


def instrumentation(spec, freqs):
    """Coarse timbral-texture ratios, each a 0-1 fraction of the track's own
    total spectral energy (physically meaningful on its own — a bassRatio of
    0.4 means the same thing on any track, no catalog-wide normalization
    needed): how much sits below 150 Hz (bass), how much above 6 kHz (air),
    and a median-filtering harmonic/percussive split (Fitzgerald 2010):
    genuinely harmonic content is stable ACROSS TIME at a fixed frequency (a
    long median along the time axis estimates it), percussive/transient
    content is stable ACROSS FREQUENCY at a fixed instant (a short median
    along the frequency axis). Whichever estimate wins a bin claims its
    energy; no ML, no training data, just two median filters."""
    total = float(spec.sum()) + 1e-12
    bass = float(spec[:, freqs < 150].sum()) / total
    air = float(spec[:, freqs >= 6000].sum()) / total
    harm_est = median_filter(spec, size=(17, 1))
    perc_est = median_filter(spec, size=(1, 17))
    perc_mask = perc_est > harm_est
    perc = float(spec[perc_mask].sum()) / total
    tonal = max(0.0, 1.0 - perc)
    return {"bass": round(bass, 3), "perc": round(perc, 3),
            "tonal": round(tonal, 3), "air": round(air, 3)}


# Low frequencies dominate raw STFT power in nearly every mix (that's how
# spectra work, not a property of the track) — so absolute bass/tonal
# ratios can't be compared against each other directly, or "bass-driven"
# wins on every track, always. Texture is judged CATALOG-RELATIVE instead:
# each of the four ratios is percentile-scaled across the whole catalog
# (same trick as energy/brightness/onsets below), and a track earns a label
# only when one axis clears the runner-up by a real margin — otherwise it's
# the honest "full-spectrum".
TEXTURE_MARGIN = 0.15


def texture_label(scaled):
    """scaled: {'bass-driven':.., 'percussive':.., 'melodic':.., 'atmospheric':..}
    — each already 0-1 catalog-percentile-scaled for this track."""
    ranked = sorted(scaled.items(), key=lambda kv: -kv[1])
    if ranked[0][1] - ranked[1][1] > TEXTURE_MARGIN:
        return ranked[0][0]
    return "full-spectrum"


def extract_mix(mono, sr, spec=None, freqs=None, flux=None):
    """The catalog `mix` block for one decoded track (None = not mixable)."""
    if spec is None:
        spec, freqs = stft_power(mono, sr)
    if flux is None:
        flux, _ = onset_curve(spec, sr)
    dur = len(mono) / sr
    beats, bpm = beat_track(flux, sr)
    key, key_conf = detect_key(mono, sr)
    structure = extract_structure(spec, dur)   # an energy arc needs no beat grid — ambient tracks get one too
    if beats is None or bpm <= 0:
        return {"v": MIX_VERSION, "mixable": 0.0, "key": key, "keyConf": key_conf, "kv": KEY_VERSION,
                "structure": structure}
    fps = sr / HOP
    beat_times = beats / fps + GRID_LATENCY
    ibi = np.diff(beat_times)
    cv = float(np.std(ibi) / (np.mean(ibi) + 1e-9))       # grid stability
    # onset support: fraction of beats landing on a real onset peak
    support = float(np.mean(flux[np.clip(beats, 0, len(flux) - 1)]
                            > np.median(flux) * 1.1))
    # the constant-grid fit: one lattice for the whole track. The fitted
    # tempo/anchor replace the per-beat estimates — steadier by construction —
    # and the residuals tell the truth about whether a constant grid is even
    # the right model (live drummers drift; DAWs do not).
    t0, spb_fit, grid_rms, grid_drift = fit_constant_grid(beat_times)
    bpm = round(60.0 / spb_fit, 3)
    # downbeat = the beat phase (mod 4) carrying the most low-end energy.
    # The beat frame marks the onset RISE; the kick's low-frequency body
    # develops over the following frames, so score a short window after
    # each beat on LINEAR bass power (log-flux flattens accents).
    bass_bins = freqs < 150
    bass = spec[:, bass_bins].sum(axis=1)
    def beat_bass(b):
        return bass[b:b + 7].mean() if b + 7 <= len(bass) else bass[b:].mean()
    phase_score = np.zeros(4)
    for ph in range(4):
        sel = beats[ph::4]
        if len(sel):
            phase_score[ph] = float(np.mean([beat_bass(b) for b in sel]))
    down = int(np.argmax(phase_score))
    # downbeat confidence: how decisively the winning phase beats the runner-up
    ps = np.sort(phase_score)[::-1]
    down_conf = float(max(0.0, min(1.0, (ps[0] - ps[1]) / (ps[0] + 1e-9) * 3)))
    # the anchor snaps to the fitted lattice at the downbeat phase — the
    # first beat of the measure, counted from the beginning
    n_down = round((beat_times[down] - t0) / spb_fit)
    grid = float(t0 + n_down * spb_fit)
    # a drifting tempo makes the constant grid a lie: fold it into mixable,
    # alongside the per-beat jitter (cv) and onset support
    drift_pen = np.exp(-grid_drift / 0.03)
    mixable = max(0.0, min(1.0, np.exp(-8 * cv) * support * drift_pen))
    spb = spb_fit
    n_beats = int((dur - grid) / spb)
    region = min(64, max(8, (n_beats // 2) // 4 * 4))     # ≤16 bars, bar-aligned
    out_start = grid + max(0, ((n_beats - region) // 4) * 4) * spb
    return {
        "v": MIX_VERSION,
        "bpm": round(bpm, 3),
        "grid": round(grid, 4),
        "key": key, "keyConf": key_conf, "kv": KEY_VERSION,
        "phrases": 32,
        "in": {"start": round(grid, 3), "beats": int(region)},
        "out": {"start": round(out_start, 3), "beats": int(region)},
        "mixable": round(mixable, 2),
        "gridRms": round(grid_rms * 1000, 1),      # ms — per-beat jitter vs the lattice
        "gridDrift": round(grid_drift * 1000, 1),  # ms — constant-tempo honesty check
        "downConf": round(down_conf, 2),
        "structure": structure,
    }


# ------------------------------------------------------- top level

def band_env(spec, freqs, flux, sr, hz=12.0):
    """The SCORE — per-track band envelopes for platforms whose audio path
    cannot be analysed live (iOS routes the decks straight to the speaker;
    an AnalyserNode there hears nothing). Four voices at ~12 Hz, each
    normalized per track (95th percentile) and quantized to one digit —
    a 4-minute track is ~4 KB raw and gzips to a few hundred bytes:
      b  bass < 150 Hz   ·  m  mid 150–2000 Hz  ·  t  treble 2–8 kHz
      o  onset punch (SuperFlux — the hits themselves)
    The player samples these at currentTime and runs the SAME feature math
    it runs on a live spectrum — the eye gets the truth either way.

    `hz` is only the target: a step is a whole number of STFT frames, so at
    44.1 kHz it is 7 hops of 512 and the score really runs at fps/7 =
    12.3047 Hz. That real rate is what `hz` in the output says. It used to
    say the target, 12, and every reader (the web's t·hz, tvOS, the coarse
    waveform) placed step i at i/12 s — 2.5 % slow, so the visuals and the
    waveform ran 0.5 s late at 20 s and 3.4 s late at 140 s."""
    fps = sr / HOP
    step = max(1, int(round(fps / hz)))
    out = {}
    for key, mask in (("b", freqs < 150),
                      ("m", (freqs >= 150) & (freqs < 2000)),
                      ("t", (freqs >= 2000) & (freqs < 8000))):
        e = spec[:, mask].sum(axis=1)
        n = len(e) // step
        if n < 2:
            return None
        steps = np.sqrt(np.maximum(e[:n * step].reshape(n, step).mean(axis=1), 0))
        ref = np.percentile(steps, 95) + 1e-12
        out[key] = "".join(str(v) for v in
                           np.clip(steps / ref * 9.49, 0, 9).astype(int))
    fl = np.asarray(flux, dtype=float)
    n = len(fl) // step
    if n < 2:
        return None
    steps = fl[:n * step].reshape(n, step).max(axis=1)   # punch keeps the peak
    ref = np.percentile(steps, 95) + 1e-12
    out["o"] = "".join(str(v) for v in
                       np.clip(steps / ref * 9.49, 0, 9).astype(int))
    out["hz"] = round(fps / step, 4)    # the rate the steps really have (see above)
    return out


def extract(path):
    """Raw feature dict for one audio file (includes the mix block)."""
    mono, sr = decode_mono(path, sr=44100)
    dur = len(mono) / sr
    loud = loudness_stats(*decode_audio(path))   # the channels, for the meter: a downmix under-reads
    spec, freqs = stft_power(mono, sr)
    centroid, entropy = spectral_stats(spec, freqs)
    flux, onsets = onset_curve(spec, sr)
    onset_rate = float(onsets.sum() / dur) if dur > 0 else 0.0
    bpm = estimate_bpm(flux, onsets, sr)
    return {
        "v": FEATURES_VERSION,
        "duration": round(dur, 1),
        **loud,
        "centroid": round(centroid, 1),
        "entropy": round(entropy, 3),
        "onset_rate": round(onset_rate, 3),
        "bpm": bpm,
        "env": band_env(spec, freqs, flux, sr),
        "instr": instrumentation(spec, freqs),
        "mix": extract_mix(mono, sr, spec, freqs, flux),
    }


def refresh_key(path, mix):
    """The cache-upgrade path for a mix block whose grid, regions and structure
    are current but whose key was read by an older detector: one decode, the
    key fields alone rewritten, everything else kept byte for byte."""
    mono, sr = decode_mono(path, sr=44100)
    key, conf = detect_key(mono, sr)
    out = dict(mix)
    out["key"], out["keyConf"], out["kv"] = key, conf, KEY_VERSION
    return out


def refresh_v4(path, raw):
    """The cache-upgrade path for a FEATURES_VERSION 3 raw, which lacks only the
    instrumentation v4 added: instr from the same 44.1 kHz mono decode and STFT
    extract() reads (so it matches a fresh extract bit for bit), and the meter
    re-run only when the entry's lv is stale. No onsets, tempo, beat tracking,
    key or score: every other cached measure, the mix block included, is kept
    byte for byte (make_catalog brings the mix block up to date on its own).
    The HPSS median filters are most of an extract's cost, so this saves
    little time; what it buys is a resumable upgrade that recomputes nothing
    already cached."""
    mono, sr = decode_mono(path, sr=44100)
    spec, freqs = stft_power(mono, sr)
    out = dict(raw)
    out["instr"] = instrumentation(spec, freqs)
    if raw.get("lv") != LOUDNESS_VERSION:
        out.update(loudness_stats(*decode_audio(path)))
    out["v"] = FEATURES_VERSION
    return out


def extract_mix_file(path):
    """Mix block alone — the cache-upgrade path for tracks whose loudness
    features are already cached from before the mix engine existed."""
    mono, sr = decode_mono(path, sr=44100)
    return extract_mix(mono, sr)


def catalog_bpm(raw):
    """features.bpm — the tempo the journey solvers and tvOS plan by.

    The raw `bpm` is the autocorrelation guess; the mix block's is the tempo
    of the grid fitted to every beat of the record, which is what a mix
    actually locks to. They disagreed on 25 of 134 beat-stable records — by
    4:3 or 3:2 where the autocorrelation took a three-beat lag, or in the
    first decimal — so the solvers planned journeys by a tempo the record
    does not have. Rules:
      · a beat-stable grid (mixable >= 0.5) wins, folded into 70–180; when it
        sits an octave from the raw tempo it is moved into the raw tempo's
        octave instead (the fold alone would flip a 150 to 75 for the solvers,
        which is a choice of counting, not a disagreement);
      · an unstable record whose raw tempo is 4:3, 3:4, 3:2 or 2:3 of its grid
        (within 3 %) takes the folded grid — the same three-beat-lag fault;
      · otherwise the raw tempo stands (0 stays the solvers' wildcard)."""
    ac = float(raw.get("bpm") or 0.0)
    mix = raw.get("mix") if isinstance(raw.get("mix"), dict) else {}
    try:
        grid_bpm = float(mix.get("bpm") or 0.0)
    except (TypeError, ValueError):
        grid_bpm = 0.0
    if not (grid_bpm > 0) or "grid" not in mix:
        return ac
    g = grid_bpm
    while g < BPM_LO:
        g *= 2
    while g > BPM_HI:
        g /= 2

    def near(ratio, target):
        return abs(ratio / target - 1) <= 0.03

    if float(mix.get("mixable") or 0.0) >= 0.5:
        if ac > 0:
            for octave in (2.0, 0.5):
                if near(ac / g, octave):
                    return round(g * octave, 1)
        return round(g, 1)
    if ac > 0 and any(near(ac / g, r) for r in (4 / 3, 3 / 4, 3 / 2, 2 / 3)):
        return round(g, 1)
    return ac


def normalize_catalog(raw_list):
    """Catalog-wide 0–1 scaling, recomputed every build (robust 5–95 pct).
    Input: list of raw dicts. Output: list of catalog feature dicts
    {bpm, energy, brightness, entropy, onsets} in catalog order."""
    def scale(vals, lo_p=5, hi_p=95):
        v = np.asarray(vals, dtype=float)
        lo, hi = np.percentile(v, lo_p), np.percentile(v, hi_p)
        if hi - lo < 1e-9:
            return np.full(len(v), 0.5)
        return np.clip((v - lo) / (hi - lo), 0.0, 1.0)

    # energy: loud and compressed reads high; quiet and wide-open reads low
    energy_raw = [r["lufs"] - 0.35 * r["dynamics"] for r in raw_list]
    energy = scale(energy_raw)
    brightness = scale([np.log10(max(r["centroid"], 20.0)) for r in raw_list])
    onsets = scale([r["onset_rate"] for r in raw_list])

    # texture: each axis judged against the CATALOG's own spread, not an
    # absolute threshold — see texture_label()'s docstring for why
    def instr_of(r):
        return r.get("instr") or {"bass": 0.0, "perc": 0.0, "tonal": 0.0, "air": 0.0}
    bass_s = scale([instr_of(r)["bass"] for r in raw_list])
    perc_s = scale([instr_of(r)["perc"] for r in raw_list])
    tonal_s = scale([instr_of(r)["tonal"] for r in raw_list])
    air_s = scale([instr_of(r)["air"] for r in raw_list])

    out = []
    for i, r in enumerate(raw_list):
        texture = texture_label({
            "bass-driven": float(bass_s[i]),
            "percussive": float(perc_s[i]),
            "melodic": float(tonal_s[i]),
            "atmospheric": float(air_s[i]),
        })
        out.append({
            "bpm": catalog_bpm(r),                 # the grid's tempo where the grid is sound
            "energy": round(float(energy[i]), 3),
            "brightness": round(float(brightness[i]), 3),
            "entropy": round(float(min(max(r["entropy"], 0.0), 1.0)), 3),
            "onsets": round(float(onsets[i]), 3),
            "instr": r.get("instr"),
            "texture": texture,
        })
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description="extract raw Möbius⁸ features from audio files")
    ap.add_argument("files", nargs="+")
    ap.add_argument("--json", action="store_true", help="emit one JSON object keyed by filename")
    a = ap.parse_args(argv)
    out = {}
    for f in a.files:
        out[f] = extract(f)
        if not a.json:
            print(f"{f}: {out[f]}")
    if a.json:
        json.dump(out, sys.stdout, indent=2)
        print()
    return 0


if __name__ == "__main__":
    sys.exit(main())
