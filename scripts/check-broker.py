"""Read-only reconciliation of one private, sanitized broker statement against a ledger export."""
import argparse
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
import json
import re
from pathlib import Path

BEIJING = timezone(timedelta(hours=8))


def require(condition, message):
    if not condition:
        raise ValueError(message)


def number(value, places):
    try:
        n = Decimal(str(value))
    except InvalidOperation:
        raise ValueError("Missing or invalid number") from None
    require(n.is_finite() and 0 <= n < 10**16 and n == n.quantize(Decimal(1).scaleb(-places)),
            "Invalid number or precision")
    return n


def balances(values, places):
    require(isinstance(values, dict), "Missing balances")
    result = {}
    for code, value in values.items():
        require(re.fullmatch("[0-9]{6}", code), "Invalid symbol")
        result[code] = number(value, places)
        require(result[code] > 0, "Omit zero-balance symbols")
    return result


def fills(rows):
    require(isinstance(rows, list), "Missing fills list")
    result = {}
    for row in rows:
        key = row.get("fill_id")
        require(isinstance(key, str) and key.strip() and key not in result, "Duplicate or missing fill ID")
        side, symbol = row["kind"], row["symbol"]
        require(side in ("buy", "sell") and re.fullmatch("[0-9]{6}", symbol), "Invalid fill")
        qty, price = number(row["quantity"], 0), number(row["price"], 6)
        require(qty > 0 and price > 0, "Invalid fill size")
        result[key] = (side, symbol, qty, price, number(row["fee"], 2))
    return result


def reconcile(events, statement):
    require(isinstance(events, list) and events, "Empty ledger export")
    day = statement["business_day"]
    active = {}
    previous = None
    for row in events:
        require(row["mode"] == "manual" and row["business_day"] == day, "Account mode or date mismatch")
        occurred = datetime.fromisoformat(row["occurred_at"])
        require(occurred.tzinfo is not None and occurred.astimezone(BEIJING).date().isoformat() == day,
                "Invalid business time")
        seq = int(row["seq"])
        require(seq > 0 and (previous is None or seq == previous + 1), "Ledger sequence gap or duplicate")
        previous = seq
        if row["kind"] == "reverse":
            ref = int(row["reversal_seq"])
            require(ref == seq - 1 and ref in active, "Cross-day or invalid reversal requires manual review")
            del active[ref]
        else:
            active[seq] = row
    final = events[-1]
    require(final["kind"] == "reconcile" and occurred.astimezone(BEIJING).hour >= 15,
            "Last entry must be a post-close reconciliation")
    actual = fills([row for row in active.values() if row["kind"] in ("buy", "sell")])
    expected = fills(statement["fills"])
    missing = len(expected.keys() - actual.keys())
    extra = len(actual.keys() - expected.keys())
    changed = sum(actual[k] != expected[k] for k in actual.keys() & expected.keys())
    errors = []
    if missing or extra or changed:
        errors.append(f"fills missing={missing}, extra={extra}, mismatched={changed}")
    for field in ("cash", "equity"):
        if number(final[field], 2) != number(statement[field], 2):
            errors.append(field)
    for field, places in (("positions", 0), ("receivables", 2)):
        if balances(final[field], places) != balances(statement[field], places):
            errors.append(field)
    require(not errors, "Differences: " + "; ".join(errors))
    return {"business_day": day, "fills": len(actual), "statement_matches": True}


def unique_fields(pairs):
    fields = dict(pairs)
    require(len(fields) == len(pairs), "Duplicate JSON field")
    return fields


def read(path):
    return json.loads(path.read_text(encoding="utf-8-sig"), parse_float=Decimal, object_pairs_hook=unique_fields)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("ledger", type=Path)
    parser.add_argument("statement", type=Path)
    args = parser.parse_args()
    try:
        print(json.dumps(reconcile(read(args.ledger), read(args.statement))))
    except (ValueError, KeyError, TypeError, OSError, InvalidOperation) as exc:
        parser.error(str(exc) if type(exc) is ValueError else "Invalid or unreadable input")
