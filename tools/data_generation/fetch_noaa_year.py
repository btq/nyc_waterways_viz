#!/usr/bin/env python3
"""
Fetches annual NOAA tidal current prediction events for all active NYC stations
listed in stations_from_api.csv and saves them to currents_fact_<YEAR>.csv.

Preserves stations_dim.csv (including hand-tuned water coordinates) untouched.
Uses only the Python standard library.
"""

import argparse
import concurrent.futures
import csv
import os
import re
import time
import urllib.error
import urllib.request

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
API_STATIONS_PATH = os.path.join(SCRIPT_DIR, "stations_from_api.csv")
DIMS_PATH = os.path.join(SCRIPT_DIR, "stations_dim.csv")

HEADERS = {
    "User-Agent": "Mozilla/5.0 (compatible; nyc_waterways_viz/2.0; +https://github.com/btq/nyc_waterways_viz)",
    "Accept": "text/plain",
}


def fetch_station_year(station, year, retries=3):
    sid = station["id"]
    url = re.sub(r"year=\d{4}", f"year={year}", station["data_link"])

    last_err = None
    for attempt in range(1, retries + 1):
        try:
            req = urllib.request.Request(url, headers=HEADERS)
            with urllib.request.urlopen(req, timeout=30) as resp:
                text = resp.read().decode("utf-8", errors="replace")
            rows = []
            for line in text.splitlines():
                s = line.strip()
                if not s or s.startswith("#") or s.startswith("Date"):
                    continue
                parts = s.split()
                if len(parts) >= 4 and re.match(r"^\d{4}-\d{2}-\d{2}$", parts[0]):
                    rows.append({
                        "station_id": sid,
                        "date": parts[0],
                        "time": parts[1],
                        "event": parts[2],
                        "speed_knots": parts[3],
                    })
            return sid, rows, None
        except (urllib.error.URLError, TimeoutError, OSError) as err:
            last_err = err
            if attempt < retries:
                time.sleep(1.5 * attempt)

    return sid, [], last_err


def main():
    parser = argparse.ArgumentParser(description="Fetch a year of NOAA tidal current events for NYC stations.")
    parser.add_argument("--year", type=int, required=True, help="Target prediction year (e.g. 2027)")
    parser.add_argument("--workers", type=int, default=6, help="Parallel download threads (default: 6)")
    args = parser.parse_args()

    # Identify active stations (skip Weak and variable)
    weak_ids = set()
    if os.path.exists(DIMS_PATH):
        with open(DIMS_PATH, newline="", encoding="utf-8") as f:
            for r in csv.DictReader(f):
                if r.get("station_type", "").strip().lower() == "weak and variable":
                    weak_ids.add(r["id"].strip())

    stations = []
    with open(API_STATIONS_PATH, newline="", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            if r["id"].strip() not in weak_ids:
                stations.append(r)

    print(f"Fetching {args.year} NOAA predictions for {len(stations)} active stations...")
    t0 = time.time()
    results = {}
    errors = []

    with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as pool:
        futs = [pool.submit(fetch_station_year, st, args.year) for st in stations]
        for fut in concurrent.futures.as_completed(futs):
            sid, rows, err = fut.result()
            if err is not None:
                errors.append((sid, err))
                print(f"  ERROR {sid}: {err}")
            else:
                results[sid] = rows

    if errors:
        raise RuntimeError(f"Failed to fetch {len(errors)} station(s): {[e[0] for e in errors]}")

    out_path = os.path.join(SCRIPT_DIR, f"currents_fact_{args.year}.csv")
    total_rows = 0
    empty_stations = []
    with open(out_path, "w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=["station_id", "date", "time", "event", "speed_knots"])
        writer.writeheader()
        for st in sorted(stations, key=lambda s: s["id"]):
            sid = st["id"]
            rows = results.get(sid, [])
            if not rows:
                empty_stations.append(sid)
            writer.writerows(rows)
            total_rows += len(rows)

    print(f"Saved {total_rows:,} events across {len(stations)} stations -> {out_path} ({time.time() - t0:.1f}s)")
    if empty_stations:
        print(f"WARNING: {len(empty_stations)} stations returned 0 rows: {empty_stations}")


if __name__ == "__main__":
    main()
