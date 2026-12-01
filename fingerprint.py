#!/usr/bin/env python3
"""fingerprint.py — the heredity check: a Philips Haitsma–Kalker audio
fingerprint that yields a similarity CONTINUUM, not just a match.

Method (the README's spec, kept exactly):
  - decode to 11.025 kHz mono
  - 0.37 s frames every 23 ms, Hann-windowed
  - 33 logarithmically spaced bands from 300–2000 Hz
  - one bit per band-pair from the sign of the time–frequency energy
    difference:  bit = (E[n,m] - E[n,m+1]) - (E[n-1,m] - E[n-1,m+1]) > 0
  - each track becomes an N-frame × 32-bit hash identity matrix,
    stored as binary .fp files under dna/ (never fetched by the player)

Similarity = minimum bit-error rate over all time alignments, plus a
best-10-second-window BER that catches derivatives sharing only a stretch.
Verdicts: window BER < 0.14 = CLONE, < 0.30 = RELATED, else UNRELATED.

Honest limitation: time-stretched or pitch-shifted derivatives break frame
alignment and read as unrelated — this proves clones and shared material;
it cannot prove absence of influence.

CLI:
  fingerprint.py index [--audio DIR] [--dna DIR]     build/refresh dna/*.fp + dna/index.json
  fingerprint.py check FILE --against DIR|--parent REF [--audio DIR] [--dna DIR]
  fingerprint.py verify --flavors docs/flavors.json  audit flavor lineage

Requires numpy. WAV decodes natively; anything else goes through ffmpeg.
"""

import argparse
import hashlib
import json
import os
import struct
import subprocess
import sys
import time
import wave
from pathlib import Path

try:
    import numpy as np
except ImportError:  # pragma: no cover
    sys.exit("fingerprint.py needs numpy:  pip install numpy")

FP_SR = 11025            # Hz, mono
FRAME_S = 0.37           # seconds per frame
HOP_S = 0.023            # seconds per hop
BANDS = 33               # log bands 300–2000 Hz -> 32 bits/frame
F_LO, F_HI = 300.0, 2000.0
WINDOW_S = 10.0          # best-window length for the window BER
CLONE_BER = 0.14
RELATED_BER = 0.30
FP_MAGIC = b"MB8FP\x01"
FP_ALGO = 1              # bump by hand when fingerprint() changes in a way its parameters don't show
# The index's fp_version: the magic, every parameter fingerprint() reads, and
# FP_ALGO. An index written under another version describes other
# fingerprints, so every entry is void and every .fp is made again.
FP_VERSION = (f"{FP_MAGIC[:-1].decode()}{FP_MAGIC[-1]}/{FP_SR}/{FRAME_S}/{HOP_S}/"
              f"{BANDS}/{F_LO:g}-{F_HI:g}/{FP_ALGO}")
INDEX_NAME = "index.json"  # dna/index.json: {fp_version, files: {rel: {sha, size, mtime_ns}}}

AUDIO_EXTS = {".mp3", ".wav", ".flac", ".m4a", ".aac", ".ogg", ".opus"}


# ---------------------------------------------------------------- decode

