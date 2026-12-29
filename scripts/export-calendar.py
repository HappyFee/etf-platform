"""Export an XSHG calendar candidate. It is never an authorization to publish signals."""
import argparse
import json
from pathlib import Path

import runpy


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()
    collector = runpy.run_path(str(Path(__file__).with_name("fetch-akshare-etf.py")))
    end = collector["CALENDAR_VERIFIED_THROUGH"].isoformat()
    sessions = collector["verified_sessions_in_range"]("2006-12-21", end)
    args.destination.parent.mkdir(parents=True, exist_ok=True)
    with args.destination.open("x", encoding="utf-8") as handle:
        json.dump(sessions, handle, separators=(",", ":"))
    print(f"XSHG candidate: {sessions[0]} to {sessions[-1]}, {len(sessions)} sessions; verify before use")


if __name__ == "__main__":
    main()
