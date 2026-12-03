#!/usr/bin/env python3
"""migrate_env_bpm.py — one-off: correct the score's rate label and the
catalog tempo in place, with no decode.

1. The score (`env`) was labelled 12 Hz but its steps are 7 STFT hops at
   44.1 kHz: 12.3047 Hz (features.band_env). Every reader places step i at
   i/hz, so the label alone made the visuals and the coarse waveform run up
   to 3.4 s late by the end of a record. decode_mono always resamples to
   44.1 kHz, so every shipped score has that one rate: this sets env.hz on
   every docs/catalog.json record AND every cached env block in
   features-cache.json (make_catalog.py copies the cached env into the
   catalog on each build, so a cache left at 12 would write 12 back). Each
   voice's length is checked against the record's duration first; a record
   whose length does not fit 12.3047 Hz is skipped and reported, not guessed.

2. features.bpm becomes features.catalog_bpm() of the record — the grid's
   tempo where the grid is sound — from the cached raw tempo and the
   record's mix block, so the catalog says what the next build will.

Nothing else is touched; a second run changes nothing.

    python3 tools/migrate_env_bpm.py            # write
    python3 tools/migrate_env_bpm.py --dry-run  # report only
"""
import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
import features as ft  # noqa: E402

CATALOG = ROOT / "docs" / "catalog.json"
CACHE = ROOT / "features-cache.json"
SR = 44100                                       # decode_mono's one rate
_STEP = max(1, int(round(SR / ft.HOP / 12.0)))   # band_env's step, in STFT frames
RATE = round(SR / ft.HOP / _STEP, 4)             # 12.3047
SLACK = 3                                        # steps: edge frames, a one-decimal duration


def fits(env, duration):
    """The score's voices are as long as the record at RATE (within SLACK)."""
    if not isinstance(env, dict) or not duration:
        return False
    want = float(duration) * RATE
    voices = [env[k] for k in ("b", "m", "t", "o") if k in env]
    return "b" in env and all(isinstance(v, str) and abs(len(v) - want) <= SLACK for v in voices)


def migrate(cat, cache):
    """Edit both dicts in place; return a report dict."""
    rep = {"env": 0, "env_cache": 0, "skipped": [], "bpm": 0, "bpm_moves": []}
    by_sha = cache.get("by_sha", {}) if isinstance(cache, dict) else {}
    for sha, raw in by_sha.items():
        env = raw.get("env") if isinstance(raw, dict) else None
        if not isinstance(env, dict) or env.get("hz") == RATE:
            continue
        if fits(env, raw.get("duration")):
            env["hz"] = RATE
            rep["env_cache"] += 1
        else:
            rep["skipped"].append(f"cache {sha[:12]}")
    for al in cat.get("albums", []):
        for t in al.get("tracks", []):
            name = f"{al.get('tag')}/{t.get('file')}"
            env = t.get("env")
            if isinstance(env, dict) and env.get("hz") != RATE:
                if fits(env, t.get("duration")):
                    env["hz"] = RATE
                    rep["env"] += 1
                else:
                    rep["skipped"].append(name)
            feats = t.get("features")
            if not isinstance(feats, dict):
                continue
            raw = by_sha.get(t.get("sha256")) or {}
            ac = raw.get("bpm", feats.get("bpm"))   # the autocorrelation tempo, as cached
            bpm = ft.catalog_bpm({"bpm": ac, "mix": t.get("mix")})
            if bpm != feats.get("bpm"):
                rep["bpm_moves"].append((name, feats.get("bpm"), bpm))
                feats["bpm"] = bpm
                rep["bpm"] += 1
    return rep


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args(argv)
    assert RATE == 12.3047, RATE
    cat = json.loads(CATALOG.read_text(encoding="utf-8"))
    cache = json.loads(CACHE.read_text()) if CACHE.exists() else {"by_sha": {}}
    rep = migrate(cat, cache)
    for name, old, new in rep["bpm_moves"]:
        print(f"  bpm {name}: {old} -> {new}")
    for name in rep["skipped"]:
        print(f"  ! score length does not fit {RATE} Hz, left alone: {name}")
    print(f"\nenv.hz -> {RATE}: {rep['env']} catalog record(s), {rep['env_cache']} cached; "
          f"{len(rep['skipped'])} skipped. features.bpm: {rep['bpm']} changed")
    if args.dry_run:
        print("dry run — nothing written")
        return 0
    if rep["env"] or rep["bpm"]:
        CATALOG.write_text(json.dumps(cat, indent=1, ensure_ascii=False) + "\n")
    if rep["env_cache"]:
        CACHE.write_text(json.dumps(cache, indent=0) + "\n")   # make_catalog.py's own formats
    return 0


if __name__ == "__main__":
    sys.exit(main())
