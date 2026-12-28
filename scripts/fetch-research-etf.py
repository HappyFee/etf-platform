"""Independent, all-or-nothing research history. Never edits the dynamic pool."""
import argparse
import concurrent.futures
from dataclasses import asdict
from datetime import datetime, timezone
import importlib.util
import json
from pathlib import Path
import sys
from urllib.parse import urlencode
from urllib.request import Request, urlopen
import time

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
    "date": "2026-12-14", "symbol": "513500",
    "source": "https://dataclouds.cninfo.com.cn/sjother2/fund/2026/20261213/cffb78a26dcc5e179d89f4a3a261fd4e.pdf",
}, {
    "date": "2026-12-15", "symbol": "513500",
    "source": "https://www.sse.com.cn/disclosure/fund/announcement/c/new/2026-12-15/513500_20261215_M55I.pdf",
}, {
    "date": "2026-12-16", "symbol": "513500",
    "source": "https://www.sse.com.cn/disclosure/fund/announcement/c/new/2026-12-16/513500_20261216_DJLF.pdf",
}, {
    "date": "2026-12-17", "symbol": "513500",
    "source": "https://www.sse.com.cn/disclosure/fund/announcement/c/new/2026-12-17/513500_20261217_WUQL.pdf",
}, {
    "date": "2026-12-18", "symbol": "513500",
    "source": "https://www.sse.com.cn/disclosure/fund/announcement/c/new/2026-12-18/513500_20261218_86PI.pdf",
}, {
    "date": "2026-12-01", "symbol": "513500",
    "source": "https://www.sse.com.cn/disclosure/fund/announcement/c/new/2026-12-01/513500_20261201_4FII.pdf",
}]


SSE_HALT_ENDPOINT = "https://query.sse.com.cn/sseQuery/commonSoaQuery.do"
SSE_HALT_SQL = "SSE_PL_JYTS_TFPXX_JJ"


def sse_halt_url(symbol, start, end):
    return SSE_HALT_ENDPOINT + "?" + urlencode({
        "isPagination": "true", "sqlId": SSE_HALT_SQL, "secCode": symbol,
        "stopReason": "", "order": "startStopDate|desc,secCode|asc",
        "startDate": start.replace("-", ""), "endDate": end.replace("-", ""),
        "pageHelp.pageSize": 25, "pageHelp.pageNo": 1, "pageHelp.beginPage": 1,
        "pageHelp.cacheSize": 1, "pageHelp.endPage": 1,
    })


# Individually verified live exchange records. A future halt only enters the
# history once its session is within the dataset.
OPENING_HALTS.extend({"date": day, "symbol": "513500", "source": sse_halt_url("513500", day, day)}
                     for day in ("2026-12-04", "2026-12-09", "2026-12-10", "2026-12-21",
                                 "2026-12-22", "2026-12-23", "2026-12-24", "2026-12-25"))


def parse_sse_opening_halts(payload, symbol, sessions):
    # Match the exchange's own table implementation, not subscription/redemption halts.
    if not isinstance(payload, dict) or payload.get("sqlId") != SSE_HALT_SQL or any(
        payload.get(key) for key in ("actionErrors", "fieldErrors")
    ):
        raise ValueError("Unrecognized SSE halt response")
    rows, page = payload.get("result"), payload.get("pageHelp")
    if not isinstance(rows, list) or not isinstance(page, dict) or (
        type(page.get("total")) is not int or page["total"] != len(rows)
        or page.get("pageNo") != 1 or page.get("pageCount") != (1 if rows else 0)
        or page.get("data") != rows
    ):
        raise ValueError("Incomplete SSE halt response")
    dates = {day.replace("-", ""): day for day in sessions}
    events = {}
    for row in rows:
        if not isinstance(row, dict) or row.get("secCode") != symbol:
            raise ValueError("SSE halt symbol mismatch")
        # Only positive confirmation of same-session temporary trading halt
        # spanning the scheduled opening; skip other statuses, including primary-market halts.
        if row.get("dateSource") != "2" or row.get("startStopType") != "LSTP":
            continue
        day = dates.get(row.get("startStopDate"))
        if not day or row.get("startStopDate") != row.get("endStopDate"):
            continue
        if row.get("stopTime") not in ("915", "9h", "9"):
            continue
        events[day] = {"date": day, "symbol": symbol, "source": sse_halt_url(symbol, day, day)}
    return list(events.values())


