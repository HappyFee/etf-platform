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
