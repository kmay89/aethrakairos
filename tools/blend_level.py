#!/usr/bin/env python3
"""BLEND LEVEL — what a beatmix does to the low end, measured offline on real
catalog seams.

The one-bass swap was heard as a hole in the floor at the middle of every
blend. This renders real seams the way the player plays them — A at its own
tempo, B resampled onto it (the blend rides vinyl), the equal-power fader law,
each deck's 200 Hz lowshelf (the Web Audio lowshelf, coefficients per render
quantum) driven by the bass law — once with the OLD two-beat swap at the
midpoint and once with the law that ships in docs/index.html (seamBassHand and
seamBassPlan, evaluated from the page itself by node, so what is measured IS
what ships), and reports:

  band   the 40-150 Hz level of the blend against the deck that OWNS the low
         end, alone at its solo level: over the beat before the hand-over
         window (vs A) and the beat after A's bar line (vs B). Windows avoid
         the hand-over itself. Not against 'the louder record': real B intros
         often carry 10-30 dB less bass than A's outro (and an outro can break
         down under the incoming's intro), so a window where the owner alone
         is more than LIGHT_DB under the other deck alone is flagged ('light')
         and reported apart — there the ducked deck is what is heard.
  peak   the blend's sample peak over the seam, dBFS (and the records' own)
  M      momentary loudness (EBU R128, 400 ms, K-weighted): the most the blend
         rises over the louder of the two records alone at the same moment, LU

Seams: the first N pairs, in catalog order, of beat-stable tracks with local
audio that the page's own planner (planTransition) beatmixes at every asked
beat count; each track is used once. Offline, so machine load does not matter.

  python3 tools/blend_level.py --audio /path/to/docs/audio [--seams 10]
          [--beats 8,16] [--json out.json]

Needs ffmpeg, node and numpy.
"""
import argparse
import json
import math
import subprocess
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
FS = 44100
QUANTUM = 128
SHELF_HZ = 200.0
OLD_DUCK = -14.0
PRE, POST = 0.6, 0.6           # seconds rendered either side of the blend
LIGHT_DB = 6.0                 # an owner this far under the other deck's lows (alone, same window) is 'light'

NODE = r"""
const fs = require('fs');
const html = fs.readFileSync(process.argv[1], 'utf8');
const block = n => { const m = html.match(new RegExp('// @' + n + '-start\\n([\\s\\S]*?)// @' + n + '-end')); if (!m) throw new Error('block ' + n); return m[1]; };
const names = ['pure','dmx','solver','syn','color','safe','ux','clock','dance','stem','echo','mix','xfader','style','mixset','fx','lava','media','master','vinyl','wave'];
const S = new Function(names.map(block).join('\n') + '\nreturn { planTransition, seamBassHand, seamBassPlan, BEATMIX_BASS_DUCK };')();
const jobs = JSON.parse(fs.readFileSync(0, 'utf8'));
const out = jobs.map(j => {
  const p = S.planTransition({ mix: j.a.mix, duration: j.a.duration }, { mix: j.b.mix, duration: j.b.duration }, { forceBeats: j.beats });
  if (p.type !== 'beatmix' || p.beats !== j.beats) return { ok: false, why: p.why || ('beats ' + p.beats) };
  const dur = p.seconds, hand = S.seamBassHand(p, { tA: p.startA, rA: 1, dur });
  return { ok: true, plan: p, hand, pts: S.seamBassPlan(hand), duck: S.BEATMIX_BASS_DUCK };
});
process.stdout.write(JSON.stringify(out));
"""


def shipped(jobs):
    r = subprocess.run(['node', '-e', NODE, str(ROOT / 'docs' / 'index.html')],
                       input=json.dumps(jobs), capture_output=True, text=True, check=True)
    return json.loads(r.stdout)


def decode(path, start, secs):
    """stereo float32 at FS from `start` for `secs` (zero-padded before 0 and past the end)"""
    pad = max(0.0, -start)
    cmd = ['ffmpeg', '-v', 'error', '-ss', f'{max(0.0, start):.6f}', '-i', str(path), '-t', f'{secs - pad:.6f}',
           '-f', 'f32le', '-acodec', 'pcm_f32le', '-ac', '2', '-ar', str(FS), '-']
    raw = subprocess.run(cmd, capture_output=True, check=True).stdout
    x = np.frombuffer(raw, dtype=np.float32).reshape(-1, 2).astype(np.float64)
    n = int(round(secs * FS))
    out = np.zeros((n, 2))
    k0 = int(round(pad * FS))
    m = min(len(x), n - k0)
    out[k0:k0 + m] = x[:m]
    return out


