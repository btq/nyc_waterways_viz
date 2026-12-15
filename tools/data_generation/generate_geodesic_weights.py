#!/usr/bin/env python3
"""
Offline Geodesic Water-Distance IDW Weight Generator & Visualizer for NYC Waterways.

Computes exact top-K shortest *through-water* (geodesic) distances from every water
grid cell to the 53 active NOAA current stations using 16-neighbor multi-source
Dijkstra, then packs normalized IDW weights into a compact binary grid:

  - public/data/currents/weights_grid.bin

Optionally exports crisp PNG debug / documentation visualizations using Pillow:
  - 01_water_mask_and_stations.png
  - 02_geodesic_distance_hell_gate.png
  - 03_geodesic_distance_grants_tomb.png
  - 04_dominant_station_zones.png
  - 05_sample_flow_field.png

Uses only the Python standard library + Pillow (PIL).
"""

import argparse
import heapq
import json
import math
import os
import struct
import time
from collections import deque

from PIL import Image, ImageDraw

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.normpath(os.path.join(SCRIPT_DIR, "..", ".."))
TOPO_PATH = os.path.join(REPO_ROOT, "public", "data", "nyc_water_topo.json")
STATIONS_PATH = os.path.join(REPO_ROOT, "public", "data", "currents", "stations.json")
CURRENTS_DIR = os.path.join(REPO_ROOT, "public", "data", "currents")
OUTPUT_BIN_PATH = os.path.join(CURRENTS_DIR, "weights_grid.bin")
DEFAULT_VIZ_DIR = os.path.join(SCRIPT_DIR, "debug_viz")

MAGIC = b"NYCW"
VERSION = 1
K_NEIGHBORS = 5
IDW_POWER = 2.0

# 16-neighbor offsets (8 standard + 8 knight moves) for near-isotropic geodesic distance
NEIGHBORS_16 = [
    (1, 0, 1.0, ()),
    (-1, 0, 1.0, ()),
    (0, 1, 1.0, ()),
    (0, -1, 1.0, ()),
    (1, 1, math.sqrt(2.0), ((1, 0), (0, 1))),
    (1, -1, math.sqrt(2.0), ((1, 0), (0, -1))),
    (-1, 1, math.sqrt(2.0), ((-1, 0), (0, 1))),
    (-1, -1, math.sqrt(2.0), ((-1, 0), (0, -1))),
    # Knight moves (must pass through at least one intermediate water cell to avoid jumping thin walls)
    (2, 1, math.sqrt(5.0), ((1, 0), (1, 1))),
    (2, -1, math.sqrt(5.0), ((1, 0), (1, -1))),
    (-2, 1, math.sqrt(5.0), ((-1, 0), (-1, 1))),
    (-2, -1, math.sqrt(5.0), ((-1, 0), (-1, -1))),
    (1, 2, math.sqrt(5.0), ((0, 1), (1, 1))),
    (-1, 2, math.sqrt(5.0), ((0, 1), (-1, 1))),
    (1, -2, math.sqrt(5.0), ((0, -1), (1, -1))),
    (-1, -2, math.sqrt(5.0), ((0, -1), (-1, -1))),
]


def decode_topojson_polygons(topo):
    """Decodes TopoJSON arcs and returns list of polygons: [(exterior_ring, [hole_rings...]), ...]."""
    scale = topo["transform"]["scale"]
    translate = topo["transform"]["translate"]

    decoded_arcs = []
    for arc in topo["arcs"]:
        x = y = 0
        pts = []
        for dx, dy in arc:
            x += dx
            y += dy
            pts.append((x * scale[0] + translate[0], y * scale[1] + translate[1]))
        decoded_arcs.append(pts)

    def stitch_ring(arc_indices):
        ring = []
        for idx in arc_indices:
            pts = decoded_arcs[idx] if idx >= 0 else list(reversed(decoded_arcs[~idx]))
            if ring and pts and ring[-1] == pts[0]:
                ring.extend(pts[1:])
            else:
                ring.extend(pts)
        return ring

    polygons = []
    for geom in topo["objects"]["main"]["geometries"]:
        gtype = geom["type"]
        if gtype == "Polygon":
            rings = [stitch_ring(r) for r in geom["arcs"]]
            polygons.append((rings[0], rings[1:]))
        elif gtype == "MultiPolygon":
            for poly_arcs in geom["arcs"]:
                rings = [stitch_ring(r) for r in poly_arcs]
                polygons.append((rings[0], rings[1:]))
    return polygons


