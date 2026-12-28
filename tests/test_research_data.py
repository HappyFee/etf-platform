import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location("research_etf", Path(__file__).parents[1] / "scripts/fetch-research-etf.py")
research = importlib.util.module_from_spec(spec)
spec.loader.exec_module(research)


class IndependentCoverageTest(unittest.TestCase):
    def bar(self, day, low=9, high=11):
        return research.base.MarketBar(symbol="513500", date=day, open=10, high=high,
                                       low=low, close=10, volume=100, amount=1000)

    def test_only_verified_full_session_halt_can_explain_missing_bar(self):
        sessions = ["2022-03-28", "2022-03-29", "2022-03-30"]
        bars = [self.bar(sessions[0]), self.bar(sessions[2])]
        self.assertEqual(research.validate_history("513500", bars, sessions), bars)
        for rows in (bars[:1], bars + [self.bar(sessions[2])], bars[::-1]):
            with self.assertRaises(ValueError):
                research.validate_history("513500", rows, sessions)

    def test_inconsistent_ohlc_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "OHLC"):
            research.validate_history("513500", [self.bar("2026-12-17", high=9.5)], ["2026-12-17"])

    def test_december_18_opening_halt_does_not_remove_valid_close(self):
        event, = [event for event in research.OPENING_HALTS
                  if event["symbol"] == "513500" and event["date"] == "2026-12-18"]
        self.assertFalse(event.get("fullDay", False))
        self.assertIn("513500_20261218_86PI.pdf", event["source"])
        bars = [self.bar("2026-12-18")]
        self.assertEqual(research.validate_history("513500", bars, ["2026-12-18"]), bars)


    @unittest.skipUnless(importlib.util.find_spec("exchange_calendars"), "trading calendar dependency is not installed")
    def test_research_collector_uses_shared_cross_year_sessions_for_both_assets(self):
        from unittest.mock import patch
        days = ["2026-12-30","2026-12-31","2027-01-04"]
        def fake(symbol, *args, **kwargs):
            return [research.base.MarketBar(symbol, day, 1,1,1,1,100,100) for day in days]
        with patch.object(research,"START",days[0]), patch.object(research.base,"fetch_symbol_from_tencent",side_effect=fake), patch.object(research,"fetch_sse_opening_halts",return_value=[]):
            payload=research.collect(days[-1])
        self.assertEqual(payload["latestDate"],days[-1])
        self.assertEqual({bar["symbol"] for bar in payload["bars"]},set(research.PROFILES))
        for symbol in research.PROFILES:
            self.assertEqual([bar["date"] for bar in payload["bars"] if bar["symbol"]==symbol],days)
        # A false holiday bar or missing real session must not be published.
        for bad in [days + ["2027-01-01"], days[1:]]:
            def fake_bad(symbol, *args, **kwargs):
                return [research.base.MarketBar(symbol, day, 1,1,1,1,100,100) for day in bad]
            with patch.object(research,"START",days[0]), patch.object(research.base,"fetch_symbol_from_tencent",side_effect=fake_bad):
                with self.assertRaises(ValueError):
                    research.collect(days[-1])


class SSEOpeningHaltLookupTests(unittest.TestCase):
    day = "2026-12-22"
    def row(self):
        return {"secCode":"513500", "dateSource":"2", "startStopType":"LSTP",
                "stopTime":"915", "startStopDate":"20261222", "endStopDate":"20261222"}

    def response(self, rows):
        return {"sqlId":research.SSE_HALT_SQL,"result":rows,
                "pageHelp":{"total":len(rows),"pageNo":1,"pageCount":1 if rows else 0,"data":rows}}

    def test_only_confirmed_same_session_trading_open_halt(self):
        rows = [self.row(), {**self.row(),"dateSource":"1"}, {**self.row(),"stopTime":"WH"},
                {**self.row(),"stopTime":"13"}]
        event, = research.parse_sse_opening_halts(self.response(rows), "513500", [self.day])
        self.assertEqual(event["source"], research.sse_halt_url("513500",self.day,self.day))
        self.assertEqual(research.parse_sse_opening_halts(self.response([]),"513500",[self.day]),[])

    def test_reject_truncated_mismatched_or_malformed(self):
        broken=self.response([self.row()])
        broken["pageHelp"]["total"]=25
        for data in (broken, self.response([{**self.row(),"secCode":"511260"}]), {}):
            with self.assertRaises(ValueError):
                research.parse_sse_opening_halts(data,"513500",[self.day])

    def test_unavailable_lookup_preserves_known_opening_halts(self):
        from unittest.mock import patch
        day="2026-12-08"  # synthetic prior event, not a static verified date
        prior={"date":day,"symbol":"513500","source":research.sse_halt_url("513500",day,day)}
        rows=[[research.base.MarketBar("513500",day,1,1,1,1,100,100)]]
        with patch.object(research,"fetch_sse_opening_halts",side_effect=TimeoutError):
            events, lookup=research.collect_opening_halts((day,), rows, {"openingHalts":[prior]})
        self.assertIn(prior,events)
        self.assertEqual(lookup["statusBySymbol"],{"513500":"unavailable","511260":"unavailable"})

    def test_december_25_opening_halt_not_in_december_24_history(self):
        from unittest.mock import patch
        days=("2026-12-24","2026-12-25")
        raw=[{**self.row(),"startStopDate":d.replace("-",""),"endStopDate":d.replace("-","")} for d in days]
        self.assertEqual({event["date"] for event in research.parse_sse_opening_halts(self.response(raw),"513500",days)},set(days))
        bars=[[research.base.MarketBar("513500",days[0],1,1,1,1,100,100)]]
        with patch.object(research,"fetch_sse_opening_halts",side_effect=TimeoutError):
            events, _ = research.collect_opening_halts(days[:1],bars,{})
        self.assertEqual({event["date"] for event in events},{days[0]})

    def test_pre_release_known_event_survives_rolling_window(self):
        from unittest.mock import patch
        # Dec4 was confirmed before release but has now rolled out of the 15-session query.
        days=("2026-12-04","2026-12-07","2026-12-08","2026-12-09","2026-12-10",
              "2026-12-11","2026-12-14","2026-12-15","2026-12-16","2026-12-17",
              "2026-12-18","2026-12-21","2026-12-22","2026-12-23","2026-12-24","2026-12-25")
        bars=[[research.base.MarketBar("513500",day,1,1,1,1,100,100) for day in days]]
        with patch.object(research,"fetch_sse_opening_halts",return_value=[]):
            events, lookup = research.collect_opening_halts(days,bars,{})
        self.assertEqual(lookup["from"],"2026-12-07")
        self.assertIn("2026-12-04",{event["date"] for event in events})
        self.assertIn("2026-12-25",{event["date"] for event in events})
