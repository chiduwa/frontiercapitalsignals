import json, os, numpy as np, pandas as pd
DATA = os.environ.get("NEARLOW_DATA", "reports/near-low")
j = json.load(open(os.path.join(DATA, "ev2.json"))); E = pd.DataFrame(j["events"]); B = pd.DataFrame(j["base"])
for X in (E, B): X["dt"] = pd.to_datetime(X.date, unit="ms")
E = E[~((E.stage == "near") & E.below)]
busy = (E.volSoFarPrev >= 1.5) | (E.hourVolPrev >= 2); big = E.fallMed >= 1
R = E[busy & big]
def tw(v, d):
    v = np.asarray(v, float); ok = np.isfinite(v); v = v[ok]; d = np.asarray(d)[ok]; m = v.mean()
    g = pd.Series(v - m).groupby(pd.to_datetime(d, unit="ms").to_period("W").astype(str)).sum(); return m, m / (np.sqrt((g**2).sum()) / len(v))
PER = {"2018-22": ("2018-01-01", "2023-01-01"), "2023-26": ("2023-01-01", "2026-12-08")}
ev = {}
for stage in ("near", "at"):
    for per, (a, b) in PER.items():
        S = R[(R.stage == stage) & (R.dt >= a) & (R.dt < b)]; Bp = B[(B.dt >= a) & (B.dt < b)]
        for key, lo, hi in (("before18", 0, 18), ("after18", 18, 24), ("all", 0, 24)):
            s = S[(S.hour >= lo) & (S.hour < hi)]; bb = Bp[(Bp.hour >= lo) & (Bp.hour < hi)]
            base = Bp.groupby("hour").f24.mean(); mx, tx = tw(s.f24 - s.hour.map(base), s.date)
            row = dict(n=int(len(s)), reached=round(float(s.reachBottom.mean()), 2) if stage == "near" else None, lowIn=round(float(s.near.mean()), 2),
                       furtherMedian=round(float(s.furtherU.median()), 2), furtherP75=round(float(s.furtherU.quantile(.75)), 2), closedAbove=round(float(s.back.mean()), 2),
                       up24=round(float((s.f24 > 0).mean()), 2), anyHourUp24=round(float((bb.f24 > 0).mean()), 2), excessBp=int(round(mx * 1e4)), tWeek=round(float(tx), 1),
                       days=int(s.date.nunique()))
            print(stage, per, key, row)
            if per == "2023-26": ev.setdefault(stage, {})[key] = row
# per coin (both stages, 2018-26) and pushes per week
print("\nper coin up24 (all periods):"); print(R.groupby(["stage", "sym"]).agg(n=("f24", "size"), up24=("f24", lambda x: (x > 0).mean())).unstack(0).round(2))
n23 = B[B.dt >= "2023-01-01"].date.nunique(); r23 = R[R.dt >= "2023-01-01"]
print(f"\n2023-26 pushes/day {r23.groupby(['date','hour']).ngroups / n23:.2f}  coin alerts/day {len(r23)/n23:.2f}  days with any {r23.date.nunique()/n23:.0%}")
rec = R[R.dt >= "2026-10-01"]; print(f"Oct-Dec 2026: {len(rec)} coin alerts, {rec.groupby(['date','hour']).ngroups} pushes over {B[B.dt >= '2026-10-01'].date.nunique()} days")
json.dump(ev, open(os.path.join(DATA, "evidence_busy.json"), "w"), indent=1)