def rasterize_water_mask(polygons, bbox, cols, rows):
    """
    Rasterizes water polygons with exact island hole punch-outs into a cols x rows boolean list.
    Row 0 = north (lat1), Row rows-1 = south (lat0).
    """
    lng0, lat0, lng1, lat1 = bbox
    inv_dlng = (cols - 1) / (lng1 - lng0)
    inv_dlat = (rows - 1) / (lat1 - lat0)

    def to_px(ring):
        return [((lng - lng0) * inv_dlng, (lat1 - lat) * inv_dlat) for lng, lat in ring]

    master = Image.new("L", (cols, rows), 0)
    master_px = master.load()

    for ext, holes in polygons:
        tmp = Image.new("L", (cols, rows), 0)
        draw = ImageDraw.Draw(tmp)
        ext_px = to_px(ext)
        if len(ext_px) >= 3:
            draw.polygon(ext_px, fill=255)
        for hole in holes:
            hole_px = to_px(hole)
            if len(hole_px) >= 3:
                draw.polygon(hole_px, fill=0)
        tmp_px = tmp.load()
        for y in range(rows):
            for x in range(cols):
                if tmp_px[x, y]:
                    master_px[x, y] = 255

    # Convert to flat bytearray (1 = water, 0 = land)
    raw = master.tobytes()
    return bytearray(1 if b > 0 else 0 for b in raw)


def find_connected_components(mask, cols, rows):
    """Labels 8-connected water components; returns (comp_id_list, comp_sizes_sorted)."""
    n = cols * rows
    comp = [-1] * n
    sizes = []
    cid = 0
    for idx in range(n):
        if not mask[idx] or comp[idx] != -1:
            continue
        q = deque([idx])
        comp[idx] = cid
        sz = 0
        while q:
            u = q.popleft()
            sz += 1
            ux = u % cols
            uy = u // cols
            for dx in (-1, 0, 1):
                nx = ux + dx
                if nx < 0 or nx >= cols:
                    continue
                for dy in (-1, 0, 1):
                    if dx == 0 and dy == 0:
                        continue
                    ny = uy + dy
                    if 0 <= ny < rows:
                        v = ny * cols + nx
                        if mask[v] and comp[v] == -1:
                            comp[v] = cid
                            q.append(v)
        sizes.append((sz, cid))
        cid += 1
    sizes.sort(reverse=True)
    return comp, sizes


def snap_stations_to_water(stations, bbox, cols, rows, mask, comp, main_cid):
    """Maps station (lng, lat) to nearest grid cell in the main connected water component."""
    lng0, lat0, lng1, lat1 = bbox
    inv_dlng = (cols - 1) / (lng1 - lng0)
    inv_dlat = (rows - 1) / (lat1 - lat0)

    snapped = []
    for i, st in enumerate(stations):
        lng, lat = st["coordinates"]
        gx = int(round((lng - lng0) * inv_dlng))
        gy = int(round((lat1 - lat) * inv_dlat))
        gx = max(0, min(cols - 1, gx))
        gy = max(0, min(rows - 1, gy))

        best = None
        best_d2 = 10**9
        for radius in range(0, 15):
            for dy in range(-radius, radius + 1):
                ny = gy + dy
                if ny < 0 or ny >= rows:
                    continue
                for dx in range(-radius, radius + 1):
                    if abs(dx) != radius and abs(dy) != radius:
                        continue
                    nx = gx + dx
                    if 0 <= nx < cols:
                        idx = ny * cols + nx
                        if mask[idx] and comp[idx] == main_cid:
                            d2 = dx * dx + dy * dy
                            if d2 < best_d2:
                                best_d2 = d2
                                best = (nx, ny)
            if best is not None:
                break

        if best is None:
            raise RuntimeError(f"Could not snap station {st['stationId']} ({st['name']}) to main water component!")
        snap_dist = math.sqrt(best_d2)
        if snap_dist > 0:
            print(f"  Snapped {st['stationId']} ({st['name']}): ({gx},{gy}) -> {best} (dist={snap_dist:.1f} px)")
        snapped.append((best[0], best[1], best[1] * cols + best[0]))
    return snapped