def _decode_wav(path, mono=True):
    """(samples float64, sr) — a mono mean by default; mono=False keeps the
    channels, two at most, as (n, ch)."""
    with wave.open(str(path), "rb") as w:
        sr = w.getframerate()
        n = w.getnframes()
        ch = w.getnchannels()
        sw = w.getsampwidth()
        raw = w.readframes(n)
    # trailing padding/metadata bytes must not break frombuffer/reshape
    frame_bytes = max(1, sw * ch)
    raw = raw[:(len(raw) // frame_bytes) * frame_bytes]
    if sw == 2:
        x = np.frombuffer(raw, dtype="<i2").astype(np.float64) / 32768.0
    elif sw == 4:
        x = np.frombuffer(raw, dtype="<i4").astype(np.float64) / 2147483648.0
    elif sw == 1:
        x = (np.frombuffer(raw, dtype=np.uint8).astype(np.float64) - 128.0) / 128.0
    elif sw == 3:
        b = np.frombuffer(raw, dtype=np.uint8).reshape(-1, 3)
        x = ((b[:, 0].astype(np.int32)) | (b[:, 1].astype(np.int32) << 8)
             | (b[:, 2].astype(np.int32) << 16))
        x = np.where(x >= 1 << 23, x - (1 << 24), x).astype(np.float64) / float(1 << 23)
    else:
        raise ValueError(f"unsupported WAV sample width {sw}")
    if ch > 1:
        x = x.reshape(-1, ch)
        x = x.mean(axis=1) if mono else np.ascontiguousarray(x[:, :2])
    return x, sr


def _ffmpeg_pcm(path, sr, channels):
    cmd = ["ffmpeg", "-v", "error", "-i", str(path),
           "-ac", str(channels), "-ar", str(sr), "-f", "f32le", "-"]
    try:
        out = subprocess.run(cmd, capture_output=True, check=True).stdout
    except FileNotFoundError:
        raise RuntimeError(
            f"cannot decode {path.name}: ffmpeg not found (WAV decodes natively; "
            "MP3/FLAC/AAC need ffmpeg on PATH)")
    except subprocess.CalledProcessError as e:
        raise RuntimeError(f"ffmpeg failed on {path.name}: {e.stderr.decode(errors='replace').strip()}")
    return np.frombuffer(out, dtype="<f4").astype(np.float64)


def _decode_ffmpeg(path, sr):
    return _ffmpeg_pcm(path, sr, 1), sr


def _channels(path):
    """The stream's channel count by ffprobe, or None when it cannot say."""
    try:
        out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a:0",
                              "-show_entries", "stream=channels", "-of", "csv=p=0", str(path)],
                             capture_output=True, check=True).stdout
        n = int(out.decode().strip().splitlines()[0])
        return n if n > 0 else None
    except (OSError, subprocess.CalledProcessError, ValueError, IndexError):
        return None


def decode_audio(path, sr=48000):
    """(samples float64 (n, 2) at sr, sr): THE TWO CHANNELS THE PLAYER PLAYS,
    for the loudness meter, which sums channels rather than hearing a downmix.
    A stereo source keeps its channels (two at most). A mono source is heard on
    both speakers at unity (Web Audio's up-mix), so it is metered as two
    identical channels — decoded as ONE first: asking ffmpeg for two pans a
    mono stream down to 0.707 on each (swresample's centre mix), which read
    3 dB under and boosted the record past everything else. A genuine two-
    channel file whose channels coincide is still two channels, as BS.1770
    and the player both have it."""
    path = Path(path)
    with open(path, "rb") as f:
        magic = f.read(4)
    if magic == b"RIFF":
        x, native_sr = _decode_wav(path, mono=False)
        if x.ndim == 1:
            x = x[:, None]
        if native_sr != sr:
            x = np.stack([resample_poly(x[:, c], native_sr, sr) for c in range(x.shape[1])], axis=1)
    else:
        ch = _channels(path)
        if ch == 1:
            x = _ffmpeg_pcm(path, sr, 1)[:, None]
        else:
            x = _ffmpeg_pcm(path, sr, 2).reshape(-1, 2)
            # ffprobe could not say and the two channels coincide: a mono stream panned down — decoded as one
            if ch is None and np.array_equal(x[:, 0], x[:, 1]):
                x = _ffmpeg_pcm(path, sr, 1)[:, None]
    if x.shape[1] == 1:
        x = np.repeat(x, 2, axis=1)
    return np.ascontiguousarray(x), sr


def decode_mono(path, sr=FP_SR):
    """Return (samples float64 mono at sr, sr). Dispatch is by content magic,
    not extension — a RIFF/WAVE payload decodes natively whatever it is named;
    everything else goes through ffmpeg."""
    path = Path(path)
    with open(path, "rb") as f:
        magic = f.read(4)
    if magic == b"RIFF":
        x, native_sr = _decode_wav(path)
        if native_sr != sr:
            x = resample_poly(x, native_sr, sr)
        return x, sr
    return _decode_ffmpeg(path, sr)


