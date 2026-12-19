"""Independent, all-or-nothing research history. Never edits the dynamic pool."""
import argparse
import concurrent.futures
from dataclasses import asdict
from datetime import datetime, timezone
import importlib.util
import json
from pathlib import Path
import sys

SOURCE = Path(__file__).with_name("fetch-akshare-etf.py")
spec = importlib.util.spec_from_file_location("etf_base_collector", SOURCE)
base = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = base
spec.loader.exec_module(base)
START = "2021-01-04"
PROFILES = {
    "513500": ("博时标普500ETF", "海外", "标普500"),
    "511260": ("国泰十年期国债ETF", "债券", "上证10年期国债"),
}
OPENING_HALTS = [{
    "date": "2022-03-29", "symbol": "513500", "fullDay": True,
    "source": "https://www.sse.com.cn/disclosure/fund/announcement/c/new/2022-03-18/513500_20220318_1_ZwC16pmA.pdf",
}, {
    "date": "2026-12-11", "symbol": "513500",
    "source": "https://www.sse.com.cn/disclosure/fund/announcement/c/new/2026-12-11/513500_20261211_5X6V.pdf",
}, {
    "date": "2026-12-17", "symbol": "513500",
    "source": "https://www.sse.com.cn/disclosure/dealinstruc/suspension/fund/",
}, {
    "date": "2026-12-18", "symbol": "513500",
    "source": "https://www.sse.com.cn/disclosure/fund/announcement/c/new/2026-12-18/513500_20261218_86PI.pdf",
}, {
    "date": "2026-12-01", "symbol": "513500",
    "source": "https://www.sse.com.cn/disclosure/fund/announcement/c/new/2026-12-01/513500_20261201_4FII.pdf",
}]


def validate_history(symbol, bars, sessions):
    days = [bar.date for bar in bars]
    expected = set(sessions) - {event["date"] for event in OPENING_HALTS
                                if event["symbol"] == symbol and event.get("fullDay")}
    if len(set(days)) != len(days) or days != sorted(days) or set(days) != expected:
        raise ValueError(f"{symbol} incomplete calendar coverage: missing={sorted(expected - set(days))[:12]}, "
                         f"unexpected={sorted(set(days) - expected)[:12]}")
    if any(bar.symbol != symbol or not bar.low <= min(bar.open, bar.close)
           <= max(bar.open, bar.close) <= bar.high for bar in bars):
        raise ValueError(f"{symbol} inconsistent OHLC")
    return bars


def collect(target):
    import exchange_calendars as calendars
    sessions = tuple(day.strftime("%Y-%m-%d") for day in
                     calendars.get_calendar("XSHG", start=START).sessions_in_range(START, target))
    start, end = START.replace("-", ""), target.replace("-", "")

    def fetch(symbol):
        raw = base.fetch_symbol_from_tencent(symbol, start, end, "qfq")
        return validate_history(symbol, base.validate_fetched_bars(raw, symbol, start, end), sessions)

    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as executor:
        histories = list(executor.map(fetch, PROFILES))
    return {
        "schemaVersion": 1,
        "source": "腾讯行情（明确 qfqday 前复权）",
        "generatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "startDate": START,
        "latestDate": target,
        "profiles": [dict(symbol=s, name=n, exchange="SH", category=c, trackingIndex=i, expenseRatio=0)
                     for s, (n, c, i) in PROFILES.items()],
        "bars": [asdict(bar) for bars in histories for bar in bars],
        "openingHalts": [event for event in OPENING_HALTS if START <= event["date"] <= target],
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--end", help="Optional upper bound, YYYYMMDD")
    parser.add_argument("--output", type=Path, default=Path("public/data/research-etf-bars.generated.json"))
    args = parser.parse_args()
    target = base.expected_session_date(args.end)
    payload = collect(target)
    if args.output.exists():
        previous = json.loads(args.output.read_text(encoding="utf-8"))
        if previous.get("latestDate", "") > target:
            raise ValueError("Refusing to overwrite a newer verified research dataset")
        if {k: v for k, v in previous.items() if k != "generatedAt"} == {
            k: v for k, v in payload.items() if k != "generatedAt"
        }:
            print(f"Research ETF coverage: 2/2 through {target}; unchanged")
            return
    base.atomic_write_json(args.output, payload)
    print(f"Research ETF coverage: 2/2, {START} through {target}, {len(payload['bars'])} bars")


if __name__ == "__main__":
    main()