def build_water_adjacency(mask, cols, rows):
    """Precomputes valid 16-neighbor edges strictly inside water (preventing wall jumping)."""
    n = cols * rows
    adj = [None] * n
    for y in range(rows):
        row_off = y * cols
        for x in range(cols):
            u = row_off + x
            if not mask[u]:
                continue
            edges = []
            for dx, dy, cost, via in NEIGHBORS_16:
                nx = x + dx
                ny = y + dy
                if 0 <= nx < cols and 0 <= ny < rows:
                    v = ny * cols + nx
                    if not mask[v]:
                        continue
                    # For diagonals & knight moves, require ALL intermediate cells to be water
                    # so paths cannot cut across narrow land tips or piers.
                    blocked = False
                    for vx, vy in via:
                        if not mask[(y + vy) * cols + (x + vx)]:
                            blocked = True
                            break
                    if not blocked:
                        edges.append((v, cost))
            adj[u] = edges
    return adj


def multi_source_topk_dijkstra(adj, mask, cols, rows, main_cid_cells, station_cells, k=K_NEIGHBORS):
    """
    Exact multi-source top-K geodesic Dijkstra on tidal water cells.
    Pass 1 uses strict 16-neighbor water adjacency (cannot cut across land corners).
    Pass 2 propagates into any narrow 1px-diagonal tidal creek tips inside the main harbor
    so they inherit flow smoothly from the creek mouth without ever bridging islands.
    """
    n_cells = cols * rows
    settled_count = bytearray(n_cells)
    top_st = bytearray(n_cells * k)
    top_dist = [0.0] * (n_cells * k)
    settled_lists = [[] for _ in range(n_cells)]

    heap = []
    for s_idx, (_, _, cell) in enumerate(station_cells):
        heapq.heappush(heap, (0.0, cell, s_idx))

    while heap:
        d, u, s_idx = heapq.heappop(heap)
        cnt = settled_count[u]
        if cnt >= k:
            continue
        slist = settled_lists[u]
        if s_idx in slist:
            continue

        slist.append(s_idx)
        base = u * k + cnt
        top_st[base] = s_idx
        top_dist[base] = d
        settled_count[u] = cnt + 1

        edges = adj[u]
        if not edges:
            continue
        for v, cost in edges:
            if settled_count[v] < k and s_idx not in settled_lists[v]:
                heapq.heappush(heap, (d + cost, v, s_idx))

    # Pass 2: reach any narrow 1px-diagonal tidal canal tips in the main harbor component
    unsettled = {u for u in main_cid_cells if settled_count[u] < k}
    if unsettled:
        diag_cost = math.sqrt(2.0)
        heap2 = []
        # Seed from settled main-harbor cells adjacent (8-neighbor) to unsettled canal tips
        for u in unsettled:
            ux, uy = u % cols, u // cols
            for dx in (-1, 0, 1):
                nx = ux + dx
                if nx < 0 or nx >= cols:
                    continue
                for dy in (-1, 0, 1):
                    if dx == 0 and dy == 0:
                        continue
                    ny = uy + dy
                    if 0 <= ny < rows:
                        nb = ny * cols + nx
                        if mask[nb] and settled_count[nb] > 0:
                            step_c = diag_cost if (dx != 0 and dy != 0) else 1.0
                            for j in range(settled_count[nb]):
                                base_nb = nb * k + j
                                heapq.heappush(heap2, (top_dist[base_nb] + step_c, u, top_st[base_nb]))

        while heap2:
            d, u, s_idx = heapq.heappop(heap2)
            cnt = settled_count[u]
            if cnt >= k:
                continue
            slist = settled_lists[u]
            if s_idx in slist:
                continue

            slist.append(s_idx)
            base = u * k + cnt
            top_st[base] = s_idx
            top_dist[base] = d
            settled_count[u] = cnt + 1

            ux, uy = u % cols, u // cols
            for dx in (-1, 0, 1):
                nx = ux + dx
                if nx < 0 or nx >= cols:
                    continue
                for dy in (-1, 0, 1):
                    if dx == 0 and dy == 0:
                        continue
                    ny = uy + dy
                    if 0 <= ny < rows:
                        v = ny * cols + nx
                        if v in unsettled and settled_count[v] < k and s_idx not in settled_lists[v]:
                            step_c = diag_cost if (dx != 0 and dy != 0) else 1.0
                            heapq.heappush(heap2, (d + step_c, v, s_idx))

    return settled_count, top_st, top_dist


