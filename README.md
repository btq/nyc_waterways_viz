# NYC Waterways Visualization

A high-performance interactive visualization of tidal currents in New York City's waterways using NOAA tidal current predictions. Built with D3, TopoJSON, HTML5 Canvas, and a compact binary data pipeline, it runs smoothly at 60 FPS on both desktop browsers and mobile phones.

![Project Status](https://img.shields.io/badge/status-active-brightgreen.svg)
![License](https://img.shields.io/badge/license-MIT-blue.svg)

## Project Overview

This visualization renders thousands of animated particles tracing the speed and direction of tidal currents across New York Harbor, the Hudson River, the East River, the Harlem River, and western Long Island Sound. Geographically-aware interpolation prevents flow data from bleeding across land masses, keeping currents aligned with channels and islands.

### Key Features

*   **Smooth 60 FPS HiDPI Animation:** `requestAnimationFrame` particle system using flat TypedArrays, RK2 (midpoint) streamline advection, frame-rate-independent trail fading, and a maritime speed color ramp.
*   **Desktop & Mobile Responsive:** Full-bleed viewport layout with HiDPI canvas scaling, compact non-overlapping corner HUD overlays, and automatic resize/orientation handling.
*   **Zoom & Pan:** `d3.zoom()` (1×–12×) with mouse wheel, click-drag, double-click, mobile pinch-zoom/pan, compact `+` / `−` / `↺` buttons, crisp non-scaling SVG shorelines, and viewport-aware particle spawning.
*   **Compact Multi-Year Binary Data:** Two full years (2026–2027, 299,328 tidal events across 53 active NOAA stations) packed into ~1.14 MB raw (~402 KB gzipped) with seamless scrubbing across New Year's Eve and zero extra fetches when changing dates.
*   **Instant Time Scrubbing & Timelapse:** Precomputed spatial IDW weights update the vector field in `< 1 ms`, enabling a continuous 24-hour slider (with `6am`/`12pm`/`6pm` ticks), a date picker, a **Now** (NYC time) button, and **Play/Pause** timelapse playback at 1 simulated hour/second.
*   **Point & Station Inspection + Units Toggle:** Tap any water point or red NOAA station marker to see live bearing, compass direction, speed, and station metadata—with a persistent **`kt` / `mph` / `m/s`** toggle that updates all labels in real time.

## Technical Architecture

### 1. Geographic Data Processing

The base map is a custom TopoJSON derived from US Census Bureau TIGER/Line Area Hydrography shapefiles, clipped to NYC Harbor (`-74.0565, 40.5440` to `-73.7800, 40.8840`) and simplified in QGIS. See [public/data/README.md](public/data/README.md) for the exact `ogr2ogr` and `topojson` commands.

### 2. NOAA Data Pipeline & Compact Binary Event Storage

Motion data is derived from NOAA's predicted tidal events (**Slack**, **Max Flood**, **Max Ebb**) across 53 active harbor stations (excluding "Weak and variable" stations from interpolation).

*   **Offline Packing (`generate_compact_events.py`):** Instead of storing pre-sampled 15-minute snapshots, the pure-Python stdlib script combines `stations_dim.csv` and all `currents_fact*.csv` files into:
    *   `public/data/currents/stations.json` (~9.6 KB): station names, depths, coordinates, mean flood/ebb directions, and binary array offsets.
    *   `public/data/currents/events_2026_2027.bin` (~1.14 MB raw / ~402 KB gzipped): little-endian Structure-of-Arrays binary containing `Uint16` delta-minutes between consecutive events followed by `Int16` signed speeds (`speed_knots × 100`, positive = flood, negative = ebb, 0 = slack).
*   **Client-Side Cosine Interpolation:** On load, the browser decodes the binary file into flat `Int32Array` / `Float32Array` buffers and evaluates any continuous NYC wall-clock timestamp (timezone- and DST-safe via UTC wall-clock minutes) using binary search + sinusoidal cosine interpolation:
    $$ v(t) = \frac{v_{start} - v_{end}}{2} \cos(\pi \cdot t_{ratio}) + \frac{v_{start} + v_{end}}{2} $$

### 3. Spatial Vector Field & Particle Animation

*   **Offline Geodesic Water-Distance Weight Grid (`generate_geodesic_weights.py`):** Instead of straight-line rays at runtime, an offline pure-Python/Pillow script rasterizes `nyc_water_topo.json` (with exact island hole punch-outs) onto a metric-square `300 × 487` grid (~78 m/px), filters out disconnected inland lakes and ponds so freshwater bodies stay calm with zero tidal flow, and runs **16-neighbor multi-source top-5 Dijkstra strictly through water**. The normalized IDW weights are quantized and packed into `public/data/currents/weights_grid.bin` (~433 KB raw / ~141 KB gzipped), eliminating corner-clipping seams around Hell Gate, Roosevelt Island, and the Battery and cutting client-side startup/resize weight computation to ~2 ms.

| 1. Tidal Mask & Stations | 2. Geodesic Water Distance | 3. Dominant-Station Zones |
| :---: | :---: | :---: |
| ![Water mask and NOAA stations](tools/data_generation/debug_viz/01_water_mask_and_stations.png) | ![Geodesic water distance from Grants Tomb](tools/data_generation/debug_viz/03_geodesic_distance_grants_tomb.png) | ![Water-only geodesic Voronoi zones](tools/data_generation/debug_viz/04_dominant_station_zones.png) |
| Connected tidal harbor (blue, 41,499 active cells) with 53 NOAA stations; 34 isolated inland lakes & ponds (orange) are excluded so they have zero tidal current. | Shortest *through-water* distance from Grants Tomb (2 km contours): distance wraps cleanly around the Battery and splits around Roosevelt Island with zero cross-Manhattan bleed. | Each water cell colored by its #1 highest-weight station by swimming distance—cleanly separating the Hudson, Harlem, East River, and both channels of Roosevelt Island. |

*   **`< 1 ms` Field Updates & Bilinear Sampling:** Changing the timestamp runs a single flat 5-neighbor multiply-add per water cell, and particles map world coordinates to the geodesic grid via a 6-term quadratic transform (accurate to `< 0.001` cells with zero trig) and **bilinear interpolation** over valid water corners, clipped by a compact up-to-2× runtime shoreline mask.
*   **RK2 Streamline Integration:** Particles evolve in world space inside flat `Float32Array` buffers using midpoint (RK2) integration and project to screen space through the active `d3.zoomTransform`, spawning strictly within visible water cells when zoomed in.

## Installation & Usage

### Prerequisites

*   Any static HTTP server (Python `http.server`, Nginx, Caddy, GitHub Pages, etc.).
*   Python 3 (only needed to serve locally or regenerate the compact binary event files).

### Running the Visualization

1.  Clone the repository:
    ```bash
    git clone https://github.com/btq/nyc_waterways_viz.git
    cd nyc_waterways_viz
    ```
2.  Start a local web server from the project root:
    ```bash
    python3 -m http.server 8000 --directory public
    ```
    *(To test on a phone over the same Wi-Fi network, add `--bind 0.0.0.0` and open `http://<your-computer-local-ip>:8000`.)*
3.  Open **http://localhost:8000** in your browser.

### Adding Future Years & Regenerating Data

*   To fetch a new year of NOAA predictions for all 53 active stations (uses only the Python standard library; preserves hand-tuned water coordinates in `stations_dim.csv`):
    ```bash
    python3 tools/data_generation/fetch_noaa_year.py --year 2028
    ```
*   To rebuild `public/data/currents/stations.json` and the combined multi-year `events_*.bin` from `tools/data_generation/stations_dim.csv` and `currents_fact*.csv`:
    ```bash
    python3 tools/data_generation/generate_compact_events.py
    ```
*   To rebuild the offline geodesic weight grid `public/data/currents/weights_grid.bin` and debug PNG visualizations in `tools/data_generation/debug_viz/` (uses Python stdlib + Pillow):
    ```bash
    python3 tools/data_generation/generate_geodesic_weights.py
    ```

## Directory Structure

*   `public/`: Static web application and runtime data assets.
    *   `index.html`: App shell, viewport configuration, and floating HUD controls.
    *   `css/styles.css`: Full-viewport responsive styles for desktop and mobile.
    *   `js/currents.js`: Compact binary event loader, precomputed IDW weight grid, 60 FPS Canvas particle engine, and `d3.zoom()` interaction.
    *   `data/`: TopoJSON harbor maps and compact current assets (`stations.json`, `events_2026_2027.bin`, `weights_grid.bin`).
*   `tools/data_generation/`: NOAA fetchers (`fetch_noaa_year.py`), station/event CSVs, `generate_compact_events.py`, and `generate_geodesic_weights.py`.

## License

This project is licensed under the MIT License - see the LICENSE file for details.

## Acknowledgments

*   **NOAA Tides & Currents** for the underlying tidal current predictions.
*   **US Census Bureau** for geographic shapefiles.
*   Inspired by the work of **Cameron Beccario** (earth.nullschool.net) and **Fernanda Viégas & Martin Wattenberg** (hint.fm/wind).
