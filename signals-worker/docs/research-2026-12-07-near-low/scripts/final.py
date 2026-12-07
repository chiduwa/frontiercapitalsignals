import json, os, numpy as np, pandas as pd
DATA = os.environ.get("NEARLOW_DATA", "reports/near-low")
j = json.load(open(os.path.join(DATA, "events_0.75.json"))); E = pd.DataFrame(j["events"]); B = pd.DataFrame(j["base"])
for X in (E, B): X["dt"] = pd.to_datetime(X.date, unit="ms")
def ct(v, d):
    v = np.asarray(v, float); ok = np.isfinite(v); v = v[ok]; d = np.asarray(d)[ok]
    m = v.mean(); g = pd.Series(v - m).groupby(d).sum(); se = np.sqrt((g**2).sum()) / len(v); return m, m / se
PER = {"2018-22": ("2018-01-01", "2023-01-01"), "2023-26": ("2023-01-01", "2026-12-08")}
BUCK = [(0, 6), (6, 12), (12, 18), (18, 24)]
ev = {}
for stage, name in (("approach_close", "near"), ("bottom_close", "at")):
    print(f"\n### {name}")
    for per, (a, b) in PER.items():
        S = E[(E.stage == stage) & (E.dt >= a) & (E.dt < b)]
        if name == "near": S = S[~S.belowBottomAtAlert.astype(bool)]
        Bp = B[(B.dt >= a) & (B.dt < b)]
        for lo, hi in BUCK:
            s = S[(S.hour >= lo) & (S.hour < hi)]; bb = Bp[(Bp.hour >= lo) & (Bp.hour < hi)]
            up = (s.f24 > 0).mean(); bup = (bb.f24 > 0).mean(); mx, tx = ct(s.f24 - bb.f24.mean(), s.date)
            row = dict(n=int(len(s)), reached=round(float(s.reachBottom.mean()), 2) if name == "near" else None,
                       lowIn=round(float(s.near.mean()), 2), furtherMedian=round(float(s.furtherU.median()), 2), furtherP75=round(float(s.furtherU.quantile(.75)), 2),
                       closedAbove=round(float(s.back.mean()), 2), up24=round(float(up), 2), anyHourUp24=round(float(bup), 2), excessBp=int(round(mx * 1e4)), excessT=round(float(tx), 1))
            print(f"  {per} {lo:02d}-{hi:02d}: {row}")
            if per == "2023-26": ev.setdefault(name, {})[f"{lo}-{hi}"] = row
    # pushes per day: distinct (date, hour) among near+at events, 2023-26
S = E[E.stage.isin(["approach_close", "bottom_close"]) & (E.dt >= "2023-01-01")]
S = S[~((S.stage == "approach_close") & S.belowBottomAtAlert.astype(bool))]
ndays = B[B.dt >= "2023-01-01"].date.nunique()
pushes = S.groupby(["date", "hour"]).ngroups
print(f"\n2023-26: {len(S)} coin alerts over {ndays} days = {len(S)/ndays:.1f}/day; distinct (day,hour) batches {pushes} = {pushes/ndays:.1f} pushes/day")
per_day = S.groupby("date").apply(lambda g: g.groupby("hour").ngroups)
print("pushes per day distribution:", per_day.reindex(B[B.dt >= "2023-01-01"].date.unique(), fill_value=0).describe(percentiles=[.5,.9]).round(1).to_dict())
# per-coin sanity for 'near' 2023-26, all hours
s = E[(E.stage == "approach_close") & (E.dt >= "2023-01-01") & ~E.belowBottomAtAlert.astype(bool)]
print("\nper coin (near, 2023-26):"); print(s.groupby("sym").agg(n=("near","size"), reached=("reachBottom","mean"), lowIn=("near","mean"), fU=("furtherU","median"), up24=("f24", lambda x: (x>0).mean())).round(2))
json.dump(ev, open(os.path.join(DATA, "evidence_final.json"), "w"), indent=1)