def single_source_dijkstra(adj, start_cell, n_cells):
    """Single-station geodesic distance map across all reachable water cells (for visualization)."""
    INF = 1e18
    dist = [INF] * n_cells
    dist[start_cell] = 0.0
    heap = [(0.0, start_cell)]
    while heap:
        d, u = heapq.heappop(heap)
        if d > dist[u]:
            continue
        edges = adj[u]
        if not edges:
            continue
        for v, cost in edges:
            nd = d + cost
            if nd < dist[v]:
                dist[v] = nd
                heapq.heappush(heap, (nd, v))
    return dist


def quantize_weights(dists, k=K_NEIGHBORS, power=IDW_POWER):
    """Converts top-K geodesic distances into K uint8 weights summing to exactly 255."""
    # Exact hit on a station
    for i in range(k):
        if dists[i] <= 1e-6:
            out = [0] * k
            out[i] = 255
            return out

    raw = [1.0 / (d ** power) for d in dists]
    total = sum(raw)
    if total <= 0:
        out = [0] * k
        out[0] = 255
        return out

    scaled = [w / total * 255.0 for w in raw]
    floors = [int(math.floor(x)) for x in scaled]
    rem = 255 - sum(floors)
    # Distribute remainder to entries with largest fractional parts
    fracs = sorted(range(k), key=lambda i: scaled[i] - floors[i], reverse=True)
    for i in range(rem):
        floors[fracs[i]] += 1
    return floors


def compute_final_weights(tidal_mask, cols, rows, settled_count, top_st, top_dist, k=K_NEIGHBORS):
    """
    Produces sparse tidal-water arrays (water_indices, neighbor_idx, neighbor_weight_u8).
    Disconnected inland lakes and ponds are excluded completely so they have zero tidal flow.
    """
    n = cols * rows
    water_indices = []
    neighbor_idx = bytearray()
    neighbor_wt = bytearray()

    for u in range(n):
        if not tidal_mask[u]:
            continue
        cnt = settled_count[u]
        if cnt == 0:
            continue
        water_indices.append(u)
        base = u * k
        # Normally cnt == k; pad if a tiny edge case had fewer than k
        sts = [top_st[base + min(j, cnt - 1)] for j in range(k)]
        ds = [top_dist[base + min(j, cnt - 1)] if j < cnt else 1e12 for j in range(k)]
        wts = quantize_weights(ds, k=k, power=IDW_POWER)
        neighbor_idx.extend(sts)
        neighbor_wt.extend(wts)

    return water_indices, neighbor_idx, neighbor_wt


def write_weights_binary(path, bbox, cols, rows, mask, water_indices, neighbor_idx, neighbor_wt, k=K_NEIGHBORS):
    """
    Binary format (little-endian):
      Header (32 bytes):
        4s magic "NYCW"
        B  version (1)
        B  k (5)
        H  cols
        H  rows
        H  reserved (0)
        I  waterCount
        4f bbox (lng0, lat0, lng1, lat1)
      Body:
        ceil(cols*rows / 8) bytes : packed water mask bitset (bit = 1 if cell is water, row-major)
        waterCount * k bytes      : Uint8 station indices (order matches stations.json)
        waterCount * k bytes      : Uint8 quantized weights (each row of k sums to 255)
    """
    n = cols * rows
    bitset_len = (n + 7) // 8
    bitset = bytearray(bitset_len)
    for idx in water_indices:
        bitset[idx >> 3] |= (1 << (idx & 7))

    header = struct.pack(
        "<4sBBHHHI4f",
        MAGIC, VERSION, k, cols, rows, 0, len(water_indices),
        bbox[0], bbox[1], bbox[2], bbox[3],
    )
    with open(path, "wb") as f:
        f.write(header)
        f.write(bitset)
        f.write(neighbor_idx)
        f.write(neighbor_wt)


