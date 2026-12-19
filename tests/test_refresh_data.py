import importlib.util
import json
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "fetch-akshare-etf.py"
SPEC = importlib.util.spec_from_file_location("etf_refresh", SCRIPT)
refresh = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = refresh
SPEC.loader.exec_module(refresh)


def bar(symbol="510300", day="2026-10-27", price=100):
    return refresh.MarketBar(symbol, day, price, price, price, price, 100, 10_000)


def cached_payload(symbols=("510300",)):
    return {
        "source": "test", "generatedAt": "2026-10-13T20:00:00Z", "priceAdjustment": "qfq",
        "latestDate": "2026-10-13", "requestedSymbols": list(symbols),
        "profiles": [{"symbol": symbol, "name": symbol, "exchange": "SH", "category": "宽基",
                      "trackingIndex": "index-" + symbol, "expenseRatio": 0.005} for symbol in symbols],
        "bars": [refresh.asdict(bar(symbol, day)) for symbol in symbols for day in ["2026-10-12", "2026-10-13"]],
        "universeSnapshots": [{"date": "2026-10-13", "symbols": list(symbols)}],
    }


class RefreshSafeguards(unittest.TestCase):
    def setUp(self):
        self.quiet = patch.object(refresh, "log")
        self.quiet.start()
        self.addCleanup(self.quiet.stop)

    def test_discovery_failure_retries_then_keeps_cached_mother_pool(self):
        args = SimpleNamespace(symbols=["510300"], discover=True, retries=1, retry_sleep=0, discover_limit=60)
        with patch.object(refresh, "discover_etfs", side_effect=RuntimeError("502")) as discover:
            symbols, discovered, mode = refresh.resolve_mother_pool(args, cached_payload())
        self.assertEqual(discover.call_count, 2)
        self.assertEqual(symbols, ["510300"])
        self.assertEqual(discovered, [])
        self.assertEqual(mode, "cached")

    def test_discovery_failure_without_cache_fails_explicitly(self):
        args = SimpleNamespace(symbols=[], discover=True, retries=0, retry_sleep=0, discover_limit=60)
        with patch.object(refresh, "discover_etfs", side_effect=RuntimeError("502")):
            with self.assertRaisesRegex(RuntimeError, "no valid cached mother pool"):
                refresh.resolve_mother_pool(args, {})

    def test_stale_primary_response_tries_the_next_provider(self):
        used = {}
        with patch.object(refresh, "fetch_symbol", return_value=[bar(day="2026-10-13")]), \
                patch.object(refresh, "fetch_symbol_from_eastmoney", return_value=[bar()]) as fallback:
            bars = refresh.fetch_symbol_with_retry("510300", "20261012", "20261027", "qfq", 0, 0, providers_used=used)
        self.assertEqual(bars[-1].date, "2026-10-27")
        self.assertEqual(used["510300"], "eastmoney")
        fallback.assert_called_once()

    def test_latest_zero_turnover_placeholders_try_fallback(self):
        for volume, amount in ((0, 0), (100, 0), (0, 10000)):
            with self.subTest(volume=volume, amount=amount):
                placeholder = refresh.MarketBar("510300", "2026-10-27", 100, 100, 100, 100, volume, amount)
                used = {}
                with patch.object(refresh, "fetch_symbol", return_value=[placeholder]), patch.object(
                    refresh, "fetch_symbol_from_eastmoney", return_value=[bar()]
                ):
                    bars = refresh.fetch_symbol_with_retry("510300", "20261012", "20261027", "qfq", 0, 0, providers_used=used)
                self.assertEqual(bars[-1], bar())
                self.assertEqual(used, {"510300": "eastmoney"})

    def test_prelisting_nav_marks_are_not_counted_as_traded_history(self):
        placeholder = refresh.MarketBar("510300", "2026-10-12", 100, 100, 100, 100, 0, 0)
        self.assertEqual(refresh.validate_fetched_bars([placeholder, bar()], "510300", "20261012", "20261027"), [bar()])

    def test_incomplete_full_history_tries_a_different_provider(self):
        with patch.object(refresh, "fetch_symbol", return_value=[bar()]), \
                patch.object(refresh, "fetch_symbol_from_eastmoney", return_value=[bar(day="2026-10-12"), bar()]):
            bars = refresh.fetch_symbol_with_retry("510300", "20261012", "20261027", "qfq", 0, 0,
                                                   minimum_start="2026-10-12")
        self.assertEqual(bars[0].date, "2026-10-12")

    def test_bad_prices_and_empty_or_stale_data_are_not_successes(self):
        for values in [[], [bar(day="2026-10-13")], [bar(price=0)], [bar(price=float("nan"))]]:
            with self.subTest(values=values), self.assertRaises(ValueError):
                refresh.validate_fetched_bars(values, "510300", "20261012", "20261027")

    def test_sina_unadjusted_data_cannot_silently_replace_adjusted_prices(self):
        with self.assertRaisesRegex(ValueError, "raw prices"):
            refresh.fetch_symbol_from_sina("510300", "20261012", "20261027", "qfq")

    def test_yahoo_forward_adjustment_preserves_raw_turnover(self):
        result = {"timestamp": [1793059200, 1793145600], "indicators": {
            "quote": [{"open": [100, 100], "high": [100, 100], "low": [100, 100],
                       "close": [100, 100], "volume": [100, 100]}],
            "adjclose": [{"adjclose": [90, 100]}],
        }}
        bars = refresh.parse_yahoo_chart("510300", result, "qfq")
        self.assertEqual([item.close for item in bars], [90, 100])
        self.assertEqual([item.amount for item in bars], [10_000, 10_000])
        result["indicators"].pop("adjclose")
        with self.assertRaisesRegex(ValueError, "adjusted closes"):
            refresh.parse_yahoo_chart("510300", result, "qfq")

    def test_tencent_parses_only_explicit_qfq_with_real_turnover(self):
        from io import BytesIO

        row = ["2026-10-27", "3.10", "3.12", "3.15", "3.09", "123456.99", {}, "0.5", "3852.37"]
        for key in ("qfqday", "day"):
            body = json.dumps({"code": 0, "data": {"sh510300": {key: [row]}}}).encode()
            with patch.object(refresh, "urlopen", return_value=BytesIO(body)) as request:
                if key == "day":
                    with self.assertRaisesRegex(ValueError, "no explicit qfqday"):
                        refresh.fetch_tencent_qfq_page("510300", "2026-10-26", "2026-10-27")
                else:
                    [result] = refresh.fetch_tencent_qfq_page("510300", "2026-10-26", "2026-10-27")
                    self.assertEqual((result.open, result.close, result.high, result.low), (3.10, 3.12, 3.15, 3.09))
                    self.assertEqual((result.volume, result.amount), (12_345_699, 38_523_700))
                    self.assertIn("sh510300", request.call_args.args[0].full_url)

    def test_sina_identity_is_not_inferred_from_empty_or_nonidentity_factors(self):
        from io import BytesIO

        identity = {"d": "1900-01-01", "f": "1", "s": "1", "u": "0"}
        for rows, expected in [([identity], True), ([], False), ([dict(identity, u="0.12")], False)]:
            body = ("var sh510300qfq=" + json.dumps({"total": len(rows), "data": rows}) + ";/* tail */").encode()
            with patch.object(refresh, "urlopen", return_value=BytesIO(body)):
                self.assertIs(refresh.sina_has_identity_factors("510300"), expected)

    def test_tencent_unlabelled_rows_require_identity_and_traded_close_agreement(self):
        references = [bar(day=f"2026-10-{day:02}") for day in (19, 20, 21, 22, 23)]
        fresh = references + [bar()]
        raw = refresh.TencentMissingAdjustment("no qfqday")
        with patch.object(refresh, "fetch_tencent_qfq_page", side_effect=[raw, fresh]), \
                patch.object(refresh, "sina_has_identity_factors", return_value=True):
            self.assertEqual(refresh.fetch_symbol_from_tencent("510300", "20261012", "20261027", "qfq",
                                                               reference_bars=references), fresh)
        with patch.object(refresh, "fetch_tencent_qfq_page", side_effect=[raw, fresh]), \
                patch.object(refresh, "sina_has_identity_factors", return_value=True):
            with self.assertRaisesRegex(ValueError, "matching stored qfq"):
                refresh.fetch_symbol_from_tencent("510300", "20261012", "20261027", "qfq",
                                                  reference_bars=references[:4] + [bar(day="2026-10-23", price=99)])
        with patch.object(refresh, "fetch_tencent_qfq_page", side_effect=[raw]), \
                patch.object(refresh, "sina_has_identity_factors", return_value=False):
            with self.assertRaises(refresh.TencentMissingAdjustment):
                refresh.fetch_symbol_from_tencent("510300", "20261012", "20261027", "qfq", reference_bars=references)

    def test_tencent_stitches_only_overlapping_identical_adjusted_pages(self):
        old = bar(day="2026-10-12")
        overlap = bar(day="2026-10-13")
        latest = bar()
        with patch.object(refresh, "TENCENT_PAGE_SIZE", 2), \
                patch.object(refresh, "fetch_tencent_qfq_page", side_effect=[[overlap, latest], [old, overlap]]) as fetch:
            rows = refresh.fetch_symbol_from_tencent("510300", "20261012", "20261027", "qfq")
            self.assertEqual(rows, [old, overlap, latest])
            self.assertEqual(fetch.call_args.args[-1], overlap.date)
        with patch.object(refresh, "TENCENT_PAGE_SIZE", 2), \
                patch.object(refresh, "fetch_tencent_qfq_page", side_effect=[[overlap, latest], [old, bar(day=overlap.date, price=99)]]):
            with self.assertRaisesRegex(ValueError, "pages disagree"):
                refresh.fetch_symbol_from_tencent("510300", "20261012", "20261027", "qfq")

    def test_tencent_rejects_a_stale_or_wrongly_adjusted_series(self):
        with patch.object(refresh, "fetch_tencent_qfq_page", return_value=[bar(day="2026-10-13")]) as fetch:
            with self.assertRaisesRegex(ValueError, "expected trading session"):
                refresh.fetch_symbol_from_tencent("510300", "20261012", "20261027", "qfq")
            with self.assertRaisesRegex(ValueError, "only supports"):
                refresh.fetch_symbol_from_tencent("510300", "20261012", "20261027", "hfq")
            fetch.assert_called_once()

    def test_tencent_can_rescue_adjusted_history_after_existing_sources_fail(self):
        used = {}
        with patch.object(refresh, "fetch_symbol", side_effect=ConnectionError), \
                patch.object(refresh, "fetch_symbol_from_eastmoney", side_effect=ConnectionError), \
                patch.object(refresh, "fetch_symbol_from_yahoo", return_value=[bar(day="2026-10-13")]), \
                patch.object(refresh, "fetch_symbol_from_sina") as raw, \
                patch.object(refresh, "fetch_symbol_from_tencent", return_value=[bar(day="2026-10-12"), bar()]):
            self.assertEqual(refresh.fetch_symbol_with_retry("510300", "20261012", "20261027", "qfq", 0, 0,
                                                           minimum_start="2026-10-12", providers_used=used)[-1], bar())
            raw.assert_not_called()
        self.assertEqual(used["510300"], "tencent-qfq")

    def test_atomic_write_failure_does_not_damage_the_existing_file(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "bars.json"
            output.write_text('{"original":true}', encoding="utf-8")
            with self.assertRaises(ValueError):
                refresh.atomic_write_json(output, {"invalid": float("nan")})
            self.assertEqual(output.read_text(encoding="utf-8"), '{"original":true}')
            self.assertEqual(len(list(Path(directory).iterdir())), 1)

    def run_main(self, output, report, symbols):
        argv = [str(SCRIPT), "--symbols", *symbols, "--start", "20261012", "--end", "20261027",
                "--symbol-sleep", "0", "--metadata-sleep", "0", "--output", str(output), "--report", str(report)]
        with patch.object(sys, "argv", argv), patch.object(refresh, "expected_session_date", return_value="2026-10-27"), \
                patch.object(refresh, "next_session_date", return_value="2026-10-28"):
            refresh.main()

    @unittest.skipUnless(importlib.util.find_spec("exchange_calendars"), "trading calendar dependency is not installed")
    def test_year_end_close_can_write_data_with_no_forward_session(self):
        with tempfile.TemporaryDirectory() as directory:
            output, report = Path(directory) / "bars.json", Path(directory) / "report.json"
            argv = [str(SCRIPT), "--symbols", "510300", "--start", "20261230", "--end", "20261231",
                    "--output", str(output), "--report", str(report), "--symbol-sleep", "0", "--metadata-sleep", "0"]
            now = datetime(2026, 12, 31, 19, tzinfo=refresh.CHINA_TIMEZONE)
            original_expected = refresh.expected_session_date
            with patch.object(sys, "argv", argv), patch.object(refresh, "expected_session_date",
                    wraps=lambda end: original_expected(end, now)), patch.object(refresh, "fetch_symbol_with_retry",
                    return_value=[bar(day="2026-12-30"), bar(day="2026-12-31")]) as fetch:
                refresh.main()
            fetch.assert_called_once()
            payload = json.loads(output.read_text(encoding="utf-8"))
            self.assertEqual(payload["latestDate"], "2026-12-31")
            self.assertIsNone(payload["nextTradingDate"])
            self.assertEqual(json.loads(report.read_text(encoding="utf-8"))["status"], "success")

    def test_stale_refresh_fails_and_preserves_old_data_and_reports_error(self):
        with tempfile.TemporaryDirectory() as directory:
            output, report = Path(directory) / "bars.json", Path(directory) / "report.json"
            original = json.dumps(cached_payload())
            output.write_text(original, encoding="utf-8")
            with patch.object(refresh, "fetch_symbol_with_retry", return_value=[bar(day="2026-10-13")]):
                with self.assertRaises(SystemExit):
                    self.run_main(output, report, ["510300"])
            self.assertEqual(output.read_text(encoding="utf-8"), original)
            status = json.loads(report.read_text(encoding="utf-8"))
            self.assertEqual(status["status"], "failure")
            self.assertEqual(status["freshRatio"], 0)
            self.assertEqual(status["expectedLatestDate"], "2026-10-27")

    def test_one_current_symbol_cannot_hide_a_stale_majority(self):
        symbols = ["510300", "510500"]
        with tempfile.TemporaryDirectory() as directory:
            output, report = Path(directory) / "bars.json", Path(directory) / "report.json"
            original = json.dumps(cached_payload(symbols))
            output.write_text(original, encoding="utf-8")
            def provider(symbol, *args, **kwargs):
                return [bar(symbol, "2026-10-12"), bar(symbol, "2026-10-27" if symbol == "510300" else "2026-10-13")]
            with patch.object(refresh, "fetch_symbol_with_retry", side_effect=provider):
                with self.assertRaises(SystemExit):
                    self.run_main(output, report, symbols)
            self.assertEqual(output.read_text(encoding="utf-8"), original)
            self.assertEqual(json.loads(report.read_text(encoding="utf-8"))["freshRatio"], 0.5)

    def test_fresh_data_is_published_without_erasing_history_or_backdating_membership(self):
        with tempfile.TemporaryDirectory() as directory:
            output, report = Path(directory) / "bars.json", Path(directory) / "report.json"
            output.write_text(json.dumps(cached_payload()), encoding="utf-8")
            with patch.object(refresh, "fetch_symbol_with_retry", return_value=[bar(day="2026-10-12"), bar()]):
                self.run_main(output, report, ["510300"])
            payload = json.loads(output.read_text(encoding="utf-8"))
            self.assertEqual(payload["latestDate"], "2026-10-27")
            self.assertEqual(payload["succeededSymbols"], ["510300"])
            self.assertEqual(payload["universeSnapshots"], cached_payload()["universeSnapshots"])
            self.assertEqual(json.loads(report.read_text(encoding="utf-8"))["status"], "success")

    def test_zero_turnover_prefix_does_not_extend_traded_history_required_from_fallback(self):
        with tempfile.TemporaryDirectory() as directory:
            output, report = Path(directory) / "bars.json", Path(directory) / "report.json"
            previous = cached_payload()
            previous["bars"][0].update(volume=0, amount=0)
            output.write_text(json.dumps(previous), encoding="utf-8")
            with patch.object(refresh, "fetch_symbol_with_retry",
                              return_value=[bar(day="2026-10-13"), bar()]) as fallback:
                self.run_main(output, report, ["510300"])
            self.assertEqual(fallback.call_args.kwargs["minimum_start"], "2026-10-13")
            payload = json.loads(output.read_text(encoding="utf-8"))
            self.assertEqual([row["date"] for row in payload["bars"]], ["2026-10-13", "2026-10-27"])

    def test_partial_success_preserves_failed_history_without_counting_it_as_fresh(self):
        symbols = ["510300", "510500", "512100", "512880", "511880"]
        with tempfile.TemporaryDirectory() as directory:
            output, report = Path(directory) / "bars.json", Path(directory) / "report.json"
            previous = cached_payload(symbols)
            output.write_text(json.dumps(previous), encoding="utf-8")

            def provider(symbol, *args, **kwargs):
                if symbol == "511880":
                    raise ValueError("provider unavailable")
                return [bar(symbol, "2026-10-12"), bar(symbol)]

            with patch.object(refresh, "fetch_symbol_with_retry", side_effect=provider):
                self.run_main(output, report, symbols)
            payload = json.loads(output.read_text(encoding="utf-8"))
            self.assertEqual(payload["freshRatio"], 0.8)
            self.assertEqual(payload["succeededSymbols"], symbols[:-1])
            self.assertIn("511880", payload["failedSymbols"])
            self.assertEqual([item for item in payload["bars"] if item["symbol"] == "511880"],
                             [item for item in previous["bars"] if item["symbol"] == "511880"])


@unittest.skipUnless(importlib.util.find_spec("exchange_calendars"), "trading calendar dependency is not installed")
class TradingCalendarTests(unittest.TestCase):
    def test_next_refresh_session_skips_the_national_holiday(self):
        self.assertEqual(refresh.next_session_date("2026-09-30"), "2026-10-08")

    def test_last_known_session_can_publish_without_inventing_next_session(self):
        now = datetime(2026, 12, 31, 19, tzinfo=refresh.CHINA_TIMEZONE)
        self.assertEqual(refresh.expected_session_date(now=now), "2026-12-31")
        self.assertIsNone(refresh.next_session_date("2026-12-31"))

    def test_future_date_outside_verified_calendar_cannot_be_clamped_to_stale_close(self):
        from exchange_calendars.errors import DateOutOfBounds
        now = datetime(2027, 1, 4, 19, tzinfo=refresh.CHINA_TIMEZONE)
        with self.assertRaises(DateOutOfBounds):
            refresh.expected_session_date(now=now)

    def test_weekends_holidays_and_china_midnight(self):
        for now, expected in [
            (datetime(2026, 10, 27, 19, tzinfo=refresh.CHINA_TIMEZONE), "2026-10-27"),
            (datetime(2026, 10, 27, 10, tzinfo=refresh.CHINA_TIMEZONE), "2026-10-26"),
            (datetime(2026, 10, 25, 19, tzinfo=refresh.CHINA_TIMEZONE), "2026-10-23"),
            (datetime(2026, 10, 5, 19, tzinfo=refresh.CHINA_TIMEZONE), "2026-09-30"),
            (datetime(2026, 10, 27, 1, tzinfo=refresh.CHINA_TIMEZONE), "2026-10-26"),
        ]:
            with self.subTest(now=now):
                self.assertEqual(refresh.expected_session_date(now=now), expected)


if __name__ == "__main__":
    unittest.main()
