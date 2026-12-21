"""Validate the public Binance USD-M monthly ZIP files before replay. No network."""
import csv
import io
import json
from pathlib import Path
import math
import sys
import zipfile

directory = Path(sys.argv[1])
start = 1734652800000  # 2024-12-20 UTC, warm-up included
end = 1796083200000    # 2026-12-01 UTC
for symbol in ('BTC', 'ETH', 'NEAR', 'XLM'):
    rows, empty = [], []
    expected = 1733011200000
    for i in range(24):
        year, month = divmod(2024*12 + 11 + i, 12)
        name = f'{symbol}USDT-5m-{year}-{month+1:02}'
        with zipfile.ZipFile(directory / (name+'.zip')) as archive:
            with archive.open(name+'.csv') as stream:
                raw = csv.reader(io.TextIOWrapper(stream))
                if next(raw)[:5] != ['open_time','open','high','low','close']:
                    raise ValueError(f'Bad header in {name}')
                for row in raw:
                    t = int(row[0])
                    o,h,l,c,v = map(float,row[1:6])
                    if (t != expected or int(row[6]) != t+299999 or int(row[8]) < 0
                            or not all(math.isfinite(x) and x>0 for x in (o,h,l,c)) or not math.isfinite(v) or v<0
                            or h < max(o,c) or l > min(o,c)):
                        raise ValueError(f'Invalid bar {name} at {expected}')
                    if v==0 or int(row[8])==0:
                        if not (v==0 and int(row[8])==0 and o==h==l==c and rows and rows[-1][-1]==c):
                            raise ValueError(f'Bad empty bar at {t}')
                        empty.append(t)
                    expected += 300000
                    if t >= start:
                        rows.append([t,o,h,l,c])
    if expected != end:
        raise ValueError(f'Incomplete history for {symbol}')
    with (directory / (symbol.lower()+'-actual-ms.json')).open('w') as dest:
        json.dump(rows,dest)
    with (directory / (symbol.lower()+'-empty-ms.json')).open('w') as dest:
        json.dump(empty,dest)
    print(symbol,len(rows),'zero trades',empty)