# ---------------------------------------------------------------------------
# Visualization Helpers (pure Pillow — crisp PNGs for debugging & docs)
# ---------------------------------------------------------------------------

def viridis_rgb(t):
    """Smooth perceptual colormap (dark indigo -> teal -> emerald -> bright yellow)."""
    stops = [
        (0.00, (68, 1, 84)),
        (0.25, (59, 82, 139)),
        (0.50, (33, 145, 140)),
        (0.75, (94, 201, 98)),
        (1.00, (253, 231, 37)),
    ]
    t = max(0.0, min(1.0, t))
    for i in range(len(stops) - 1):
        t0, c0 = stops[i]
        t1, c1 = stops[i + 1]
        if t <= t1:
            f = 0.0 if t1 == t0 else (t - t0) / (t1 - t0)
            return (
                int(c0[0] + (c1[0] - c0[0]) * f),
                int(c0[1] + (c1[1] - c0[1]) * f),
                int(c0[2] + (c1[2] - c0[2]) * f),
            )
    return stops[-1][1]


def station_palette(n):
    """Generates n high-contrast distinct pastel/vivid colors using golden-angle hue spacing."""
    colors = []
    for i in range(n):
        h = (i * 0.618033988749895) % 1.0
        s = 0.68 if (i % 2 == 0) else 0.52
        v = 0.88 if (i % 3 != 0) else 0.72
        c = v * s
        x = c * (1 - abs((h * 6) % 2 - 1))
        m = v - c
        sector = int(h * 6) % 6
        rgb = [(c, x, 0), (x, c, 0), (0, c, x), (0, x, c), (x, 0, c), (c, 0, x)][sector]
        colors.append((int((rgb[0] + m) * 255), int((rgb[1] + m) * 255), int((rgb[2] + m) * 255)))
    return colors


