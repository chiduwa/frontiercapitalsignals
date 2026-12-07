import json, sys, numpy as np, pandas as pd
def load(f):
    j = json.load(open(f)); E = pd.DataFrame(j["events"]); B = pd.DataFrame(j["base"])
    for X in (E, B): X["dt"] = pd.to_datetime(X.date, unit="ms")
    return E, B
def ct(v, dates):
    v = np.asarray(v, float); ok = np.isfinite(v); v = v[ok]; d = np.asarray(dates)[ok]
    m = v.mean(); g = pd.Series(v - m).groupby(d).sum(); se = np.sqrt((g**2).sum()) / len(v)
    return m, (m / se if se > 0 else np.nan)
PER = {"2018-22": ("2018-01-01", "2023-01-01"), "2023-26": ("2023-01-01", "2026-12-08"), "Oct-Dec 26": ("2026-10-01", "2026-12-08")}
BUCK = [(0, 6), (6, 12), (12, 18), (18, 24), (0, 24)]
STAGES = sys.argv[3].split(',') if len(sys.argv) > 3 else ['approach','bottom']
def report(f, label):
    E, B = load(f)
    print(f"\n######## {label}")
    r = E[(E.stage == "repro_close_bottom") & (E.dt >= "2023-01-01") & (E.dt < "2026-10-06") & (E.k >= 304)]
    m, t = ct(r.drift, r.date)
    print(f"repro (live push rule, 2023-01..2026-10-05): n {len(r)} near {r.near.mean():.2f} back {r.back.mean():.2f} further {r.furtherU.median():.2f}/{r.furtherU.quantile(.75):.2f} drift {m*1e4:+.0f}bp t {t:+.1f}   [live: 0.31 0.25 0.45/0.93 +4]")
    days = E[E.stage=="repro_close_bottom"]
    for stage in STAGES:
        for per, (a, b) in PER.items():
            S = E[(E.stage == stage) & (E.dt >= a) & (E.dt < b)]; Bp = B[(B.dt >= a) & (B.dt < b)]
            ncd = Bp.groupby(["sym", "date"]).ngroups
            print(f"\n== {stage} {per}: fired on {len(S)} of ~{ncd} coin-days ({len(S)/max(ncd,1):.0%}); alert days {S.date.nunique()}")
            for lo, hi in BUCK:
                s = S[(S.hour >= lo) & (S.hour < hi)]
                if len(s) < 20: continue
                bb = Bp[(Bp.hour >= lo) & (Bp.hour < hi)]
                base24 = bb.f24.mean(); baseUp = (bb.f24 > 0).mean()
                md, td = ct(s.drift, s.date); mx, tx = ct(s.f24 - base24, s.date); m4, t4 = ct(s.f4, s.date)
                print(f"  {lo:02d}-{hi:02d}h n {len(s):5d} | low ended near {s.near.mean():.0%} | went lower: median {s.furtherPct.median():.2f}% p75 {s.furtherPct.quantile(.75):.2f}% "
                      + (f"| reached forecast low {s.reachBottom.mean():.0%} " if stage.startswith("approach") else "")
                      + f"| day closed above level {s.back.mean():.0%} drift {md*1e4:+.0f}bp t{td:+.1f} | 4h {m4*1e4:+.0f}bp | 24h up {(s.f24>0).mean():.0%} (any hour {baseUp:.0%}) "
                      f"mean {s.f24.mean()*1e4:+.0f}bp vs any hour {base24*1e4:+.0f} -> {mx*1e4:+.0f}bp t{tx:+.1f} | 24h worst median {s.mae24.median()*100:.2f}% p90 {s.mae24.quantile(.9)*100:.2f}%")
report(sys.argv[1], sys.argv[2])
