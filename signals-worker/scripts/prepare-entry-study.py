"""Use verified Binance USD-M monthly and daily 1m ZIPs. See docs/ENTRY_CHECK.md."""
import calendar
import csv
import io
import json
import math
from pathlib import Path
import sys
import zipfile
from array import array

directory = Path(sys.argv[1])
coins = ['BTC', 'ETH', 'NEAR', 'XLM']
periods = [(f'{y}-{m:02}', calendar.monthrange(y,m)[1])
           for y in (2025,2026) for m in range(1,13) if (y,m)<=(2026,11)]
for d in range(1,22):
    date = f'2026-12-{d:02}'
    if not all((directory / f'{c}USDT-1m-{date}.zip').exists() for c in coins):
        break
    periods.append((date,1))
if len(periods)<24:
    raise ValueError('December check unavailable')
for coin in coins:
    marks = array('d')
    closed = []
    expected = 1735689600000
    zero = 0
    for date, days in periods:
        name = f'{coin}USDT-1m-{date}'
        block = []
        start = expected
        with zipfile.ZipFile(directory / (name+'.zip')) as archive, archive.open(name+'.csv') as stream:
            rows = csv.reader(io.TextIOWrapper(stream))
            if next(rows)[:5] != ['open_time','open','high','low','close']:
                raise ValueError(name)
            for row in rows:
                t = int(row[0])
                o,h,l,c,v = map(float,row[1:6])
                trades = int(row[8])
                if (t != expected or int(row[6])!=t+59999 or not math.isfinite(v) or v<0
                        or trades<0 or (trades==0)!=(v==0)
                        or not all(math.isfinite(x) and x>0 for x in (o,h,l,c))
                        or h<max(o,c) or l>min(o,c) or (not trades and h!=l)):
                    raise ValueError(f'{coin} invalid at {expected}')
                expected += 60000
                zero += int(not trades)
                marks.append(o if trades else 0)
                block.append((t,o,h,l,c))
                if len(block)==5:
                    closed.append([block[0][0],block[0][1],max(b[2] for b in block),min(b[3] for b in block),c])
                    block = []
        if expected-start!=days*86400000 or block:
            raise ValueError(f'Incomplete {name}')
    if sys.byteorder!='little':
        marks.byteswap()
    stem=directory / coin.lower()
    stem.with_suffix('.opens').write_bytes(marks.tobytes())
    stem.with_suffix('.json').write_text(json.dumps(closed,separators=(',',':')))
    print(coin,len(marks),len(closed),'no-trade minutes',zero,'through',periods[-1][0])