def render_debug_visualizations(
    viz_dir, cols, rows, cell_meters, mask, comp, main_cid, adj,
    stations, station_cells, water_indices, neighbor_idx, neighbor_wt, meta
):
    os.makedirs(viz_dir, exist_ok=True)
    scale = 2  # Upscale 2x for sharp readable documentation PNGs
    w_out, h_out = cols * scale, rows * scale

    # 1. Water mask + connected components + stations
    img1 = Image.new("RGB", (cols, rows), (28, 30, 34))
    px1 = img1.load()
    for y in range(rows):
        for x in range(cols):
            idx = y * cols + x
            if mask[idx]:
                px1[x, y] = (32, 85, 115) if comp[idx] == main_cid else (180, 95, 45)
    img1 = img1.resize((w_out, h_out), Image.NEAREST)
    d1 = ImageDraw.Draw(img1)
    for i, (sx, sy, _) in enumerate(station_cells):
        cx, cy = sx * scale + 1, sy * scale + 1
        d1.ellipse((cx - 3, cy - 3, cx + 3, cy + 3), fill=(255, 75, 75), outline=(255, 255, 255))
    d1.rectangle((8, 8, 345, 46), fill=(18, 20, 24))
    d1.text((14, 12), f"Water Mask ({cols}x{rows}, {cell_meters:.0f}m/px) | {len(stations)} Stations", fill=(235, 240, 245))
    d1.text((14, 28), "Blue: tidal harbor (active) | Orange: lakes/ponds (excluded)", fill=(165, 195, 210))
    img1.save(os.path.join(viz_dir, "01_water_mask_and_stations.png"))

    # 2 & 3. Geodesic water-distance heatmaps from Hell Gate & Grants Tomb
    showcase = [
        ("NYH1924", "02_geodesic_distance_hell_gate.png", "Geodesic Water Distance from Hell Gate (NYH1924)"),
        ("ACT3656", "03_geodesic_distance_grants_tomb.png", "Geodesic Water Distance from Grants Tomb (ACT3656)"),
    ]
    for target_sid, fname, title in showcase:
        s_idx = next((i for i, st in enumerate(stations) if st["stationId"] == target_sid), None)
        if s_idx is None:
            continue
        dist = single_source_dijkstra(adj, station_cells[s_idx][2], cols * rows)
        finite = [d for d in dist if d < 1e17]
        max_d = max(finite) if finite else 1.0
        km_per_px = cell_meters / 1000.0

        img = Image.new("RGB", (cols, rows), (24, 26, 30))
        px = img.load()
        for y in range(rows):
            for x in range(cols):
                idx = y * cols + x
                if not mask[idx]:
                    continue
                d = dist[idx]
                if d >= 1e17:
                    px[x, y] = (55, 55, 62)
                    continue
                # Invert viridis so closest = bright yellow, farthest = deep indigo
                rgb = viridis_rgb(1.0 - min(1.0, d / (max_d * 0.85)))
                # Subtle 2 km iso-distance contour rings
                km = d * km_per_px
                if abs(km - round(km / 2.0) * 2.0) < km_per_px * 0.45:
                    rgb = (int(rgb[0] * 0.62), int(rgb[1] * 0.62), int(rgb[2] * 0.62))
                px[x, y] = rgb

        img = img.resize((w_out, h_out), Image.NEAREST)
        draw = ImageDraw.Draw(img)
        sx, sy, _ = station_cells[s_idx]
        cx, cy = sx * scale + 1, sy * scale + 1
        draw.ellipse((cx - 5, cy - 5, cx + 5, cy + 5), fill=(255, 50, 50), outline=(255, 255, 255), width=2)
        draw.rectangle((8, 8, 370, 46), fill=(18, 20, 24))
        draw.text((14, 12), title, fill=(240, 245, 250))
        draw.text((14, 28), f"Contours every 2 km through water (max {max_d * km_per_px:.1f} km)", fill=(185, 205, 215))
        img.save(os.path.join(viz_dir, fname))

    # 4. Dominant-station geodesic Voronoi zones (instant visual audit for land leaks)
    palette = station_palette(len(stations))
    top1_grid = [-1] * (cols * rows)
    for wi, u in enumerate(water_indices):
        top1_grid[u] = neighbor_idx[wi * K_NEIGHBORS]

    img4 = Image.new("RGB", (cols, rows), (24, 26, 30))
    px4 = img4.load()
    for y in range(rows):
        for x in range(cols):
            idx = y * cols + x
            st0 = top1_grid[idx]
            if st0 < 0:
                continue
            # Darken zone boundaries slightly so Voronoi partitions pop crisply
            is_edge = (
                (x + 1 < cols and top1_grid[idx + 1] >= 0 and top1_grid[idx + 1] != st0)
                or (y + 1 < rows and top1_grid[idx + cols] >= 0 and top1_grid[idx + cols] != st0)
            )
            c = palette[st0]
            px4[x, y] = (c[0] // 2, c[1] // 2, c[2] // 2) if is_edge else c

    img4 = img4.resize((w_out, h_out), Image.NEAREST)
    d4 = ImageDraw.Draw(img4)
    for sx, sy, _ in station_cells:
        cx, cy = sx * scale + 1, sy * scale + 1
        d4.ellipse((cx - 3, cy - 3, cx + 3, cy + 3), fill=(20, 20, 24), outline=(255, 255, 255))
    d4.rectangle((8, 8, 355, 46), fill=(18, 20, 24))
    d4.text((14, 12), "Geodesic Dominant-Station Zones (Water-Only Voronoi)", fill=(240, 245, 250))
    d4.text((14, 28), "Each color = #1 highest-weight station by swimming distance", fill=(185, 205, 215))
    img4.save(os.path.join(viz_dir, "04_dominant_station_zones.png"))

    # 5. Sample flow vector field rendered from the active events binary (peak flood/ebb check)
    events_path = os.path.join(CURRENTS_DIR, meta.get("eventsFile", "events_2026.bin"))
    if os.path.exists(events_path):
        with open(events_path, "rb") as f:
            raw_ev = f.read()
        total_ev = meta["totalEvents"]
        deltas = struct.unpack(f"<{total_ev}H", raw_ev[:total_ev * 2])
        raw_sp = struct.unpack(f"<{total_ev}h", raw_ev[total_ev * 2:total_ev * 4])
        inv_sc = 1.0 / meta["speedScale"]

        # Evaluate at 2026-06-15 12:00 (strong ebb in Hell Gate & Hudson)
        target_min = 165 * 1440 + 12 * 60
        su = [0.0] * len(stations)
        sv = [0.0] * len(stations)
        for s_i, st in enumerate(stations):
            off, cnt = st["offset"], st["count"]
            mins = []
            acc = st["firstMin"]
            for j in range(cnt):
                acc += deltas[off + j]
                mins.append(acc)
            lo, hi = 0, cnt - 1
            while lo + 1 < hi:
                mid = (lo + hi) >> 1
                if mins[mid] <= target_min:
                    lo = mid
                else:
                    hi = mid
            s1, s2 = raw_sp[off + lo] * inv_sc, raw_sp[off + hi] * inv_sc
            r = 0.0 if mins[hi] == mins[lo] else (target_min - mins[lo]) / (mins[hi] - mins[lo])
            signed = (s1 - s2) * 0.5 * math.cos(r * math.pi) + (s1 + s2) * 0.5
            ang = math.radians(st["floodDir"] if signed > 0 else st["ebbDir"])
            mag = abs(signed)
            su[s_i] = mag * math.sin(ang)
            sv[s_i] = -mag * math.cos(ang)

        u_grid = [0.0] * (cols * rows)
        v_grid = [0.0] * (cols * rows)
        for wi, u_cell in enumerate(water_indices):
            b = wi * K_NEIGHBORS
            uu = vv = 0.0
            for j in range(K_NEIGHBORS):
                w = neighbor_wt[b + j] / 255.0
                si = neighbor_idx[b + j]
                uu += w * su[si]
                vv += w * sv[si]
            u_grid[u_cell] = uu
            v_grid[u_cell] = vv

        img5 = Image.new("RGB", (cols, rows), (24, 26, 30))
        px5 = img5.load()
        for wi, u_cell in enumerate(water_indices):
            sp = math.hypot(u_grid[u_cell], v_grid[u_cell])
            t = min(1.0, sp / 3.5)
            px5[u_cell % cols, u_cell // cols] = (
                int(26 + t * 35),
                int(52 + t * 95),
                int(72 + t * 115),
            )
        img5 = img5.resize((w_out, h_out), Image.NEAREST)
        d5 = ImageDraw.Draw(img5)
        stride = 5
        for y in range(2, rows, stride):
            for x in range(2, cols, stride):
                idx = y * cols + x
                if not mask[idx]:
                    continue
                uu, vv = u_grid[idx], v_grid[idx]
                sp = math.hypot(uu, vv)
                if sp < 0.08:
                    continue
                x0, y0 = x * scale + 1, y * scale + 1
                length = min(14.0, 2.5 + sp * 3.8)
                ux, uy = uu / sp, vv / sp
                x1, y1 = x0 + ux * length, y0 + uy * length
                col = (230, 248, 255) if sp > 1.5 else (155, 215, 235)
                d5.line((x0, y0, x1, y1), fill=col, width=1)
                # Tiny arrowhead
                hx, hy = x1 - ux * 2.6, y1 - uy * 2.6
                d5.line((x1, y1, hx - uy * 1.6, hy + ux * 1.6), fill=col, width=1)
                d5.line((x1, y1, hx + uy * 1.6, hy - ux * 1.6), fill=col, width=1)
        d5.rectangle((8, 8, 365, 46), fill=(18, 20, 24))
        d5.text((14, 12), "Geodesic IDW Vector Field (2026-06-15 12:00 NYC)", fill=(240, 245, 250))
        d5.text((14, 28), "Arrows show direction & speed; zero cross-land bleed", fill=(185, 205, 215))
        img5.save(os.path.join(viz_dir, "05_sample_flow_field.png"))

    print(f"Saved debug visualizations to {viz_dir}/")


def main():
    parser = argparse.ArgumentParser(description="Generate offline geodesic water-distance IDW weights.")
    parser.add_argument("--cols", type=int, default=300, help="Grid width in pixels (default: 300, ~78m/px)")
    parser.add_argument("--viz-dir", type=str, default=DEFAULT_VIZ_DIR, help="Output directory for debug PNGs")
    parser.add_argument("--no-viz", action="store_true", help="Skip generating PNG debug visualizations")
    args = parser.parse_args()

    t0 = time.time()
    with open(TOPO_PATH, encoding="utf-8") as f:
        topo = json.load(f)
    with open(STATIONS_PATH, encoding="utf-8") as f:
        meta = json.load(f)

    bbox = topo["bbox"]
    lng0, lat0, lng1, lat1 = bbox
    stations = meta["stations"]

    # Pick rows so grid cells are physically square in meters
    mean_lat_rad = math.radians(0.5 * (lat0 + lat1))
    metric_w = (lng1 - lng0) * 111320.0 * math.cos(mean_lat_rad)
    metric_h = (lat1 - lat0) * 111320.0
    cols = args.cols
    rows = int(round(cols * (metric_h / metric_w)))
    cell_meters = metric_w / (cols - 1)
    print(f"Grid: {cols} x {rows} ({cols * rows:,} cells, {cell_meters:.1f} m/px)")

    polygons = decode_topojson_polygons(topo)
    mask = rasterize_water_mask(polygons, bbox, cols, rows)
    water_total = sum(mask)
    print(f"Rasterized {len(polygons)} water polygons -> {water_total:,} water cells ({100.0 * water_total / (cols * rows):.1f}%)")

    comp, sizes = find_connected_components(mask, cols, rows)
    main_sz, main_cid = sizes[0]
    excluded_ponds = water_total - main_sz
    print(f"Connected components: {len(sizes)} (tidal harbor: {main_sz:,} cells; excluding {len(sizes) - 1} non-tidal lakes/ponds totaling {excluded_ponds:,} cells)")

    # Keep only the connected tidal harbor component in the active flow mask
    tidal_mask = bytearray(1 if (mask[i] and comp[i] == main_cid) else 0 for i in range(cols * rows))
    main_cid_cells = [i for i in range(cols * rows) if tidal_mask[i]]

    station_cells = snap_stations_to_water(stations, bbox, cols, rows, mask, comp, main_cid)

    t1 = time.time()
    adj = build_water_adjacency(tidal_mask, cols, rows)
    settled_count, top_st, top_dist = multi_source_topk_dijkstra(
        adj, tidal_mask, cols, rows, main_cid_cells, station_cells, k=K_NEIGHBORS
    )
    print(f"16-neighbor multi-source top-{K_NEIGHBORS} Dijkstra finished in {time.time() - t1:.2f}s")

    water_indices, neighbor_idx, neighbor_wt = compute_final_weights(
        tidal_mask, cols, rows, settled_count, top_st, top_dist, k=K_NEIGHBORS
    )
    print(f"Quantized weights for {len(water_indices):,} tidal water cells (0 inland lake/pond cells)")

    write_weights_binary(OUTPUT_BIN_PATH, bbox, cols, rows, tidal_mask, water_indices, neighbor_idx, neighbor_wt, k=K_NEIGHBORS)
    bin_size = os.path.getsize(OUTPUT_BIN_PATH)
    print(f"Wrote {OUTPUT_BIN_PATH} ({bin_size:,} bytes raw)")

    if not args.no_viz:
        render_debug_visualizations(
            args.viz_dir, cols, rows, cell_meters, mask, comp, main_cid, adj,
            stations, station_cells, water_indices, neighbor_idx, neighbor_wt, meta,
        )

    print(f"Total elapsed: {time.time() - t0:.2f}s")


if __name__ == "__main__":
    main()