def fetch_sse_opening_halts(symbol, sessions):
    last_error = None
    for attempt in range(2):
        try:
            req = Request(sse_halt_url(symbol, sessions[0], sessions[-1]), headers={
                "Referer": "https://www.sse.com.cn/", "User-Agent": "Mozilla/5.0", "Accept": "application/json"})
            with urlopen(req, timeout=12) as response:
                return parse_sse_opening_halts(json.load(response), symbol, sessions)
        except Exception as exc:
            last_error = exc
            if attempt == 0:
                time.sleep(1)
    raise RuntimeError(f"SSE opening halt lookup failed for {symbol}: {last_error}")


def collect_opening_halts(sessions, histories, previous):
    # Preserve prior confirmed opening halts if the exchange is temporarily unavailable.
    # Do not infer a normal opening from an empty result.
    traded_days = {(b.symbol, b.date) for history in histories for b in history}
    events = {(event["symbol"], event["date"]): event for event in OPENING_HALTS
              if sessions[0] <= event["date"] <= sessions[-1]}
    for event in previous.get("openingHalts", []):
        if not isinstance(event, dict):
            raise ValueError("Invalid existing halt evidence")
        symbol, day = event.get("symbol"), event.get("date")
        if (symbol, day) in events:
            continue
        if (symbol, day) not in traded_days or event.get("fullDay"):
            raise ValueError("Existing opening halt outside verified research bars")
        if event.get("source") != sse_halt_url(symbol, day, day):
            raise ValueError("Unrecognized existing SSE halt source")
        events[(symbol, day)] = event
    window = sessions[-15:]
    statuses = {}
    for symbol in PROFILES:
        try:
            for event in fetch_sse_opening_halts(symbol, window):
                key = (symbol, event["date"])
                if key not in traded_days:
                    raise ValueError("Temporary halt has no daily bar")
                events.setdefault(key, event)
            statuses[symbol] = "checked"
        except Exception as exc:
            statuses[symbol] = "unavailable"
            base.log(f"::warning::{exc}")
    return sorted(events.values(), key=lambda event: (event["date"], event["symbol"])), {
        "from": window[0], "through": window[-1], "statusBySymbol": statuses,
        "scope": "positive opening halt records only; absence is not proof of tradability",
    }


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


def collect(target, previous=None):
    sessions = base.verified_sessions_in_range(START, target)
    start, end = START.replace("-", ""), target.replace("-", "")

    def fetch(symbol):
        raw = base.fetch_symbol_from_tencent(symbol, start, end, "qfq")
        return validate_history(symbol, base.validate_fetched_bars(raw, symbol, start, end), sessions)

    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as executor:
        histories = list(executor.map(fetch, PROFILES))
    halts, lookup = collect_opening_halts(sessions, histories, previous or {})
    return {
        "schemaVersion": 1,
        "source": "腾讯行情（明确 qfqday 前复权）",
        "generatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "startDate": START,
        "latestDate": target,
        "profiles": [dict(symbol=s, name=n, exchange="SH", category=c, trackingIndex=i, expenseRatio=0)
                     for s, (n, c, i) in PROFILES.items()],
        "bars": [asdict(bar) for bars in histories for bar in bars],
        "openingHalts": halts,
        "openingHaltLookup": lookup,
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--end", help="Optional upper bound, YYYYMMDD")
    parser.add_argument("--output", type=Path, default=Path("public/data/research-etf-bars.generated.json"))
    args = parser.parse_args()
    target = base.expected_session_date(args.end)
    previous = json.loads(args.output.read_text(encoding="utf-8")) if args.output.exists() else {}
    if previous.get("latestDate", "") > target:
        raise ValueError("Refusing to overwrite a newer verified research dataset")
    payload = collect(target, previous)
    if previous:
        if {k: v for k, v in previous.items() if k != "generatedAt"} == {
            k: v for k, v in payload.items() if k != "generatedAt"
        }:
            print(f"Research ETF coverage: 2/2 through {target}; unchanged")
            return
    base.atomic_write_json(args.output, payload)
    print(f"Research ETF coverage: 2/2, {START} through {target}, {len(payload['bars'])} bars")


if __name__ == "__main__":
    main()
