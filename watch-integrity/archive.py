"""Independent comparison of recent delayed marks to published USD-M 5m candles."""
import csv
from datetime import datetime, timezone
import hashlib
import io
import json
import math
import os
import sys
import time
from urllib.error import HTTPError
from urllib.request import urlopen
import zipfile

DAY = 86400000
STEP = 300000

def candles(symbol, day, fetch):
    if symbol not in {'BTC','ETH','NEAR','XLM'}:
        raise ValueError('Unexpected symbol')
    date = datetime.fromtimestamp(day / 1000, timezone.utc).date().isoformat()
    name = f'{symbol}USDT-5m-{date}'
    url = f'https://data.binance.vision/data/futures/um/daily/klines/{symbol}USDT/5m/{name}.zip'
    digest = fetch(url+'.CHECKSUM').split()[0].decode('ascii')
    data = fetch(url)
    if hashlib.sha256(data).hexdigest()!=digest:
        raise ValueError('Archive checksum mismatch')
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        info=z.getinfo(name+'.csv')
        if info.file_size>1000000:
            raise ValueError('Unexpected archive size')
        rows=list(csv.reader(io.TextIOWrapper(z.open(info))))
    if len(rows)!=289 or rows[0][:5]!=['open_time','open','high','low','close']:
        raise ValueError('Bad daily coverage or header')
    result={}
    for i,row in enumerate(rows[1:]):
        t=day+i*STEP
        o,h,l,c=map(float,row[1:5])
        if (int(row[0])!=t or int(row[6])!=t+STEP-1 or
                not all(math.isfinite(v) and v>0 for v in (o,h,l,c)) or
                l>min(o,c) or h<max(o,c)):
            raise ValueError('Invalid candle')
        result[t+STEP]=(h,l,c,int(row[8]))
    return result

def download(url):
    with urlopen(url,timeout=10) as response:
        return response.read(1000001)

def verify(marks,now,fetch=download):
    groups={}
    for item in marks:
        # Midnight's close belongs to the previous UTC archive.
        day=(item['at']-STEP)//DAY*DAY
        groups.setdefault((item['symbol'],day),[]).append(item)
    checked=pending=0
    issues=[]
    for (symbol,day),rows in groups.items():
        label=f'{symbol} {datetime.fromtimestamp(day/1000,timezone.utc).date()}'
        if now<day+DAY:
            pending+=len(rows)
            continue
        try:
            archive=candles(symbol,day,fetch)
        except HTTPError as exc:
            exc.close()
            if exc.code==404 and now<day+3*DAY:
                pending+=len(rows)
            else:
                issues.append(f'{label} source HTTP {exc.code}')
            continue
        except (OSError,ValueError,KeyError,IndexError,zipfile.BadZipFile) as exc:
            issues.append(f'{label} unreadable archive ({type(exc).__name__})')
            continue
        for m in rows:
            h,l,c,trades=archive[m['at']]
            match=trades>0 and c==m['price']
            if m['phase']=='start':
                match=match and (h+l)/2==m['mid'] and (l if m['sign']==1 else h)==m['invalid']
            if not match:
                issues.append(f"{label} {m['phase']} differs at {m['at']}")
            else:
                checked+=1
    return checked,pending,issues

if __name__=='__main__':
    with open(sys.argv[1]) as source:
        checked,pending,issues=verify(json.load(source),int(time.time()*1000))
    summary=f'\n### Exchange comparison\n\n{checked} marks matched. {pending} awaiting publication. {len(issues)} exceptions.\n'
    summary+=''.join('- '+i+'\n' for i in issues)
    print(summary)
    if 'GITHUB_STEP_SUMMARY' in os.environ:
        with open(os.environ['GITHUB_STEP_SUMMARY'],'a') as out:
            out.write(summary)
    sys.exit(int(bool(issues)))