def shelf_coeffs(db):
    """the Web Audio lowshelf (S = 1) at SHELF_HZ for an array of gains in dB, normalised by a0"""
    A = 10.0 ** (np.asarray(db) / 40.0)
    w0 = 2 * math.pi * SHELF_HZ / FS
    c, alpha = math.cos(w0), math.sin(w0) / 2 * math.sqrt(2.0)
    sa = 2 * np.sqrt(A) * alpha
    b0 = A * ((A + 1) - (A - 1) * c + sa)
    b1 = 2 * A * ((A - 1) - (A + 1) * c)
    b2 = A * ((A + 1) - (A - 1) * c - sa)
    a0 = (A + 1) + (A - 1) * c + sa
    a1 = -2 * ((A - 1) + (A + 1) * c)
    a2 = (A + 1) + (A - 1) * c - sa
    return b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0


def shelve(X, G):
    """X (N, S) streams through lowshelves whose gain (dB) is G (N, S), held per render quantum"""
    N, S = X.shape
    Y = np.empty_like(X)
    z1 = np.zeros(S)
    z2 = np.zeros(S)
    for q in range(0, N, QUANTUM):
        b0, b1, b2, a1, a2 = shelf_coeffs(G[q])
        for n in range(q, min(N, q + QUANTUM)):
            x = X[n]
            y = b0 * x + z1
            z1 = b1 * x - a1 * y + z2
            z2 = b2 * x - a2 * y
            Y[n] = y
    return Y


def kweight_mag(n):
    """|H| of the BS.1770 K-weighting (pre-filter shelf, then RLB high-pass) at FS, on rfft bins of length n"""
    f = np.fft.rfftfreq(n, 1 / FS)
    z = np.exp(1j * 2 * np.pi * f / FS)

    def biquad(b, a):
        return (b[0] + b[1] / z + b[2] / z ** 2) / (a[0] + a[1] / z + a[2] / z ** 2)
    # the pre-filter: a high shelf, +4 dB from ~1.7 kHz (pyloudnorm's derivation, any FS)
    G, Q, fc = 3.999843853973347, 0.7071752369554196, 1681.974450955533
    K = math.tan(math.pi * fc / FS)
    Vh, Vb = 10 ** (G / 20), (10 ** (G / 20)) ** 0.4996667741545416
    a0 = 1 + K / Q + K * K
    h1 = biquad([(Vh + Vb * K / Q + K * K) / a0, 2 * (K * K - Vh) / a0, (Vh - Vb * K / Q + K * K) / a0],
                [1, 2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0])
    Q, fc = 0.5003270373238773, 38.13547087602444
    K = math.tan(math.pi * fc / FS)
    a0 = 1 + K / Q + K * K
    h2 = biquad([1, -2, 1], [1, 2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0])
    return np.abs(h1 * h2)


def momentary(x):
    """momentary loudness (LUFS) every 50 ms over 400 ms windows: (times of the window ends, values)"""
    n = len(x)
    H = kweight_mag(n)
    y = np.stack([np.fft.irfft(np.fft.rfft(x[:, c]) * H, n) for c in range(2)], axis=1)
    p = (y ** 2).sum(axis=1)
    cs = np.concatenate([[0.0], np.cumsum(p)])
    w, hop = int(0.4 * FS), int(0.05 * FS)
    ends = np.arange(w, n + 1, hop)
    ms = (cs[ends] - cs[ends - w]) / w
    return ends / FS, -0.691 + 10 * np.log10(np.maximum(ms, 1e-20))


def band_db(x, a, b):
    """40-150 Hz energy of the mono sum over samples [a, b), dB"""
    m = (x[a:b, 0] + x[a:b, 1]) / 2
    m = m * np.hanning(len(m))
    spec = np.abs(np.fft.rfft(m)) ** 2
    f = np.fft.rfftfreq(len(m), 1 / FS)
    return 10 * math.log10(max(spec[(f >= 40) & (f <= 150)].sum(), 1e-20))


def old_law(t, dur, beats):
    """the two-beat swap at the midpoint (the base fire()): [A dB, B dB] at times t"""
    swap = max(0.05, (2 / max(4, beats or 16)) * dur)
    mid = dur / 2
    s0, s1 = max(0.0, mid - swap / 2), mid + swap / 2
    u = np.clip((t - s0) / (s1 - s0), 0, 1)
    a = OLD_DUCK * u
    b = OLD_DUCK * (1 - u)
    b[t < 0] = OLD_DUCK
    return a, b


def new_law(t, dur, pts, duck):
    fs = np.array([p['f'] for p in pts]) * dur
    a = np.interp(t, fs, [p['out'] for p in pts])
    b = np.interp(t, fs, [p['in'] for p in pts])
    a[t < 0] = 0.0
    b[t < 0] = duck
    return a, b


