import hashlib
import io
import unittest
from urllib.error import HTTPError
import zipfile
from archive import verify, DAY, STEP

def make_fetch(corrupt=False, count=288):
    data=io.BytesIO()
    with zipfile.ZipFile(data,'w') as z:
        rows=['open_time,open,high,low,close,volume,close_time,quote_volume,count']
        rows += [f'{i*STEP},98,100,94,96,1,{(i+1)*STEP-1},96,1' for i in range(count)]
        z.writestr('BTCUSDT-5m-1970-01-01.csv','\n'.join(rows))
    def fetch(url):
        if url.endswith('.CHECKSUM'):
            if corrupt:
                return b'0'*64
            return hashlib.sha256(data.getvalue()).hexdigest().encode()
        return data.getvalue()
    return fetch

class Audit(unittest.TestCase):
    mark=dict(symbol='BTC',at=DAY,phase='start',price=96,mid=97,sign=1,invalid=94)

    def test_midnight_uses_previous_day(self):
        self.assertEqual(verify([self.mark],2*DAY,make_fetch()),(1,0,[]))

    def test_incomplete_or_corrupt(self):
        for fetch in [make_fetch(count=287),make_fetch(corrupt=True)]:
            checked,pending,issues=verify([self.mark],2*DAY,fetch)
            self.assertEqual((checked,pending,len(issues)),(0,0,1))

    def test_mark_difference(self):
        for patch in [dict(price=95),dict(mid=98),dict(invalid=93)]:
            self.assertEqual(len(verify([{**self.mark,**patch}],2*DAY,make_fetch())[2]),1)

    def test_missing_archive_is_never_matched(self):
        def missing(url):
            raise HTTPError(url,404,'not available',None,None)
        self.assertEqual(verify([self.mark],DAY//2,missing),(0,1,[]))
        self.assertEqual(verify([self.mark],2*DAY,missing),(0,1,[]))
        self.assertEqual(len(verify([self.mark],3*DAY,missing)[2]),1)

if __name__=='__main__':
    unittest.main()
