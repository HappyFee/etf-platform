import importlib.util
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch
from types import SimpleNamespace

SCRIPT=Path(__file__).resolve().parents[1]/"scripts"/"fetch-akshare-etf.py"
SPEC=importlib.util.spec_from_file_location("etf_discovery",SCRIPT)
r=importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name]=r
SPEC.loader.exec_module(r)

def quote(code,stamp="20261231160000",amount=100000,volume=500):
    f=[""]*62
    f[2]=code[2:]
    f[30]=stamp
    f[35]=f"2.0/{volume}/{amount}"
    f[57]=str(amount/10000)
    f[61]="ETF"
    return f'v_{code}="'+'~'.join(f)+'";'

class DiscoveryTests(unittest.TestCase):
    def test_complete_fresh_quote_batch(self):
        codes={"sh510300","sz159915"}
        body="\n".join(quote(c) for c in codes)
        self.assertEqual(r.parse_tencent_discovery_quotes(body,codes,"2026-12-31"),dict.fromkeys(codes,100000))

    def test_stale_intraday_partial_duplicate_and_unit_mismatch_rejected(self):
        codes={"sh510300","sz159915"}
        good=quote("sh510300")
        for body in [good,good+good,good+quote("sz159915","20261230160000"),
                     good+quote("sz159915","20261231135959"),good+quote("sz159915").replace("~10.0~","~20.0~"),
                     good+quote("sz159915",amount=0,volume=100)]:
            with self.subTest(body=body),self.assertRaises(ValueError):
                r.parse_tencent_discovery_quotes(body,codes,"2026-12-31")

    def test_zero_turnover_allowed_but_not_ranked(self):
        self.assertEqual(r.parse_tencent_discovery_quotes(quote("sh510300",amount=0,volume=0),{"sh510300"},"2026-12-31"),{"sh510300":0})

    def test_missing_exchange_and_small_inventory_fail(self):
        for sh,sz in [({"510300":"ETF"},{}),({},{"159915":"ETF"})]:
            with patch.object(r,"sh_etf_inventory",return_value=sh),patch.object(r,"sz_etf_inventory",return_value=sz):
                with self.assertRaisesRegex(ValueError,"inventory unexpectedly small"):
                    r.discover_etfs("2026-12-31",{},{})

    def test_sse_truncated_count_and_future_listing_fail(self):
        record={"fundCode":"510300","secNameFull":"ETF","listingDate":"20261231","fundType":"00"}
        for rows,total in [([record],2),([dict(record,listingDate="20270104")],1),([record,record],2)]:
            data={"pageHelp":{"total":total,"pageNo":1,"pageCount":1},"result":rows}
            with patch.object(r,"discovery_get",return_value=json.dumps(data).encode()), self.assertRaises(ValueError):
                r.sh_etf_inventory("2026-12-31")

    def test_new_etf_prefixes_supported(self):
        for code in ["530000","551520","158077","589910"]:
            self.assertIsNotNone(r.ETF_CODE_PATTERN.fullmatch(code))

    def test_short_ranking_or_missing_pin_stays_cached(self):
        args=SimpleNamespace(symbols=["510300"],discover=True,retries=0,retry_sleep=0,discover_limit=60)
        old={"requestedSymbols":["510300"],"profiles":[{"symbol":"510300"}]}
        for values in [[r.DiscoveredEtf("510300","ETF",1)],
                       [r.DiscoveredEtf(str(510400+i),"ETF",1) for i in range(80)]]:
            with patch.object(r,"discover_etfs",return_value=values):
                self.assertEqual(r.resolve_mother_pool(args,old,"2026-12-31")[-1],"cached")

    def test_checked_ranking_yields_sixty_with_pins_and_report(self):
        args=SimpleNamespace(symbols=["510300"],discover=True,retries=0,retry_sleep=0,discover_limit=60)
        values=[r.DiscoveredEtf(str(510300+i),"ETF",1000-i) for i in range(80)]
        report={}
        def discover(day,old,verification):
            verification.update(date=day,quotedCount=80)
            return values
        with patch.object(r,"discover_etfs",side_effect=discover):
            symbols,_,mode=r.resolve_mother_pool(args,{},"2026-12-31",report)
        self.assertEqual((len(symbols),len(set(symbols)),symbols[0],mode),(60,60,"510300","live"))
        self.assertEqual(report["discoveryVerification"]["date"],"2026-12-31")

    def test_failed_newcomer_retries_old_pool_and_never_records_new_membership(self):
        import tempfile
        old_symbols=["510300","510500"]
        candidates=[r.DiscoveredEtf("510300","ETF",100),r.DiscoveredEtf("510600","ETF",90),
                    r.DiscoveredEtf("510700","ETF",80)]
        def b(s): return r.MarketBar(s,"2026-12-31",1,1,1,1,100,100)
        old={"requestedSymbols":old_symbols,"profiles":[r.asdict(r.EtfProfile(s,s,"SH","宽基",s)) for s in old_symbols],
             "bars":[r.asdict(b(s)) for s in old_symbols],"priceAdjustment":"qfq",
             "universeSnapshots":[{"date":"2026-10-13","symbols":old_symbols}]}
        with tempfile.TemporaryDirectory() as tmp:
            output=Path(tmp)/"out.json";output.write_text(json.dumps(old))
            args=SimpleNamespace(symbols=["510300"],discover=True,discover_limit=2,start="20210101",end="20261231",
                                 adjust="qfq",full_refresh=True,overlap_days=14,retries=0,retry_sleep=0,
                                 symbol_sleep=0,metadata_sleep=0,min_success_ratio=.5,output=str(output))
            def history(symbol,*_,**kw):
                if symbol=="510600": raise ValueError("failed new symbol")
                return [b(symbol)]
            report={}
            with patch.object(r,"expected_session_date",return_value="2026-12-31"),patch.object(r,"next_session_date",return_value="2027-01-04"),patch.object(r,"discover_etfs",return_value=candidates),patch.object(r,"fetch_symbol_with_retry",side_effect=history),patch.object(r,"log"):
                r.run_refresh(args,report)
            data=json.loads(output.read_text())
            self.assertEqual(data["discoveryMode"],"cached")
            self.assertEqual(data["requestedSymbols"],old_symbols)
            self.assertEqual(data["universeSnapshots"],old["universeSnapshots"])
            self.assertEqual(report["rejectedCandidateSymbols"],["510600"])
