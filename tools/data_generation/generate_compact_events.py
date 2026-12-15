#!/usr/bin/env python3
"""
Builds compact tidal event assets for client-side cosine interpolation:
  - public/data/currents/stations.json
  - public/data/currents/events_<START>[_<END>].bin (Uint16 delta-minutes + Int16 signed speeds x 100)

Automatically combines currents_fact.csv and any currents_fact_<YEAR>.csv files found
in tools/data_generation/ (or explicit --inputs), deduplicating and sorting chronologically.
Uses only the Python standard library and runs in ~1 second.
"""

import argparse
import csv
import glob
import json
import os
import struct
from collections import defaultdict
from datetime import datetime

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
DIMS_PATH = os.path.join(SCRIPT_DIR, "stations_dim.csv")
OUTPUT_DIR = os.path.normpath(os.path.join(SCRIPT_DIR, "..", "..", "public", "data", "currents"))

SPEED_SCALE = 100


def parse_direction(dir_str):
    if isinstance(dir_str, str) and "°" in dir_str:
        return int(round(float(dir_str.split("°")[0].strip()))) % 360
    return None


def discover_fact_files():
    files = []
    base_csv = os.path.join(SCRIPT_DIR, "currents_fact.csv")
    if os.path.exists(base_csv):
        files.append(base_csv)
    for path in sorted(glob.glob(os.path.join(SCRIPT_DIR, "currents_fact_*.csv"))):
        if path not in files:
            files.append(path)
    return files


def main():
    parser = argparse.ArgumentParser(description="Pack NOAA tidal event CSVs into compact binary assets.")
    parser.add_argument("--inputs", nargs="+", default=None, help="Explicit currents_fact CSV file(s)")
    args = parser.parse_args()

    fact_files = args.inputs if args.inputs else discover_fact_files()
    if not fact_files:
        raise RuntimeError("No currents_fact*.csv files found.")

    # 1. Load station dimensions
    dims = {}
    with open(DIMS_PATH, newline="", encoding="utf-8") as f:
        for row in csv.DictReader(f):
            sid = row["id"].strip()
            dims[sid] = {
                "stationId": sid,
                "name": row["station_name"].strip(),
                "depth": row["depth"].strip(),
                "type": row["station_type"].strip(),
                "coordinates": [round(float(row["longitude"]), 5), round(float(row["latitude"]), 5)],
                "floodDir": parse_direction(row["mean_flood_dir"]),
                "ebbDir": parse_direction(row["mean_ebb_dir"]),
            }

    # 2. Load raw tidal events across all fact CSVs, deduplicating by (station_id, datetime)
    events_by_station = defaultdict(dict)
    min_dt = None
    max_dt = None

    for fact_path in fact_files:
        print(f"Reading {os.path.basename(fact_path)}...")
        with open(fact_path, newline="", encoding="utf-8") as f:
            for row in csv.DictReader(f):
                sid = row["station_id"].strip()
                if sid not in dims:
                    continue
                dt = datetime.strptime(f"{row['date'].strip()} {row['time'].strip()}", "%Y-%m-%d %H:%M")
                event_type = row["event"].strip().lower()
                raw_speed = row["speed_knots"].strip()

                if event_type == "slack" or raw_speed in ("-", ""):
                    signed_speed = 0.0
                elif event_type == "flood":
                    signed_speed = abs(float(raw_speed))
                elif event_type == "ebb":
                    signed_speed = -abs(float(raw_speed))
                else:
                    signed_speed = 0.0

                events_by_station[sid][dt] = signed_speed
                if min_dt is None or dt < min_dt:
                    min_dt = dt
                if max_dt is None or dt > max_dt:
                    max_dt = dt

    if min_dt is None:
        raise RuntimeError("No events found in input CSVs")

    epoch_dt = datetime(min_dt.year, 1, 1, 0, 0, 0)
    start_year = min_dt.year
    end_year = max_dt.year
    events_filename = f"events_{start_year}.bin" if start_year == end_year else f"events_{start_year}_{end_year}.bin"

    # 3. Pack delta-encoded Uint16 minutes and Int16 signed speeds (SoA layout)
    stations_out = []
    deltas = []
    speeds = []
    offset = 0

    for sid in sorted(dims.keys()):
        st = dims[sid]
        ev_map = events_by_station.get(sid)
        if not ev_map or st["floodDir"] is None or st["ebbDir"] is None:
            continue

        evs = sorted(ev_map.items(), key=lambda item: item[0])
        first_min = int((evs[0][0] - epoch_dt).total_seconds() // 60)
        prev_min = first_min

        for i, (dt, signed_speed) in enumerate(evs):
            cur_min = int((dt - epoch_dt).total_seconds() // 60)
            delta = 0 if i == 0 else cur_min - prev_min
            if delta < 0 or delta > 65535:
                raise ValueError(f"Delta out of Uint16 range for {sid} at {dt}: {delta}")
            scaled_speed = int(round(signed_speed * SPEED_SCALE))
            if scaled_speed < -32768 or scaled_speed > 32767:
                raise ValueError(f"Speed out of Int16 range for {sid} at {dt}: {scaled_speed}")
            deltas.append(delta)
            speeds.append(scaled_speed)
            prev_min = cur_min

        stations_out.append({
            "stationId": st["stationId"],
            "name": st["name"],
            "depth": st["depth"],
            "coordinates": st["coordinates"],
            "floodDir": st["floodDir"],
            "ebbDir": st["ebbDir"],
            "offset": offset,
            "count": len(evs),
            "firstMin": first_min,
        })
        offset += len(evs)

    os.makedirs(OUTPUT_DIR, exist_ok=True)
    bin_path = os.path.join(OUTPUT_DIR, events_filename)
    json_path = os.path.join(OUTPUT_DIR, "stations.json")

    total_events = len(deltas)
    with open(bin_path, "wb") as f:
        f.write(struct.pack(f"<{total_events}H", *deltas))
        f.write(struct.pack(f"<{total_events}h", *speeds))

    meta = {
        "version": 1,
        "epoch": epoch_dt.strftime("%Y-%m-%dT%H:%M:%S"),
        "startMin": int((min_dt - epoch_dt).total_seconds() // 60),
        "endMin": int((max_dt - epoch_dt).total_seconds() // 60),
        "speedScale": SPEED_SCALE,
        "eventsFile": events_filename,
        "totalEvents": total_events,
        "stations": stations_out,
    }
    with open(json_path, "w", encoding="utf-8") as f:
        json.dump(meta, f, separators=(",", ":"))

    print(f"Range: {min_dt} -> {max_dt}")
    print(f"Wrote {len(stations_out)} active stations -> {json_path} ({os.path.getsize(json_path):,} bytes)")
    print(f"Wrote {total_events:,} events -> {bin_path} ({os.path.getsize(bin_path):,} bytes)")


if __name__ == "__main__":
    main()
