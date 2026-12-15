/**
 * currents - a project to visualize tidal currents for NYC.
 *
 * Copyright (c) 2014 Brian T. Quinn
 * The MIT License - http://opensource.org/licenses/MIT
 *
 * https://github.com/btq/nyc_waterways_viz
 */
(function() {
    "use strict";

    var τ = 2 * Math.PI;
    var MAX_TASK_TIME = 40;   // yield budget during one-time weight grid build (ms)
    var MIN_SLEEP_TIME = 16;  // yield sleep (ms)
    var PARTICLE_LINE_WIDTH = 1.25;
    var MAX_ZOOM = 12;
    var IDW_NEIGHBORS = 5;
    var LAND_PENALTY = 100.0; // squared-distance penalty (~10x effective distance across land)
    var PLAYBACK_MIN_PER_SEC = 60; // 1 simulated hour per real second during timelapse

    var SPEED_UNITS = [
        { key: "kt",  label: "kt",  factor: 1.0,      decimals: 1 },
        { key: "mph", label: "mph", factor: 1.15078,  decimals: 1 },
        { key: "ms",  label: "m/s", factor: 0.514444, decimals: 2 }
    ];
    var COMPASS_DIRS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
    var MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    var DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

    // Special document elements
    var MAP_SVG_ID = "#map-svg";
    var FIELD_CANVAS_ID = "#field-canvas";
    var OVERLAY_CANVAS_ID = "#overlay-canvas";
    var FOREGROUND_SVG_ID = "#foreground";
    var DISPLAY_ID = "#display";
    var LOCATION_ID = "#location";
    var SAMPLE_LABEL_ID = "#sample-label";
    var STATUS_ID = "#status";
    var POINT_DETAILS_ID = "#point-details";
    var SHOW_LOCATION_ID = "#show-location";
    var CLEAR_POINTS_ID = "#clear-points";
    var POSITION_ID = "#position";

    // Metadata about optional overlays
    var OVERLAY_TYPES = {
        "tcspd": { min: -6, max: 6, scale: "line", precision: 1, label: "Tidal Current Speed", unit: " knots" }
    };

    // Global state
    var eventStore = null;       // Compact binary tidal event store for the full year
    var currentMinute = 0;       // Active wall-clock minute since eventStore.epochUtcMs
    var lastUiMinute = -1;       // Last integer minute rendered to HUD controls
    var isPlaying = false;       // Timelapse playback state
    var currentUnitIdx = 0;      // Index into SPEED_UNITS
    var lastInspection = null;   // Most recently inspected point/station for live updates
    var currentField = null;     // Active precomputed-weight vector field
    var globalSettings = null;
    var globalMasks = null;
    var globalTopo = null;
    var globalOverlay = null;
    var stopAnimation = null;
    var gridBuildGeneration = 0;

    // Zoom & pan state
    var currentTransform = d3.zoomIdentity;
    var zoomBehavior = null;
    var onTransformChange = null; // Animation hook called on zoom/pan

    var displayData = {
        topography: d3.select(DISPLAY_ID).attr("data-topography"),
        samples: d3.select(DISPLAY_ID).attr("data-samples"),
        type: d3.select(DISPLAY_ID).attr("data-type"),
        date: d3.select(DISPLAY_ID).attr("data-date")
    };
    var overlayType = OVERLAY_TYPES[displayData.type];

    var log = {
        debug:   function(s) { if (console && console.log) console.log(s); },
        info:    function(s) { if (console && console.info) console.info(s); },
        error:   function(e) { if (console && console.error) console.error(e.stack ? e + "\n" + e.stack : e); },
        time:    function(s) { if (console && console.time) console.time(s); },
        timeEnd: function(s) { if (console && console.timeEnd) console.timeEnd(s); }
    };

    /**
     * Parses "YYYY-MM-DD[T| ]HH:MM[:SS]" into UTC milliseconds representing wall-clock time
     * (immune to browser timezone and DST shifts).
     */
    function parseWallTimeToUtcMs(dateStr) {
        if (!dateStr) return NaN;
        var m = String(dateStr).trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/);
        if (!m) return NaN;
        return Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
    }

    /**
     * Returns current NYC local wall-clock time as UTC milliseconds for exact lookup
     * regardless of the user's browser timezone.
     */
    function getNowNycWallUtcMs() {
        var now = new Date();
        try {
            var parts = new Intl.DateTimeFormat("en-US", {
                timeZone: "America/New_York",
                year: "numeric",
                month: "2-digit",
                day: "2-digit",
                hour: "2-digit",
                minute: "2-digit",
                hourCycle: "h23"
            }).formatToParts(now);
            var map = {};
            for (var i = 0; i < parts.length; i++) {
                map[parts[i].type] = +parts[i].value;
            }
            var h = map.hour === 24 ? 0 : map.hour;
            return Date.UTC(map.year, map.month - 1, map.day, h, map.minute, 0);
        } catch (e) {
            return Date.UTC(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours(), now.getMinutes(), 0);
        }
    }

    function formatWallMinute(epochUtcMs, minute) {
        var d = new Date(epochUtcMs + Math.round(minute) * 60000);
        var dow = DAY_NAMES[d.getUTCDay()];
        var mon = MONTH_NAMES[d.getUTCMonth()];
        var da = d.getUTCDate();
        var hh24 = d.getUTCHours();
        var mm = String(d.getUTCMinutes()).padStart(2, "0");
        var ampm = hh24 >= 12 ? "PM" : "AM";
        var hh12 = hh24 % 12;
        if (hh12 === 0) hh12 = 12;
        return dow + ", " + mon + " " + da + " · " + hh12 + ":" + mm + " " + ampm;
    }

    function formatIsoDatePart(epochUtcMs, minute) {
        var d = new Date(epochUtcMs + Math.round(minute) * 60000);
        var y = d.getUTCFullYear();
        var mo = String(d.getUTCMonth() + 1).padStart(2, "0");
        var da = String(d.getUTCDate()).padStart(2, "0");
        return y + "-" + mo + "-" + da;
    }

    function getMinuteOfDay(epochUtcMs, minute) {
        var d = new Date(epochUtcMs + Math.round(minute) * 60000);
        return d.getUTCHours() * 60 + d.getUTCMinutes();
    }

    function getViewSize() {
        var width = Math.max(320, Math.floor(window.innerWidth || document.documentElement.clientWidth || 1232));
        var height = Math.max(320, Math.floor(window.innerHeight || document.documentElement.clientHeight || 2000));
        var dpr = Math.min(window.devicePixelRatio || 1, 2);
        return { width: width, height: height, dpr: dpr };
    }

    var view = getViewSize();

    function sizeLayers(v) {
        d3.select(MAP_SVG_ID).attr("width", v.width).attr("height", v.height);
        d3.select(FOREGROUND_SVG_ID).attr("width", v.width).attr("height", v.height);

        [FIELD_CANVAS_ID, OVERLAY_CANVAS_ID].forEach(function(id) {
            var canvas = d3.select(id).node();
            if (!canvas) return;
            canvas.width = Math.round(v.width * v.dpr);
            canvas.height = Math.round(v.height * v.dpr);
            var ctx = canvas.getContext("2d");
            ctx.setTransform(v.dpr, 0, 0, v.dpr, 0, 0);
        });
    }

    function asColorStyle(r, g, b, a) {
        return "rgba(" + r + ", " + g + ", " + b + ", " + a + ")";
    }

    /**
     * Builds a 16-step maritime speed palette (slate-teal -> luminous cyan -> bright white).
     */
    function buildParticleStyles(steps) {
        var stops = [
            [0.00, 95,  140, 165],
            [0.35, 130, 195, 220],
            [0.70, 185, 235, 248],
            [1.00, 245, 253, 255]
        ];
        var styles = [];
        for (var i = 0; i < steps; i++) {
            var t = i / (steps - 1);
            var s0 = stops[0], s1 = stops[stops.length - 1];
            for (var k = 0; k < stops.length - 1; k++) {
                if (t >= stops[k][0] && t <= stops[k + 1][0]) {
                    s0 = stops[k];
                    s1 = stops[k + 1];
                    break;
                }
            }
            var f = s1[0] === s0[0] ? 0 : (t - s0[0]) / (s1[0] - s0[0]);
            var r = Math.round(s0[1] + (s1[1] - s0[1]) * f);
            var g = Math.round(s0[2] + (s1[2] - s0[2]) * f);
            var b = Math.round(s0[3] + (s1[3] - s0[3]) * f);
            styles.push(asColorStyle(r, g, b, 0.92));
        }
        return styles;
    }

    function loadJson(resource) {
        return d3.json(resource).catch(function(error) {
            throw {
                error: error.status || -1,
                message: error.statusText || "Cannot load resource: " + resource,
                resource: resource
            };
        });
    }

    function loadArrayBuffer(resource) {
        return fetch(resource).then(function(resp) {
            if (!resp.ok) {
                throw { error: resp.status, message: resp.statusText || "Cannot load resource: " + resource, resource: resource };
            }
            return resp.arrayBuffer();
        });
    }

    function apply(f) {
        return function(args) {
            return f.apply(null, args);
        };
    }

    function nap(value) {
        return new Promise(function(resolve) {
            setTimeout(function() { resolve(value); }, MIN_SLEEP_TIME);
        });
    }

    var bad = false;
    function displayStatus(status, error) {
        if (error) {
            bad = true;
            d3.select(STATUS_ID).node().textContent = "⁂ " + error;
        } else if (!bad) {
            d3.select(STATUS_ID).node().textContent = "⁂ " + status;
        }
    }

    function updateDisplayMinute(minute) {
        if (!eventStore) return;
        var rounded = Math.round(minute);
        lastUiMinute = rounded;
        var displayDate = formatWallMinute(eventStore.epochUtcMs, rounded);
        var isoDate = formatIsoDatePart(eventStore.epochUtcMs, rounded);
        var mod = getMinuteOfDay(eventStore.epochUtcMs, rounded);

        d3.select(DISPLAY_ID).attr("data-date", isoDate);
        displayStatus(displayDate + " NYC");

        var dateInput = document.getElementById("date-picker");
        if (dateInput && document.activeElement !== dateInput && dateInput.value !== isoDate) {
            dateInput.value = isoDate;
        }
        var slider = document.getElementById("time-slider");
        if (slider && +slider.value !== mod) {
            slider.value = String(mod);
        }
    }

    function setPlaying(nextPlaying) {
        isPlaying = !!nextPlaying;
        var btn = document.getElementById("play-toggle");
        if (btn) {
            btn.innerHTML = isPlaying ? "&#10074;&#10074;" : "&#9654;";
            btn.classList.toggle("playing", isPlaying);
            btn.setAttribute("aria-label", isPlaying ? "Pause tidal timelapse" : "Play tidal timelapse");
        }
    }

    function clearPoints() {
        lastInspection = null;
        d3.select(FOREGROUND_SVG_ID).selectAll(".user-point").remove();
        d3.select(POINT_DETAILS_ID).node().textContent = "";
        d3.select(LOCATION_ID).node().textContent = "";
        d3.select(CLEAR_POINTS_ID).style("display", "none");
    }

    function refreshInspectionLabels() {
        var sampleOut = [0, 0, 0];
        if (lastInspection && currentField) {
            if (currentField.sample(lastInspection.wx, lastInspection.wy, sampleOut)) {
                lastInspection.u = sampleOut[0];
                lastInspection.v = sampleOut[1];
                var text = " " + formatVector(lastInspection.u, lastInspection.v);
                if (globalOverlay) {
                    text += " | " + formatOverlayValue(globalOverlay(lastInspection.wx, lastInspection.wy));
                }
                d3.select(POINT_DETAILS_ID).node().textContent = text;
            }
        }

        d3.select(FOREGROUND_SVG_ID).selectAll("g.user-point").each(function() {
            var gNode = d3.select(this);
            var wx = +this.getAttribute("data-x");
            var wy = +this.getAttribute("data-y");
            if (currentField && currentField.sample(wx, wy, sampleOut)) {
                gNode.select("text.user-point-label").text(formatVector(sampleOut[0], sampleOut[1]));
            }
        });
    }

    /**
     * Loads stations.json + events_YYYY.bin and builds a fast, zero-allocation client-side
     * cosine interpolator covering the entire year at 1-minute continuous resolution.
     */
    function loadEventStore(stationsUrl) {
        log.time("loading compact tidal events");
        var baseDir = stationsUrl.slice(0, stationsUrl.lastIndexOf("/") + 1);

        return loadJson(stationsUrl).then(function(meta) {
            return loadArrayBuffer(baseDir + meta.eventsFile).then(function(buf) {
                var total = meta.totalEvents;
                var deltas = new Uint16Array(buf, 0, total);
                var rawSpeeds = new Int16Array(buf, total * 2, total);
                var invScale = 1 / meta.speedScale;

                var eventMinutes = new Int32Array(total);
                var eventSpeeds = new Float32Array(total);
                var stations = meta.stations;
                var nStations = stations.length;

                var floodSin = new Float32Array(nStations);
                var floodCos = new Float32Array(nStations);
                var ebbSin = new Float32Array(nStations);
                var ebbCos = new Float32Array(nStations);

                for (var s = 0; s < nStations; s++) {
                    var st = stations[s];
                    var fRad = st.floodDir / 360 * τ;
                    var eRad = st.ebbDir / 360 * τ;
                    floodSin[s] = Math.sin(fRad);
                    floodCos[s] = Math.cos(fRad);
                    ebbSin[s] = Math.sin(eRad);
                    ebbCos[s] = Math.cos(eRad);

                    var off = st.offset;
                    var cnt = st.count;
                    var acc = st.firstMin;
                    for (var i = 0; i < cnt; i++) {
                        acc += deltas[off + i];
                        eventMinutes[off + i] = acc;
                        eventSpeeds[off + i] = rawSpeeds[off + i] * invScale;
                    }
                }

                var epochUtcMs = parseWallTimeToUtcMs(meta.epoch);

                /**
                 * Evaluates cosine-interpolated (u, v) in knots for all stations at wall-clock minute tMin.
                 */
                function evaluateVectors(tMin, outU, outV) {
                    for (var s = 0; s < nStations; s++) {
                        var st = stations[s];
                        var off = st.offset;
                        var cnt = st.count;
                        var end = off + cnt - 1;

                        var signedSpeed;
                        if (tMin <= eventMinutes[off]) {
                            signedSpeed = eventSpeeds[off];
                        } else if (tMin >= eventMinutes[end]) {
                            signedSpeed = eventSpeeds[end];
                        } else {
                            // Binary search for largest index lo with eventMinutes[lo] <= tMin
                            var lo = off;
                            var hi = end;
                            while (lo + 1 < hi) {
                                var mid = (lo + hi) >> 1;
                                if (eventMinutes[mid] <= tMin) {
                                    lo = mid;
                                } else {
                                    hi = mid;
                                }
                            }
                            var t1 = eventMinutes[lo];
                            var t2 = eventMinutes[hi];
                            var s1 = eventSpeeds[lo];
                            var s2 = eventSpeeds[hi];
                            if (t2 === t1) {
                                signedSpeed = s1;
                            } else {
                                var ratio = (tMin - t1) / (t2 - t1);
                                signedSpeed = (s1 - s2) * 0.5 * Math.cos(ratio * Math.PI) + (s1 + s2) * 0.5;
                            }
                        }

                        if (signedSpeed > 0) {
                            outU[s] = signedSpeed * floodSin[s];
                            outV[s] = -signedSpeed * floodCos[s];
                        } else if (signedSpeed < 0) {
                            var mag = -signedSpeed;
                            outU[s] = mag * ebbSin[s];
                            outV[s] = -mag * ebbCos[s];
                        } else {
                            outU[s] = 0;
                            outV[s] = 0;
                        }
                    }
                }

                var store = {
                    epochUtcMs: epochUtcMs,
                    startMin: meta.startMin,
                    endMin: meta.endMin,
                    stations: stations,
                    evaluateVectors: evaluateVectors
                };

                eventStore = store;

                // Sync date picker min/max bounds to the loaded dataset
                var dateInput = document.getElementById("date-picker");
                if (dateInput) {
                    dateInput.min = formatIsoDatePart(epochUtcMs, store.startMin);
                    dateInput.max = formatIsoDatePart(epochUtcMs, store.endMin);
                }

                // Determine initial minute (explicit data-date or current NYC time, clamped to dataset range)
                var initialUtcMs = displayData.date ? parseWallTimeToUtcMs(displayData.date) : getNowNycWallUtcMs();
                if (isNaN(initialUtcMs)) {
                    initialUtcMs = getNowNycWallUtcMs();
                }
                var m = Math.round((initialUtcMs - epochUtcMs) / 60000);
                currentMinute = Math.max(store.startMin, Math.min(store.endMin, m));
                updateDisplayMinute(currentMinute);

                log.timeEnd("loading compact tidal events");
                return store;
            });
        });
    }

    function setMinute(targetMinute) {
        if (!eventStore) return;
        var clamped = Math.max(eventStore.startMin, Math.min(eventStore.endMin, targetMinute));
        if (clamped === currentMinute && currentField) return;
        currentMinute = clamped;
        updateDisplayMinute(currentMinute);
        if (currentField) {
            currentField.updateAtMinute(currentMinute);
            refreshInspectionLabels();
        }
    }

    function updateTime(offsetMinutes) {
        if (!eventStore) return;
        setPlaying(false);
        setMinute(currentMinute + offsetMinutes);
    }

    function jumpToNow() {
        if (!eventStore) return;
        setPlaying(false);
        var nowUtcMs = getNowNycWallUtcMs();
        var m = Math.round((nowUtcMs - eventStore.epochUtcMs) / 60000);
        setMinute(m);
    }

    function createSettings(topo) {
        globalTopo = topo;
        var isTouch = "ontouchstart" in document.documentElement || navigator.maxTouchPoints > 0;
        var projection = createAlbersProjection(topo.bbox[0], topo.bbox[1], topo.bbox[2], topo.bbox[3], view);
        var bounds = createDisplayBounds(topo.bbox[0], topo.bbox[1], topo.bbox[2], topo.bbox[3], projection);
        var styles = buildParticleStyles(16);
        var maxIntensity = 4.0; // knots at which particle color reaches peak luminance

        var settings = {
            projection: projection,
            displayBounds: bounds,
            isTouch: isTouch,
            maxParticles: isTouch ? 3200 : 5500,
            pxPerParticle: isTouch ? 38 : 30,
            maxParticleAgeSec: 1.5,
            velocityScale: +(bounds.height / 700).toFixed(3),
            fieldMaskWidth: Math.max(4, Math.min(12, Math.round(bounds.height * 0.01))),
            gridStep: Math.max(3, Math.min(5, Math.round(bounds.height / 220))),
            animate: true,
            maxIntensity: maxIntensity,
            styles: styles,
            styleIndex: function(knots) {
                var idx = Math.floor(Math.min(knots, maxIntensity) / maxIntensity * (styles.length - 1));
                return idx < 0 ? 0 : idx;
            }
        };

        globalSettings = settings;
        return settings;
    }

    function createAlbersProjection(lng0, lat0, lng1, lat1, v) {
        var projection = d3.geoAlbers()
            .rotate([-((lng0 + lng1) / 2), 0])
            .center([0, (lat0 + lat1) / 2])
            .scale(1)
            .translate([0, 0]);

        var p0 = projection([lng0, lat0]);
        var p1 = projection([lng1, lat1]);
        var s = 1 / Math.max((p1[0] - p0[0]) / v.width, (p0[1] - p1[1]) / v.height) * 0.98;
        var t = [v.width / 2, v.height / 2];

        return projection.scale(s).translate(t);
    }

    function createDisplayBounds(lng0, lat0, lng1, lat1, projection) {
        var upperLeft = projection([lng0, lat1]).map(Math.floor);
        var lowerRight = projection([lng1, lat0]).map(Math.ceil);
        var x0 = Math.max(0, upperLeft[0]);
        var y0 = Math.max(0, upperLeft[1]);
        var x1 = Math.min(view.width - 1, lowerRight[0]);
        var y1 = Math.min(view.height - 1, lowerRight[1]);
        return {
            x: x0,
            y: y0,
            width: Math.max(1, x1 - x0 + 1),
            height: Math.max(1, y1 - y0 + 1)
        };
    }

    function init() {
        if ("ontouchstart" in document.documentElement) {
            document.addEventListener("touchstart", function() {}, { passive: true });
        } else {
            document.documentElement.className += " no-touch";
        }

        sizeLayers(view);
        clearPoints();

        // Prevent clicks/gestures on HUD panels from interacting with the map underneath
        ["#details", "#time-controls", "#zoom-controls"].forEach(function(sel) {
            var node = d3.select(sel).node();
            if (!node) return;
            node.addEventListener("click", function(e) { e.stopPropagation(); });
            node.addEventListener("dblclick", function(e) { e.stopPropagation(); });
        });

        if (overlayType) {
            d3.select(SAMPLE_LABEL_ID).attr("style", "display: inline").node().textContent = "+ " + overlayType.label;
        }

        // Restore saved speed unit preference
        try {
            var savedUnit = localStorage.getItem("nyc_currents_unit");
            if (savedUnit) {
                for (var u = 0; u < SPEED_UNITS.length; u++) {
                    if (SPEED_UNITS[u].key === savedUnit) {
                        currentUnitIdx = u;
                        break;
                    }
                }
            }
        } catch (e) {}

        var unitBtn = document.getElementById("unit-toggle");
        if (unitBtn) {
            unitBtn.textContent = SPEED_UNITS[currentUnitIdx].label;
            unitBtn.addEventListener("click", function(e) {
                e.stopPropagation();
                currentUnitIdx = (currentUnitIdx + 1) % SPEED_UNITS.length;
                unitBtn.textContent = SPEED_UNITS[currentUnitIdx].label;
                try {
                    localStorage.setItem("nyc_currents_unit", SPEED_UNITS[currentUnitIdx].key);
                } catch (err) {}
                refreshInspectionLabels();
            });
        }

        // Time control buttons & scrubber
        d3.select("#play-toggle").on("click", function() {
            if (!eventStore) return;
            setPlaying(!isPlaying);
        });
        d3.select("#time-now").on("click", jumpToNow);
        d3.select("#sub-day").on("click", function() { updateTime(-24 * 60); });
        d3.select("#add-day").on("click", function() { updateTime(24 * 60); });
        d3.select("#sub-15").on("click", function() { updateTime(-15); });
        d3.select("#add-15").on("click", function() { updateTime(15); });

        var dateInput = document.getElementById("date-picker");
        if (dateInput) {
            dateInput.addEventListener("change", function() {
                if (!eventStore || !dateInput.value) return;
                setPlaying(false);
                var dayUtcMs = parseWallTimeToUtcMs(dateInput.value + "T00:00:00");
                if (isNaN(dayUtcMs)) return;
                var mod = getMinuteOfDay(eventStore.epochUtcMs, currentMinute);
                var targetMin = Math.round((dayUtcMs - eventStore.epochUtcMs) / 60000) + mod;
                setMinute(targetMin);
            });
        }

        var slider = document.getElementById("time-slider");
        if (slider) {
            slider.addEventListener("input", function() {
                if (!eventStore) return;
                setPlaying(false);
                var currentDayStart = Math.floor(Math.round(currentMinute) / 1440) * 1440;
                setMinute(currentDayStart + (+slider.value));
            });
        }
    }

    function buildMeshes(topo, settings) {
        displayStatus("Building map...");
        var path = d3.geoPath().projection(settings.projection);
        var outerBoundary = topojson.mesh(topo, topo.objects.main, function(a, b) { return a === b; });
        var divisionBoundaries = topojson.mesh(topo, topo.objects.main, function(a, b) { return a !== b; });
        return {
            path: path,
            outerBoundary: outerBoundary,
            divisionBoundaries: divisionBoundaries
        };
    }

    function ensureZoomGroup(svgSelector) {
        var svg = d3.select(svgSelector);
        var g = svg.select("g.zoom-layer");
        if (g.empty()) {
            g = svg.append("g").attr("class", "zoom-layer");
        }
        return g;
    }

    function renderMap(mesh) {
        var mapSvg = d3.select(MAP_SVG_ID);
        mapSvg.selectAll("*").remove();
        mapSvg.attr("width", view.width).attr("height", view.height);

        var zoomLayer = mapSvg.append("g")
            .attr("class", "zoom-layer")
            .attr("transform", currentTransform.toString());

        zoomLayer.append("path").datum(mesh.outerBoundary).attr("class", "out-boundary").attr("d", mesh.path);
        zoomLayer.append("path").datum(mesh.divisionBoundaries).attr("class", "in-boundary").attr("d", mesh.path);

        ensureZoomGroup(FOREGROUND_SVG_ID).attr("transform", currentTransform.toString());
    }

    /**
     * Renders water & shore-buffer masks into a compact 1-byte/px Uint8Array at up to 2x resolution
     * so shorelines remain crisp even when deeply zoomed in.
     */
    function renderMasks(mesh, settings) {
        log.time("render masks");
        var maskScale = Math.min(2, Math.max(1, 1500 / Math.max(view.width, view.height)));
        var maskW = Math.round(view.width * maskScale);
        var maskH = Math.round(view.height * maskScale);

        var canvas = document.createElement("canvas");
        canvas.width = maskW;
        canvas.height = maskH;
        var g = canvas.getContext("2d");
        g.scale(maskScale, maskScale);

        var path = d3.geoPath().projection(settings.projection).context(g);
        path(mesh.outerBoundary);

        // Red channel = fieldMask (water + slight shoreline buffer)
        g.strokeStyle = "rgb(255, 0, 0)";
        g.lineWidth = settings.fieldMaskWidth;
        g.stroke();

        // Red + Green channel = displayMask (strictly inside water polygon)
        g.fillStyle = "rgb(255, 255, 0)";
        g.fill();

        g.strokeStyle = "rgb(255, 0, 0)";
        g.lineWidth = 0.5;
        g.stroke();

        var rgba = g.getImageData(0, 0, maskW, maskH).data;
        var flags = new Uint8Array(maskW * maskH);
        for (var i = 0, p = 0; i < flags.length; i++, p += 4) {
            var f = 0;
            if (rgba[p] > 0) f |= 1;
            if (rgba[p + 1] > 0) f |= 2;
            flags[i] = f;
        }

        log.timeEnd("render masks");

        var masks = {
            scale: maskScale,
            fieldMask: function(x, y) {
                var mx = Math.round(x * maskScale);
                var my = Math.round(y * maskScale);
                if (mx < 0 || mx >= maskW || my < 0 || my >= maskH) return false;
                return (flags[my * maskW + mx] & 1) !== 0;
            },
            displayMask: function(x, y) {
                var mx = Math.round(x * maskScale);
                var my = Math.round(y * maskScale);
                if (mx < 0 || mx >= maskW || my < 0 || my >= maskH) return false;
                return (flags[my * maskW + mx] & 2) !== 0;
            }
        };
        globalMasks = masks;
        return masks;
    }

    function render(settings, mesh) {
        return Promise.resolve(renderMap(mesh))
            .then(nap)
            .then(renderMasks.bind(null, mesh, settings));
    }

    function plotStations(store, mesh) {
        var zoomLayer = ensureZoomGroup(MAP_SVG_ID);
        zoomLayer.selectAll(".stations-layer").remove();
        var stationGroup = zoomLayer.append("g").attr("class", "stations-layer");

        var proj = globalSettings.projection;
        var r = 2.2 / Math.sqrt(currentTransform.k);
        var hitR = 9 / Math.sqrt(currentTransform.k);
        var pts = [];
        store.stations.forEach(function(st) {
            var p = proj(st.coordinates);
            if (p) {
                pts.push({ id: st.stationId, name: st.name, depth: st.depth, x: p[0], y: p[1] });
            }
        });

        var stationNodes = stationGroup.selectAll("g.station-node")
            .data(pts)
            .enter()
            .append("g")
            .attr("class", "station-node")
            .on("click", function(event, d) {
                if (event.defaultPrevented) return;
                event.stopPropagation();
                var label = d.name + (d.depth && d.depth !== "Unknown" ? " · " + d.depth : "");
                inspectWorldPoint(d.x, d.y, label);
            });

        stationNodes.append("circle")
            .attr("class", "station-hit")
            .attr("cx", function(d) { return d.x; })
            .attr("cy", function(d) { return d.y; })
            .attr("r", hitR);

        stationNodes.append("circle")
            .attr("class", "station")
            .attr("cx", function(d) { return d.x; })
            .attr("cy", function(d) { return d.y; })
            .attr("r", r);

        stationNodes.append("title")
            .text(function(d) {
                return d.name + (d.depth && d.depth !== "Unknown" ? " (" + d.depth + ")" : "");
            });
    }

    function plotCurrentPosition(projection) {
        if (navigator.geolocation && projection && !d3.select(POSITION_ID).node()) {
            navigator.geolocation.getCurrentPosition(
                function(position) {
                    var p = projection([position.coords.longitude, position.coords.latitude]);
                    if (p && 0 <= p[0] && p[0] < view.width && 0 <= p[1] && p[1] < view.height) {
                        ensureZoomGroup(MAP_SVG_ID)
                            .append("circle")
                            .attr("id", POSITION_ID.substr(1))
                            .attr("cx", p[0])
                            .attr("cy", p[1])
                            .attr("r", 5 / Math.sqrt(currentTransform.k));
                    }
                },
                log.error,
                { enableHighAccuracy: true }
            );
        }
    }

    function formatCoordinates(lng, lat) {
        return Math.abs(lat).toFixed(5) + "º " + (lat >= 0 ? "N" : "S") + ", " +
            Math.abs(lng).toFixed(5) + "º " + (lng >= 0 ? "E" : "W");
    }

    function formatVector(u, v) {
        var d = ((Math.atan2(-u, v) / τ * 360 + 180) % 360 + 360) % 360;
        var compass = COMPASS_DIRS[Math.round(d / 22.5) % 16];
        var knots = Math.sqrt(u * u + v * v);
        var unit = SPEED_UNITS[currentUnitIdx];
        var converted = knots * unit.factor;
        return d.toFixed(0) + "º " + compass + " @ " + converted.toFixed(unit.decimals) + " " + unit.label;
    }

    function formatOverlayValue(v) {
        v = Math.min(v, overlayType.max);
        v = Math.max(v, Math.min(overlayType.min, 0));
        if (overlayType.multiplier) v *= overlayType.multiplier;
        return v.toFixed(overlayType.precision) + overlayType.unit;
    }

    /**
     * Precomputes static land-aware IDW weights on a regular grid once per viewport size.
     * Any timestamp across the entire year updates the field in <1ms via updateAtMinute().
     */
    function buildFieldGrid(store, settings, masks) {
        var myGen = ++gridBuildGeneration;
        log.time("precomputing weight grid");

        return new Promise(function(resolve, reject) {
            if (!store || !store.stations || store.stations.length < IDW_NEIGHBORS) {
                return reject("Not enough active stations");
            }

            var bounds = settings.displayBounds;
            var step = settings.gridStep;
            var cols = Math.ceil(bounds.width / step) + 1;
            var rows = Math.ceil(bounds.height / step) + 1;
            var totalCells = cols * rows;

            var stations = store.stations;
            var stationCount = stations.length;
            var sxArr = new Float32Array(stationCount);
            var syArr = new Float32Array(stationCount);
            for (var s = 0; s < stationCount; s++) {
                var pt = settings.projection(stations[s].coordinates);
                sxArr[s] = pt ? pt[0] : -1e6;
                syArr[s] = pt ? pt[1] : -1e6;
            }

            // Identify water cells in fieldMask and displayMask
            var gridValid = new Uint8Array(totalCells);
            var waterCellsList = [];
            var displayCellsList = [];

            for (var gy = 0; gy < rows; gy++) {
                var wy = bounds.y + gy * step;
                var rowOffset = gy * cols;
                for (var gx = 0; gx < cols; gx++) {
                    var wx = bounds.x + gx * step;
                    if (masks.fieldMask(wx, wy)) {
                        var gi = rowOffset + gx;
                        gridValid[gi] = 1;
                        waterCellsList.push(gi);
                        if (masks.displayMask(wx, wy)) {
                            displayCellsList.push(gi);
                        }
                    }
                }
            }

            var waterCount = waterCellsList.length;
            var waterCellGridIdx = new Int32Array(waterCellsList);
            var displayWaterCells = new Int32Array(displayCellsList);
            var neighborIdx = new Uint8Array(waterCount * IDW_NEIGHBORS);
            var neighborWeight = new Float32Array(waterCount * IDW_NEIGHBORS);

            var rayStep = Math.max(3, Math.min(6, Math.round(bounds.height / 220)));
            var fieldMask = masks.fieldMask;

            function landPenalty(x0, y0, x1, y1) {
                var dx = x1 - x0;
                var dy = y1 - y0;
                var dist = Math.sqrt(dx * dx + dy * dy);
                if (dist < rayStep) return 1.0;

                var steps = Math.floor(dist / rayStep);
                var sx = dx / steps;
                var sy = dy / steps;
                var cx = x0;
                var cy = y0;
                for (var i = 1; i < steps; i++) {
                    cx += sx;
                    cy += sy;
                    if (!fieldMask(cx, cy)) {
                        return LAND_PENALTY;
                    }
                }
                return 1.0;
            }

            // Scratch top-K arrays (zero allocations in inner loop)
            var topD2 = new Float64Array(IDW_NEIGHBORS);
            var topIdx = new Int32Array(IDW_NEIGHBORS);
            var wi = 0;

            function computeCellWeights(cellIdx) {
                var gi = waterCellGridIdx[cellIdx];
                var gx = gi % cols;
                var gy = (gi - gx) / cols;
                var wx = bounds.x + gx * step;
                var wy = bounds.y + gy * step;

                for (var k = 0; k < IDW_NEIGHBORS; k++) {
                    topD2[k] = Infinity;
                    topIdx[k] = 0;
                }
                var worstSlot = 0;
                var worstD2 = Infinity;

                for (var j = 0; j < stationCount; j++) {
                    var dx = wx - sxArr[j];
                    var dy = wy - syArr[j];
                    var d2 = dx * dx + dy * dy;

                    // Exact lower-bound prune: since landPenalty >= 1, raw d2 >= worstD2 can never enter top-K
                    if (d2 >= worstD2) continue;

                    var pd2 = d2 < 1e-6 ? 0 : d2 * landPenalty(wx, wy, sxArr[j], syArr[j]);
                    if (pd2 < worstD2) {
                        topD2[worstSlot] = pd2;
                        topIdx[worstSlot] = j;

                        worstSlot = 0;
                        worstD2 = topD2[0];
                        for (var m = 1; m < IDW_NEIGHBORS; m++) {
                            if (topD2[m] > worstD2) {
                                worstD2 = topD2[m];
                                worstSlot = m;
                            }
                        }
                    }
                }

                var base = cellIdx * IDW_NEIGHBORS;
                var exactSlot = -1;
                for (var k2 = 0; k2 < IDW_NEIGHBORS; k2++) {
                    if (topD2[k2] === 0) {
                        exactSlot = k2;
                        break;
                    }
                }

                if (exactSlot >= 0) {
                    for (var k3 = 0; k3 < IDW_NEIGHBORS; k3++) {
                        neighborIdx[base + k3] = topIdx[k3];
                        neighborWeight[base + k3] = (k3 === exactSlot) ? 1.0 : 0.0;
                    }
                } else {
                    var wSum = 0;
                    for (var k4 = 0; k4 < IDW_NEIGHBORS; k4++) {
                        var w = 1.0 / topD2[k4];
                        neighborIdx[base + k4] = topIdx[k4];
                        neighborWeight[base + k4] = w;
                        wSum += w;
                    }
                    if (wSum > 0) {
                        var invSum = 1.0 / wSum;
                        for (var k5 = 0; k5 < IDW_NEIGHBORS; k5++) {
                            neighborWeight[base + k5] *= invSum;
                        }
                    }
                }
            }

            // Grid velocity buffers (raw knots)
            var gridU = new Float32Array(totalCells);
            var gridV = new Float32Array(totalCells);
            var stationU = new Float32Array(stationCount);
            var stationV = new Float32Array(stationCount);

            function updateAtMinute(tMin) {
                store.evaluateVectors(tMin, stationU, stationV);

                for (var c = 0; c < waterCount; c++) {
                    var gi = waterCellGridIdx[c];
                    var b = c * IDW_NEIGHBORS;
                    var i0 = neighborIdx[b],     i1 = neighborIdx[b + 1], i2 = neighborIdx[b + 2],
                        i3 = neighborIdx[b + 3], i4 = neighborIdx[b + 4];
                    var w0 = neighborWeight[b],     w1 = neighborWeight[b + 1], w2 = neighborWeight[b + 2],
                        w3 = neighborWeight[b + 3], w4 = neighborWeight[b + 4];

                    gridU[gi] = w0 * stationU[i0] + w1 * stationU[i1] + w2 * stationU[i2] + w3 * stationU[i3] + w4 * stationU[i4];
                    gridV[gi] = w0 * stationV[i0] + w1 * stationV[i1] + w2 * stationV[i2] + w3 * stationV[i3] + w4 * stationV[i4];
                }
            }

            /**
             * Bilinear vector field lookup in world coordinates (returns raw knots in out[0..2]).
             */
            function sample(wx, wy, out) {
                var fx = (wx - bounds.x) / step;
                var fy = (wy - bounds.y) / step;
                if (fx < 0 || fy < 0 || fx >= cols - 1 || fy >= rows - 1) {
                    return false;
                }

                var gx = fx | 0;
                var gy = fy | 0;
                var tx = fx - gx;
                var ty = fy - gy;

                var idx00 = gy * cols + gx;
                var idx10 = idx00 + 1;
                var idx01 = idx00 + cols;
                var idx11 = idx01 + 1;

                var u = 0, v = 0, wSum = 0;
                var w;
                if (gridValid[idx00]) {
                    w = (1 - tx) * (1 - ty);
                    u += gridU[idx00] * w;
                    v += gridV[idx00] * w;
                    wSum += w;
                }
                if (gridValid[idx10]) {
                    w = tx * (1 - ty);
                    u += gridU[idx10] * w;
                    v += gridV[idx10] * w;
                    wSum += w;
                }
                if (gridValid[idx01]) {
                    w = (1 - tx) * ty;
                    u += gridU[idx01] * w;
                    v += gridV[idx01] * w;
                    wSum += w;
                }
                if (gridValid[idx11]) {
                    w = tx * ty;
                    u += gridU[idx11] * w;
                    v += gridV[idx11] * w;
                    wSum += w;
                }

                if (wSum === 0) return false;
                if (wSum < 0.9999) {
                    var inv = 1.0 / wSum;
                    u *= inv;
                    v *= inv;
                }

                out[0] = u;
                out[1] = v;
                out[2] = Math.sqrt(u * u + v * v);
                return true;
            }

            (function batchBuild() {
                try {
                    if (myGen !== gridBuildGeneration) {
                        resolve(null);
                        return;
                    }
                    var start = performance.now();
                    while (wi < waterCount) {
                        computeCellWeights(wi);
                        wi++;
                        if ((wi & 255) === 0 && (performance.now() - start) > MAX_TASK_TIME) {
                            displayStatus("Preparing flow grid: " + Math.round((wi / waterCount) * 100) + "%");
                            setTimeout(batchBuild, MIN_SLEEP_TIME);
                            return;
                        }
                    }
                    if (myGen !== gridBuildGeneration) {
                        resolve(null);
                        return;
                    }

                    updateAtMinute(currentMinute);
                    updateDisplayMinute(currentMinute);
                    log.timeEnd("precomputing weight grid");

                    resolve({
                        cols: cols,
                        rows: rows,
                        step: step,
                        bounds: bounds,
                        displayWaterCells: displayWaterCells,
                        sample: sample,
                        updateAtMinute: updateAtMinute
                    });
                } catch (e) {
                    reject(e);
                }
            })();
        });
    }

    /**
     * Smooth 60 FPS requestAnimationFrame particle system with RK2 midpoint advection
     * and viewport-aware spawning during zoom & pan.
     */
    function animate(settings, field) {
        if (!field) return;
        if (stopAnimation) {
            stopAnimation();
            stopAnimation = null;
        }

        currentField = field;
        var active = true;
        var rafId = null;
        var maxParticles = settings.maxParticles;
        var activeParticleCount = maxParticles;
        var masks = globalMasks;
        var styles = settings.styles;
        var styleCount = styles.length;

        // Flat typed arrays for particles (world space)
        var px = new Float32Array(maxParticles);
        var py = new Float32Array(maxParticles);
        var age = new Float32Array(maxParticles);
        var maxAge = new Float32Array(maxParticles);

        // Per-frame screen-space draw buffers grouped by speed bucket (x0, y0, x1, y1)
        var buckets = [];
        var bucketLens = new Int32Array(styleCount);
        for (var b = 0; b < styleCount; b++) {
            buckets.push(new Float32Array(maxParticles * 4));
        }

        // Visible water cells cache (updated on zoom/pan)
        var visibleCells = field.displayWaterCells;
        var visX0 = 0, visY0 = 0, visX1 = view.width, visY1 = view.height;

        function updateVisibleRegion(reseedOffscreen) {
            var t = currentTransform;
            var inv0 = t.invert([0, 0]);
            var inv1 = t.invert([view.width, view.height]);
            visX0 = inv0[0];
            visY0 = inv0[1];
            visX1 = inv1[0];
            visY1 = inv1[1];

            var pad = field.step * 2;
            var allDisp = field.displayWaterCells;
            var cols = field.cols;
            var step = field.step;
            var bx = field.bounds.x;
            var by = field.bounds.y;

            if (t.k <= 1.01) {
                visibleCells = allDisp;
            } else {
                var filtered = [];
                for (var i = 0; i < allDisp.length; i++) {
                    var gi = allDisp[i];
                    var gx = gi % cols;
                    var gy = (gi - gx) / cols;
                    var wx = bx + gx * step;
                    var wy = by + gy * step;
                    if (wx >= visX0 - pad && wx <= visX1 + pad && wy >= visY0 - pad && wy <= visY1 + pad) {
                        filtered.push(gi);
                    }
                }
                visibleCells = new Int32Array(filtered);
            }

            if (visibleCells.length === 0) {
                activeParticleCount = 0;
                return;
            }

            // Scale particle count smoothly with visible water screen area
            var visibleScreenWaterArea = visibleCells.length * step * step * t.k * t.k;
            var target = Math.round(visibleScreenWaterArea / settings.pxPerParticle);
            activeParticleCount = Math.max(250, Math.min(maxParticles, target));

            if (reseedOffscreen) {
                for (var p = 0; p < activeParticleCount; p++) {
                    var x = px[p], y = py[p];
                    if (x < visX0 || x > visX1 || y < visY0 || y > visY1) {
                        spawnParticle(p, true);
                    }
                }
            }
        }

        function spawnParticle(idx, randomInitialAge) {
            var cells = visibleCells;
            if (cells.length === 0) return;
            var cols = field.cols;
            var step = field.step;
            var bx = field.bounds.x;
            var by = field.bounds.y;
            var wx = bx, wy = by;

            for (var tries = 0; tries < 5; tries++) {
                var gi = cells[(Math.random() * cells.length) | 0];
                var gx = gi % cols;
                var gy = (gi - gx) / cols;
                wx = bx + gx * step + (Math.random() - 0.5) * step;
                wy = by + gy * step + (Math.random() - 0.5) * step;
                if (masks.displayMask(wx, wy)) break;
            }

            px[idx] = wx;
            py[idx] = wy;
            var life = settings.maxParticleAgeSec * (0.65 + Math.random() * 0.7);
            maxAge[idx] = life;
            age[idx] = randomInitialAge ? Math.random() * life : 0;
        }

        updateVisibleRegion(false);
        for (var i = 0; i < maxParticles; i++) {
            spawnParticle(i, true);
        }

        var canvas = d3.select(FIELD_CANVAS_ID).node();
        var g = canvas.getContext("2d");
        g.clearRect(0, 0, view.width, view.height);

        onTransformChange = function(reseed) {
            g.clearRect(0, 0, view.width, view.height);
            updateVisibleRegion(reseed);
        };

        var v1 = [0, 0, 0];
        var v2 = [0, 0, 0];
        var lastTime = performance.now();

        function onVisibilityChange() {
            if (!document.hidden) {
                lastTime = performance.now();
            }
        }
        document.addEventListener("visibilitychange", onVisibilityChange);

        function stepAndDraw(now) {
            if (!active) return;
            rafId = requestAnimationFrame(stepAndDraw);

            if (document.hidden || !settings.animate) {
                lastTime = now;
                return;
            }

            var dt = Math.min((now - lastTime) / 1000, 0.05);
            lastTime = now;
            if (dt <= 0) return;

            // Smooth timelapse playback: advance simulated NYC time at 60 FPS
            if (isPlaying && eventStore && currentField) {
                currentMinute += dt * PLAYBACK_MIN_PER_SEC;
                if (currentMinute > eventStore.endMin) {
                    currentMinute = eventStore.startMin;
                }
                currentField.updateAtMinute(currentMinute);
                var roundedMin = Math.round(currentMinute);
                if (roundedMin !== lastUiMinute) {
                    updateDisplayMinute(roundedMin);
                    refreshInspectionLabels();
                }
            }

            var t = currentTransform;
            var k = t.k;
            var tx = t.x;
            var ty = t.y;
            var f = currentField;

            // Gentle speed scaling when zoomed in so high zoom stays legible and smooth
            var worldStepFactor = settings.velocityScale * dt * 26 / Math.pow(k, 0.55);

            for (var b = 0; b < styleCount; b++) {
                bucketLens[b] = 0;
            }

            for (var p = 0; p < activeParticleCount; p++) {
                age[p] += dt;
                if (age[p] > maxAge[p]) {
                    spawnParticle(p, false);
                }

                var x = px[p];
                var y = py[p];

                if (!f.sample(x, y, v1)) {
                    spawnParticle(p, false);
                    continue;
                }

                // RK2 (midpoint) integration for smooth curved streamlines
                var mx = x + 0.5 * v1[0] * worldStepFactor;
                var my = y + 0.5 * v1[1] * worldStepFactor;
                var u, v, speed;
                if (f.sample(mx, my, v2)) {
                    u = v2[0];
                    v = v2[1];
                    speed = v2[2];
                } else {
                    u = v1[0];
                    v = v1[1];
                    speed = v1[2];
                }

                var nx = x + u * worldStepFactor;
                var ny = y + v * worldStepFactor;

                var sx0 = x * k + tx;
                var sy0 = y * k + ty;
                var sx1 = nx * k + tx;
                var sy1 = ny * k + ty;

                if (
                    sx0 >= -20 && sx0 <= view.width + 20 &&
                    sy0 >= -20 && sy0 <= view.height + 20 &&
                    masks.displayMask(x, y) && masks.displayMask(nx, ny)
                ) {
                    var si = settings.styleIndex(speed);
                    var arr = buckets[si];
                    var len = bucketLens[si];
                    arr[len]     = sx0;
                    arr[len + 1] = sy0;
                    arr[len + 2] = sx1;
                    arr[len + 3] = sy1;
                    bucketLens[si] = len + 4;
                } else if (nx < visX0 - 40 || nx > visX1 + 40 || ny < visY0 - 40 || ny > visY1 + 40 || !masks.fieldMask(nx, ny)) {
                    spawnParticle(p, false);
                    continue;
                }

                px[p] = nx;
                py[p] = ny;
            }

            // Frame-rate independent trail fade (clean decay in 8-bit buffer without ghost streaks)
            var fadeAlpha = Math.pow(0.91, dt * 60);
            g.globalCompositeOperation = "destination-in";
            g.fillStyle = "rgba(0, 0, 0, " + fadeAlpha.toFixed(3) + ")";
            g.fillRect(0, 0, view.width, view.height);

            g.globalCompositeOperation = "source-over";
            g.lineWidth = PARTICLE_LINE_WIDTH;
            g.lineCap = "round";

            for (var bi = 0; bi < styleCount; bi++) {
                var bLen = bucketLens[bi];
                if (bLen === 0) continue;
                var bArr = buckets[bi];
                g.beginPath();
                g.strokeStyle = styles[bi];
                for (var idx = 0; idx < bLen; idx += 4) {
                    g.moveTo(bArr[idx], bArr[idx + 1]);
                    g.lineTo(bArr[idx + 2], bArr[idx + 3]);
                }
                g.stroke();
            }
        }

        stopAnimation = function() {
            active = false;
            onTransformChange = null;
            if (rafId !== null) {
                cancelAnimationFrame(rafId);
                rafId = null;
            }
            document.removeEventListener("visibilitychange", onVisibilityChange);
        };

        rafId = requestAnimationFrame(stepAndDraw);
    }

    function drawOverlay(store, settings, masks) {
        if (!overlayType) {
            return Promise.resolve(null);
        }
        return Promise.resolve(null);
    }

    function applyZoomTransform(t, reseed) {
        currentTransform = t;
        var tStr = t.toString();
        ensureZoomGroup(MAP_SVG_ID).attr("transform", tStr);
        ensureZoomGroup(FOREGROUND_SVG_ID).attr("transform", tStr);

        // Keep station dots and user markers crisp at all zoom levels
        var stationR = 2.2 / Math.sqrt(t.k);
        var stationHitR = 9 / Math.sqrt(t.k);
        d3.select(MAP_SVG_ID).selectAll("circle.station").attr("r", stationR);
        d3.select(MAP_SVG_ID).selectAll("circle.station-hit").attr("r", stationHitR);
        d3.select(MAP_SVG_ID).selectAll(POSITION_ID).attr("r", 5 / Math.sqrt(t.k));

        d3.select(FOREGROUND_SVG_ID).selectAll("g.user-point").attr("transform", function() {
            var wx = +this.getAttribute("data-x");
            var wy = +this.getAttribute("data-y");
            return "translate(" + wx + "," + wy + ") scale(" + (1 / t.k) + ")";
        });

        if (onTransformChange) {
            onTransformChange(reseed);
        }
    }

    function setupZoom() {
        var displaySel = d3.select(DISPLAY_ID);

        zoomBehavior = d3.zoom()
            .scaleExtent([1, MAX_ZOOM])
            .translateExtent([[0, 0], [view.width, view.height]])
            .extent([[0, 0], [view.width, view.height]])
            .filter(function(event) {
                if (event.target && event.target.closest && event.target.closest("#details, #time-controls, #zoom-controls")) {
                    return false;
                }
                return !event.ctrlKey || event.type === "wheel";
            })
            .on("zoom", function(event) {
                applyZoomTransform(event.transform, false);
            })
            .on("end", function(event) {
                applyZoomTransform(event.transform, true);
            });

        displaySel.call(zoomBehavior);

        // Compact zoom button controls
        d3.select("#zoom-in").on("click", function(event) {
            event.stopPropagation();
            displaySel.transition().duration(220).call(zoomBehavior.scaleBy, 1.6);
        });
        d3.select("#zoom-out").on("click", function(event) {
            event.stopPropagation();
            displaySel.transition().duration(220).call(zoomBehavior.scaleBy, 1 / 1.6);
        });
        d3.select("#zoom-reset").on("click", function(event) {
            event.stopPropagation();
            displaySel.transition().duration(250).call(zoomBehavior.transform, d3.zoomIdentity);
        });
    }

    function handleResize() {
        var nextView = getViewSize();
        if (nextView.width === view.width && nextView.height === view.height && nextView.dpr === view.dpr) {
            return;
        }
        if (!globalTopo || !eventStore) {
            return;
        }

        view = nextView;
        clearPoints();
        sizeLayers(view);

        // Reset zoom to fit new viewport dimensions cleanly
        currentTransform = d3.zoomIdentity;
        if (zoomBehavior) {
            zoomBehavior
                .translateExtent([[0, 0], [view.width, view.height]])
                .extent([[0, 0], [view.width, view.height]]);
            d3.select(DISPLAY_ID).call(zoomBehavior.transform, d3.zoomIdentity);
        }

        var newSettings = createSettings(globalTopo);
        var newMesh = buildMeshes(globalTopo, newSettings);
        render(newSettings, newMesh).then(function(newMasks) {
            plotStations(eventStore, newMesh);
            return Promise.all([
                drawOverlay(eventStore, newSettings, newMasks),
                buildFieldGrid(eventStore, newSettings, newMasks)
            ]);
        }).then(function(results) {
            globalOverlay = results[0];
            if (results[1]) {
                animate(newSettings, results[1]);
            }
        }).catch(report);
    }

    var inspectOut = [0, 0, 0];
    function inspectWorldPoint(wx, wy, customLabel) {
        if (!globalSettings || !currentField || !globalMasks) return;
        if (!globalMasks.fieldMask(wx, wy) || !currentField.sample(wx, wy, inspectOut)) {
            return;
        }

        var c = globalSettings.projection.invert([wx, wy]);
        var locationText = customLabel || formatCoordinates(c[0], c[1]);
        var pointDetails = formatVector(inspectOut[0], inspectOut[1]);
        if (globalOverlay) {
            pointDetails += " | " + formatOverlayValue(globalOverlay(wx, wy));
        }

        lastInspection = { wx: wx, wy: wy, u: inspectOut[0], v: inspectOut[1], label: locationText };
        d3.select(LOCATION_ID).node().textContent = locationText;
        d3.select(POINT_DETAILS_ID).node().textContent = pointDetails;
        d3.select(CLEAR_POINTS_ID).style("display", "inline-block");

        // Anchor marker in world coordinates, inverse-scaled so size stays crisp at any zoom
        var marker = ensureZoomGroup(FOREGROUND_SVG_ID)
            .append("g")
            .attr("class", "user-point")
            .attr("data-x", wx)
            .attr("data-y", wy)
            .attr("transform", "translate(" + wx + "," + wy + ") scale(" + (1 / currentTransform.k) + ")");

        marker.append("circle")
            .attr("r", 4)
            .style("fill", "none")
            .style("stroke", customLabel ? "#ff7766" : "#4df")
            .style("stroke-width", "2px");

        marker.append("text")
            .attr("class", "user-point-label")
            .attr("x", 8)
            .attr("y", 4)
            .text(pointDetails.trim())
            .style("fill", "#fff")
            .style("font-weight", "bold")
            .style("text-shadow", "0 1px 3px #000, 0 0 6px #000");
    }

    function postInit(settings, field, overlay, topo) {
        globalOverlay = overlay;
        setupZoom();

        d3.select(SHOW_LOCATION_ID).on("click", function() {
            plotCurrentPosition(globalSettings.projection);
        });

        d3.select(CLEAR_POINTS_ID).on("click", function(event) {
            event.stopPropagation();
            clearPoints();
        });

        d3.select(DISPLAY_ID).on("click", function(event) {
            if (event.defaultPrevented) return; // Ignore end of pan drag
            var sp = d3.pointer(event, this);
            var wp = currentTransform.invert(sp);
            inspectWorldPoint(wp[0], wp[1], null);
        });

        var resizeTimer = null;
        window.addEventListener("resize", function() {
            clearTimeout(resizeTimer);
            resizeTimer = setTimeout(handleResize, 250);
        });
    }

    // Consolidated startup task DAG (single fetch for topography + compact full-year tidal events)
    var topoTask         = loadJson(displayData.topography);
    var eventStoreTask   = loadEventStore(displayData.samples);
    var initTask         = Promise.all([true]).then(apply(init));
    var settingsTask     = Promise.all([topoTask, initTask]).then(apply(createSettings));
    var meshTask         = Promise.all([topoTask, settingsTask]).then(apply(buildMeshes));
    var renderTask       = Promise.all([settingsTask, meshTask]).then(apply(render));
    var plotStationsTask = Promise.all([eventStoreTask, meshTask, renderTask]).then(apply(plotStations));
    var overlayTask      = Promise.all([eventStoreTask, settingsTask, renderTask]).then(apply(drawOverlay));
    var fieldTask        = Promise.all([eventStoreTask, settingsTask, renderTask]).then(apply(buildFieldGrid));
    var animateTask      = Promise.all([settingsTask, fieldTask]).then(apply(animate));
    var postInitTask     = Promise.all([settingsTask, fieldTask, overlayTask, topoTask]).then(apply(postInit));

    Promise.all([
        topoTask,
        eventStoreTask,
        initTask,
        settingsTask,
        meshTask,
        renderTask,
        plotStationsTask,
        overlayTask,
        fieldTask,
        animateTask,
        postInitTask
    ]).catch(report);

    function report(e) { console.error(e); }

})();