def candidates(catalog, audio):
    out = []
    for al in catalog['albums']:
        for tr in al['tracks']:
            m = tr.get('mix') or {}
            path = audio / al['tag'] / tr['file']
            if m.get('mixable', 0) >= 0.5 and m.get('bpm', 0) > 0 and m.get('in') and m.get('out') and path.exists():
                out.append({'title': tr['title'], 'path': path, 'mix': m, 'duration': tr.get('duration', 0),
                            'norm': min(2, max(0.06, 10 ** (tr['gain'] / 20))) if isinstance(tr.get('gain'), (int, float)) else 1.0})
    return out


def pick(cands, n, beats_list):
    """the first n pairs the planner beatmixes at every beat count, each track used once"""
    idx = [(i, j) for i in range(len(cands)) for j in range(i + 1, len(cands))]
    jobs = [{'a': {'mix': cands[i]['mix'], 'duration': cands[i]['duration']}, 'b': {'mix': cands[j]['mix'], 'duration': cands[j]['duration']}, 'beats': bt}
            for i, j in idx for bt in beats_list]
    res = shipped(jobs) if jobs else []
    pairs, used = [], set()
    for k, (i, j) in enumerate(idx):
        if len(pairs) >= n:
            break
        rs = res[k * len(beats_list):(k + 1) * len(beats_list)]
        if i not in used and j not in used and all(r['ok'] for r in rs):
            pairs.append((cands[i], cands[j], rs))
            used.update((i, j))
    return pairs


def render(a, b, r):
    p, dur = r['plan'], r['plan']['seconds']
    rB = fold(p['bpmA'], p['bpmB'])            # glideRates: B pitched to A for the whole blend, A untouched
    n = int(round((PRE + dur + POST) * FS))
    t = np.arange(n) / FS - PRE
    xa = decode(a['path'], p['startA'] - PRE, PRE + dur + POST)[:n]
    b0 = p['startB'] - PRE * rB - 0.05
    xb_raw = decode(b['path'], b0, (PRE + dur + POST) * rB + 0.2)
    pos = (p['startB'] + t * rB - b0) * FS
    idx = np.arange(len(xb_raw))
    xb = np.stack([np.interp(pos, idx, xb_raw[:, c]) for c in range(2)], axis=1)
    f = np.clip(t / dur, 0, 1)
    gA, gB = a['norm'] * np.cos(f * np.pi / 2), b['norm'] * np.sin(f * np.pi / 2)
    gB[t < 0] = 0.0
    return t, xa, xb, gA, gB, rB