def resample_poly(x, sr_in, sr_out):
    """FFT-domain resampler — no scipy dependency. Exactly band-limited
    (downsampling truncates the spectrum, upsampling zero-pads it), which is
    more than a 33-band 300–2000 Hz fingerprint or a loudness meter needs."""
    if sr_in == sr_out or len(x) == 0:
        return x
    n_out = max(1, int(round(len(x) * sr_out / sr_in)))
    spec = np.fft.rfft(x)
    n_bins = n_out // 2 + 1
    if n_bins <= len(spec):
        spec = spec[:n_bins].copy()
        spec[-1] = spec[-1].real  # keep the output strictly real-spectrum-valid
    else:
        spec = np.concatenate([spec, np.zeros(n_bins - len(spec), dtype=spec.dtype)])
    return np.fft.irfft(spec, n=n_out) * (n_out / len(x))


# ---------------------------------------------------------------- fingerprint

def band_edges(sr=FP_SR, n_fft=None):
    n_fft = n_fft or int(round(FRAME_S * sr))
    freqs = np.logspace(np.log10(F_LO), np.log10(F_HI), BANDS + 1)
    bins = np.clip((freqs / (sr / 2) * (n_fft // 2)).astype(int), 1, n_fft // 2 - 1)
    # ensure strictly increasing so every band has at least one bin
    for i in range(1, len(bins)):
        if bins[i] <= bins[i - 1]:
            bins[i] = bins[i - 1] + 1
    return bins


def fingerprint(samples, sr=FP_SR):
    """Return uint32 array: one 32-bit sub-fingerprint per frame."""
    frame = int(round(FRAME_S * sr))
    hop = int(round(HOP_S * sr))
    if len(samples) < frame + hop:
        return np.zeros(0, dtype=np.uint32)
    n_frames = 1 + (len(samples) - frame) // hop
    win = np.hanning(frame)
    edges = band_edges(sr, frame)
    E = np.empty((n_frames, BANDS))
    for i in range(n_frames):
        seg = samples[i * hop:i * hop + frame] * win
        spec = np.abs(np.fft.rfft(seg)) ** 2
        for b in range(BANDS):
            E[i, b] = spec[edges[b]:edges[b + 1]].sum()
    # bit[n, m] = (E[n,m]-E[n,m+1]) - (E[n-1,m]-E[n-1,m+1]) > 0
    d = E[:, :-1] - E[:, 1:]                    # (n_frames, 32)
    dd = d[1:] - d[:-1]                         # (n_frames-1, 32)
    bits = (dd > 0).astype(np.uint32)
    weights = (1 << np.arange(31, -1, -1)).astype(np.uint32)
    return (bits * weights).sum(axis=1).astype(np.uint32)


def fingerprint_multi(samples, sr=FP_SR, n_offsets=4):
    """Fingerprints at n_offsets sub-hop sample offsets. The whole-hop shift
    search in compare() can only align to the 23 ms grid; a clone whose lead-in
    is a fractional number of hops lands between grid points and reads worse
    than it is. Comparing all sub-hop variants and keeping the best bounds the
    residual misalignment to hop/(2·n_offsets) ≈ 3 ms."""
    hop = int(round(HOP_S * sr))
    return [fingerprint(samples[(k * hop) // n_offsets:], sr)
            for k in range(n_offsets)]


def compare_best(fps_a, fp_b, **kw):
    """compare() over a list of candidate sub-hop fingerprints; keeps the
    result with the lowest window BER."""
    best = None
    for fa in fps_a:
        r = compare(fa, fp_b, **kw)
        if best is None or r["window_ber"] < best["window_ber"]:
            best = r
    return best or {"ber": 1.0, "window_ber": 1.0, "shift": 0, "verdict": "UNRELATED"}


def fingerprint_file(path):
    x, sr = decode_mono(path)
    return fingerprint(x, sr)


def fingerprint_file_multi(path, n_offsets=4):
    x, sr = decode_mono(path)
    return fingerprint_multi(x, sr, n_offsets)


# ---------------------------------------------------------------- .fp io

def save_fp(fp, path):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "wb") as f:
        f.write(FP_MAGIC)
        f.write(struct.pack("<I", len(fp)))
        f.write(fp.astype("<u4").tobytes())


def load_fp(path):
    with open(path, "rb") as f:
        magic = f.read(len(FP_MAGIC))
        if magic != FP_MAGIC:
            raise ValueError(f"{path}: not a Möbius⁸ fingerprint file")
        (n,) = struct.unpack("<I", f.read(4))
        return np.frombuffer(f.read(4 * n), dtype="<u4").astype(np.uint32)


# ---------------------------------------------------------------- similarity

_POPCOUNT = np.array([bin(i).count("1") for i in range(65536)], dtype=np.uint32)


def _popcount32(x):
    return _POPCOUNT[x & 0xFFFF] + _POPCOUNT[(x >> 16) & 0xFFFF]


def compare(fp_a, fp_b, max_shift_s=6.0):
    """Return dict(ber, window_ber, shift, verdict).

    ber        — minimum whole-overlap bit-error rate over all alignments
    window_ber — best (lowest) BER of any WINDOW_S-long stretch at the best
                 alignment scan, catching flavors that share only a section
    """
    if len(fp_a) == 0 or len(fp_b) == 0:
        return {"ber": 1.0, "window_ber": 1.0, "shift": 0, "verdict": "UNRELATED"}
    if len(fp_a) < len(fp_b):
        fp_a, fp_b = fp_b, fp_a
    max_shift = int(max_shift_s / HOP_S)
    win_frames = max(1, int(WINDOW_S / HOP_S))
    best_ber, best_win, best_shift = 1.0, 1.0, 0
    for shift in range(-max_shift, max_shift + 1):
        a0, b0 = (shift, 0) if shift >= 0 else (0, -shift)
        n = min(len(fp_a) - a0, len(fp_b) - b0)
        if n < win_frames // 2:
            continue
        errs = _popcount32(fp_a[a0:a0 + n] ^ fp_b[b0:b0 + n])
        ber = errs.sum() / (32.0 * n)
        if ber < best_ber:
            best_ber, best_shift = ber, shift
        if n >= win_frames:
            c = np.concatenate(([0], np.cumsum(errs)))
            wsum = c[win_frames:] - c[:-win_frames]
            wber = wsum.min() / (32.0 * win_frames)
        else:
            wber = ber
        if wber < best_win:
            best_win = wber
    verdict = ("CLONE" if best_win < CLONE_BER
               else "RELATED" if best_win < RELATED_BER
               else "UNRELATED")
    return {"ber": round(float(best_ber), 4), "window_ber": round(float(best_win), 4),
            "shift": best_shift, "verdict": verdict}


# ---------------------------------------------------------------- index

def fp_path_for(audio_path, audio_root, dna_root):
    rel = Path(audio_path).relative_to(audio_root)
    return Path(dna_root) / rel.with_suffix(rel.suffix + ".fp")


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def load_index(dna_root):
    """dna/index.json's files map. None when there is no usable index (absent
    or unreadable): the next build_index seeds one by hashing, in seconds. {}
    when it was written under another fp_version: every entry is void."""
    try:
        idx = json.loads((Path(dna_root) / INDEX_NAME).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(idx, dict) or not isinstance(idx.get("files"), dict):
        return None
    return idx["files"] if idx.get("fp_version") == FP_VERSION else {}


def _fp_readable(fp):
    try:
        with open(fp, "rb") as f:
            return f.read(len(FP_MAGIC)) == FP_MAGIC
    except OSError:
        return False


def fp_currency(audio, fp, files, rel, known_sha=None):
    """THE ONE RULE for whether a .fp still fingerprints its audio, shared by
    build_index and the doctor. Returns (verdict, sha256 of the audio or None
    when it was not read):
      current  the fast path: the .fp is no older than its audio and the size
               is the indexed one. Nothing is read.
      kept     the dates say stale, the bytes say otherwise: the audio hashes
               to the indexed sha. A fresh clone's checkout dates every file
               by checkout order, which read 267 tracks stale and cost 12.5
               min of re-fingerprinting; the .fp only needs re-dating.
      stale    fingerprint it again (also: an MP3 replaced on disk).
    files is load_index()'s map, or None while seeding: with no index yet, a
    .fp is kept when the catalog's sha (known_sha) names these bytes or when
    it is no older than its audio — the rule the index replaces. The
    recorded mtime_ns is never trusted: a checkout or a time-preserving copy
    says nothing about the bytes."""
    audio, fp = Path(audio), Path(fp)
    if not fp.exists():
        return "stale", None
    st = audio.stat()
    rec = files.get(rel) if files else None
    newer = fp.stat().st_mtime >= st.st_mtime
    if isinstance(rec, dict) and rec.get("size") == st.st_size and newer:
        return "current", None
    sha = sha256_file(audio)
    if not _fp_readable(fp):
        return "stale", sha
    if isinstance(rec, dict):
        return ("kept" if rec.get("sha") == sha else "stale"), sha
    if files is None and (sha == known_sha or newer):
        return "kept", sha
    return "stale", sha


def _write_if_changed(path, text):
    """Atomically (temp file, then rename), and only when the text differs,
    so a build that changed nothing leaves `git add dna` a no-op."""
    path = Path(path)
    try:
        if path.read_text(encoding="utf-8") == text:
            return False
    except OSError:
        pass
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)
    return True


def build_index(audio_root, dna_root, verbose=True, known=None):
    """Fingerprint every audio file under audio_root into dna_root and record
    each in dna/index.json. Skips current .fp files (fp_currency), re-dates
    the ones whose bytes are unchanged, prunes .fp files and index entries
    whose audio vanished. known: {rel: catalog sha256}, consulted only to
    seed a missing index."""
    audio_root, dna_root = Path(audio_root), Path(dna_root)
    known = known or {}
    files = load_index(dna_root)
    out_files = {}
    made = skipped = redated = 0
    seen = set()
    for p in sorted(audio_root.rglob("*")):
        if p.suffix.lower() not in AUDIO_EXTS or not p.is_file():
            continue
        out = fp_path_for(p, audio_root, dna_root)
        rel = p.relative_to(audio_root).as_posix()
        seen.add(out)
        verdict, sha = fp_currency(p, out, files, rel, known.get(rel))
        st = p.stat()
        rec = files.get(rel) if files else None
        if verdict == "current":
            out_files[rel] = rec
            skipped += 1
            continue
        if verdict == "kept":
            if out.stat().st_mtime < st.st_mtime:
                # to now, or the audio's own date if that is later: clock
                # skew must not defeat the fast path next time
                t = max(time.time(), st.st_mtime)
                os.utime(out, (t, t))
                redated += 1
            # the record stands as written, so the committed index does not churn
            out_files[rel] = (rec if isinstance(rec, dict) and rec.get("size") == st.st_size
                              else {"sha": sha, "size": st.st_size, "mtime_ns": st.st_mtime_ns})
            skipped += 1
            continue
        save_fp(fingerprint_file(p), out)
        out_files[rel] = {"sha": sha or sha256_file(p), "size": st.st_size,
                          "mtime_ns": st.st_mtime_ns}
        made += 1
        if verbose:
            print(f"  fp  {p.relative_to(audio_root)}")
    pruned = 0
    if dna_root.exists():
        for fp in dna_root.rglob("*.fp"):
            if fp not in seen:
                fp.unlink()
                pruned += 1
    _write_if_changed(dna_root / INDEX_NAME,
                      json.dumps({"fp_version": FP_VERSION, "files": out_files},
                                 indent=1, sort_keys=True) + "\n")
    if verbose:
        print(f"index: {made} fingerprinted, {skipped} current ({redated} re-dated), "
              f"{pruned} pruned")
    return made, skipped, pruned


def scan_library(candidate_fps, audio_root, dna_root, skip=None):
    """Compare a candidate (list of sub-hop fingerprints, or one fingerprint)
    against every indexed track. Returns (best_match_relpath, result) for the
    lowest window BER."""
    if not isinstance(candidate_fps, (list, tuple)):
        candidate_fps = [candidate_fps]
    audio_root, dna_root = Path(audio_root), Path(dna_root)
    best = (None, {"ber": 1.0, "window_ber": 1.0, "shift": 0, "verdict": "UNRELATED"})
    for fpfile in sorted(dna_root.rglob("*.fp")):
        rel = fpfile.relative_to(dna_root)
        rel_audio = str(rel)[:-3]  # strip ".fp"
        if skip and rel_audio == skip:
            continue
        r = compare_best(candidate_fps, load_fp(fpfile))
        if r["window_ber"] < best[1]["window_ber"]:
            best = (rel_audio, r)
    return best


# ---------------------------------------------------------------- CLI

def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_index = sub.add_parser("index", help="fingerprint the audio library into dna/")
    p_index.add_argument("--audio", default="audio")
    p_index.add_argument("--dna", default="dna")

    p_check = sub.add_parser("check", help="compare a file against the library or one parent")
    p_check.add_argument("file")
    p_check.add_argument("--parent", help="album-tag/file ref to compare against")
    p_check.add_argument("--audio", default="audio")
    p_check.add_argument("--dna", default="dna")

    p_verify = sub.add_parser("verify", help="audit every flavor against its claimed parent")
    p_verify.add_argument("--flavors", default="docs/flavors.json")
    p_verify.add_argument("--audio", default="audio")
    p_verify.add_argument("--dna", default="dna")

    a = ap.parse_args(argv)

    if a.cmd == "index":
        if not Path(a.audio).is_dir():
            # indexing a tree that is not there would prune every .fp and entry
            print(f"no audio tree at {a.audio} — pass --audio (the catalog's is docs/audio)")
            return 2
        build_index(a.audio, a.dna)
        return 0

    if a.cmd == "check":
        cand = fingerprint_file_multi(a.file)
        if a.parent:
            pfp = Path(a.dna) / (a.parent + ".fp")
            if not pfp.exists():
                print(f"no fingerprint for parent {a.parent} — run `fingerprint.py index` first")
                return 2
            r = compare_best(cand, load_fp(pfp))
            print(f"{a.file} vs {a.parent}: {r['verdict']}  "
                  f"(BER {r['ber']}, window {r['window_ber']}, shift {r['shift']})")
            return 0
        rel, r = scan_library(cand, a.audio, a.dna)
        if rel is None:
            print("library index is empty — run `fingerprint.py index` first")
            return 2
        print(f"{a.file}: closest is {rel} — {r['verdict']}  "
              f"(BER {r['ber']}, window {r['window_ber']})")
        return 0

    if a.cmd == "verify":
        fl = Path(a.flavors)
        if not fl.exists():
            print(f"{fl} not found — nothing to verify")
            return 0
        genome = json.loads(fl.read_text())
        flavors = genome.get("flavors", [])
        bad = 0
        for f in flavors:
            parent, src = f.get("parent"), f.get("file")
            if not parent or not src:
                continue
            pfp = Path(a.dna) / (parent + ".fp")
            if not pfp.exists():
                print(f"  ? {f.get('id')}: parent {parent} has no fingerprint")
                bad += 1
                continue
            r = compare_best(fingerprint_file_multi(src), load_fp(pfp))
            ok = r["verdict"] in ("CLONE", "RELATED")
            print(f"  {'✓' if ok else '✗'} {f.get('id')}: {r['verdict']} vs {parent} "
                  f"(window BER {r['window_ber']})")
            if not ok:
                bad += 1
        print(f"verify: {len(flavors)} flavors, {bad} failing")
        return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