def fold(bpmA, bpmB):
    r = bpmA / bpmB
    while r < 0.7071:
        r *= 2
    while r >= 1.4142:
        r /= 2
    return r


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--audio', default=str(ROOT / 'docs' / 'audio'))
    ap.add_argument('--seams', type=int, default=10)
    ap.add_argument('--beats', default='8,16')
    ap.add_argument('--json')
    o = ap.parse_args()
    beats_list = [int(x) for x in o.beats.split(',')]
    catalog = json.loads((ROOT / 'docs' / 'catalog.json').read_text())
    pairs = pick(candidates(catalog, Path(o.audio)), o.seams, beats_list)
    if not pairs:
        sys.exit('no seams: is --audio the catalog\'s audio directory?')
    rows = []
    for bi, beats in enumerate(beats_list):
        cfg = []
        for a, b, rs in pairs:
            r = rs[bi]
            t, xa, xb, gA, gB, rB = render(a, b, r)
            dur = r['plan']['seconds']
            laws = {'old': old_law(t, dur, beats), 'new': new_law(t, dur, r['pts'], r['duck'])}
            cfg.append((a, b, r, t, xa, xb, gA, gB, laws))
        # every stream of this beat count through its shelf in lockstep (a, b × L, R × old, new)
        N = max(len(c[3]) for c in cfg)
        X = np.zeros((N, len(cfg) * 8))
        G = np.zeros((N, len(cfg) * 8))
        for k, (a, b, r, t, xa, xb, gA, gB, laws) in enumerate(cfg):
            for li, law in enumerate(('old', 'new')):
                for ch in range(2):
                    s = k * 8 + li * 4 + ch
                    X[:len(t), s] = xa[:, ch]
                    G[:len(t), s] = laws[law][0]
                    X[:len(t), s + 2] = xb[:, ch]
                    G[:len(t), s + 2] = laws[law][1]
        Y = shelve(X, G)
        for k, (a, b, r, t, xa, xb, gA, gB, laws) in enumerate(cfg):
            p, h, dur = r['plan'], r['hand'], r['plan']['seconds']
            n = len(t)
            spb = 60 / p['bpmA']
            i0 = lambda sec: int(round((sec + PRE) * FS))
            soloA = xa * a['norm']
            soloB = xb * b['norm']
            ta, Ma = momentary(soloA)
            _, Mb = momentary(soloB)
            span = (ta - 0.4 >= PRE - 0.001) & (ta <= PRE + dur + 0.001)
            pre = (i0(h['f0'] * dur - spb), i0(h['f0'] * dur))
            post = (i0(h['fBar'] * dur), i0(h['fBar'] * dur + spb))
            row = {'A': a['title'], 'B': b['title'], 'beats': beats, 'bpmA': p['bpmA'], 'bpmB': p['bpmB'],
                   'seconds': dur, 'fBar': h['fBar'], 'bar': h['bar'],
                   'dPre': band_db(soloB, *pre) - band_db(soloA, *pre),     # the other deck's lows over the owner's, alone
                   'dPost': band_db(soloA, *post) - band_db(soloB, *post),
                   'peakA': 20 * math.log10(np.abs(soloA[i0(0):i0(dur)]).max() + 1e-12),
                   'peakB': 20 * math.log10(np.abs(soloB[i0(0):i0(dur)]).max() + 1e-12)}
            for li, law in enumerate(('old', 'new')):
                s = k * 8 + li * 4
                mix = Y[:n, s:s + 2] * gA[:, None] + Y[:n, s + 2:s + 4] * gB[:, None]
                _, Mm = momentary(mix)
                over = (Mm - np.maximum(Ma, Mb))[span]
                row[law] = {'preVsA': band_db(mix, *pre) - band_db(soloA, *pre),
                            'postVsB': band_db(mix, *post) - band_db(soloB, *post),
                            'peak': 20 * math.log10(np.abs(mix[i0(0):i0(dur)]).max() + 1e-12),
                            'overLU': float(over.max()),
                            'overAtF': float((ta[span][int(np.argmax(over))] - 0.2 - PRE) / dur)}
            row['lightA'], row['lightB'] = row['dPre'] > LIGHT_DB, row['dPost'] > LIGHT_DB
            rows.append(row)
            print(f"{beats:2d} beats  {row['A'][:24]:24s} → {row['B'][:24]:24s} {p['bpmA']:6.1f}→{p['bpmB']:6.1f}  "
                  f"swap f {h['fBar']:.3f}{' bar' if h['bar'] else ' beat'}\n"
                  f"          band vs A before: old {row['old']['preVsA']:+6.2f}  new {row['new']['preVsA']:+6.2f} dB (B alone {row['dPre']:+.1f}{' light A' if row['lightA'] else ''}) · "
                  f"vs B after: old {row['old']['postVsB']:+6.2f}  new {row['new']['postVsB']:+6.2f} dB (A alone {row['dPost']:+.1f}{' light B' if row['lightB'] else ''}) · "
                  f"peak old {row['old']['peak']:+.2f} new {row['new']['peak']:+.2f} (A {row['peakA']:+.2f}, B {row['peakB']:+.2f}) dBFS · "
                  f"M over louder: old {row['old']['overLU']:+.2f} new {row['new']['overLU']:+.2f} LU (f {row['new']['overAtF']:.2f})", flush=True)
    print('\nsummary (min … max)')
    for law in ('old', 'new'):
        rng = lambda k, sel=lambda r: True: (min(r[law][k] for r in rows if sel(r)), max(r[law][k] for r in rows if sel(r)))
        nan = (float('nan'),) * 2
        part = lambda k, flag, light: rng(k, lambda r: r[flag] == light) if any(r[flag] == light for r in rows) else nan
        pa, la, pb, lb = part('preVsA', 'lightA', False), part('preVsA', 'lightA', True), part('postVsB', 'lightB', False), part('postVsB', 'lightB', True)
        pk, lu = rng('peak'), rng('overLU')
        worst = max(rows, key=lambda r: r[law]['overLU'])
        print(f"  {law}: band before the hand-over vs A {pa[0]:+.2f} … {pa[1]:+.2f} dB (light A {la[0]:+.2f} … {la[1]:+.2f}) · "
              f"after the bar line vs B {pb[0]:+.2f} … {pb[1]:+.2f} dB (light B {lb[0]:+.2f} … {lb[1]:+.2f})\n"
              f"        peak ≤ {pk[1]:+.2f} dBFS · M over the louder record ≤ {lu[1]:+.2f} LU ({worst['A']} → {worst['B']}, {worst['beats']} beats, f {worst[law]['overAtF']:.2f})")
    print(f"  records alone: peak ≤ {max(max(r['peakA'], r['peakB']) for r in rows):+.2f} dBFS · light owners: "
          f"{sum(r['lightA'] for r in rows)} A windows, {sum(r['lightB'] for r in rows)} B windows of {len(rows)} · seams: {len(rows) // max(1, len(beats_list))}")
    if o.json:
        Path(o.json).write_text(json.dumps(rows, indent=1))


if __name__ == '__main__':
    main()
