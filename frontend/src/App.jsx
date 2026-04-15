import { useState, useRef, useCallback, useEffect } from "react";
import {
  MapContainer, TileLayer, GeoJSON, useMap, LayersControl,
} from "react-leaflet";
import "leaflet/dist/leaflet.css";
import L from "leaflet";

delete L.Icon.Default.prototype._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon-2x.png",
  iconUrl:       "https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon.png",
  shadowUrl:     "https://unpkg.com/leaflet@1.9.4/dist/images/marker-shadow.png",
});

const API = "http://localhost:5001";

const SEASONS = {
  winter:       ["-01-01", "-03-31"],
  summer:       ["-04-01", "-06-30"],
  monsoon:      ["-07-01", "-09-30"],
  post_monsoon: ["-10-01", "-12-31"],
  full_year:    ["-01-01", "-12-31"],
  custom:       null,
};
const SEASON_LABELS = {
  winter: "Winter (Jan-Mar)", summer: "Summer (Apr-Jun)",
  monsoon: "Monsoon (Jul-Sep)", post_monsoon: "Post-monsoon (Oct-Dec)",
  full_year: "Full Year", custom: "Custom",
};
const CURRENT_YEAR = new Date().getFullYear();
const YEARS = Array.from({ length: CURRENT_YEAR - 2018 }, (_, i) => 2019 + i);

function MapController({ flyTo }) {
  const map = useMap();
  useEffect(() => {
    if (!flyTo) return;
    if (flyTo.bounds) map.fitBounds(flyTo.bounds, { padding: [30, 30] });
    else if (flyTo.center) map.setView([flyTo.center.lat, flyTo.center.lng], flyTo.zoom || 9);
  }, [flyTo, map]);
  return null;
}

function MapClickHandler({ active, onMapClick }) {
  const map = useMap();
  useEffect(() => {
    if (!active) return;
    const h = (e) => onMapClick(e.latlng.lat, e.latlng.lng);
    map.on("click", h);
    return () => map.off("click", h);
  }, [active, map, onMapClick]);
  return null;
}

function EETileLayer({ url, opacity, zIndex = 400 }) {
  const map = useMap();
  const ref = useRef(null);
  useEffect(() => {
    if (!url || !map) return;
    const layer = L.tileLayer(url, {
      opacity, maxZoom: 20, tileSize: 256,
      attribution: "Google Earth Engine", zIndex,
    });
    layer.addTo(map);
    ref.current = layer;
    return () => { map.removeLayer(layer); };
  }, [url, map, zIndex]);
  useEffect(() => { if (ref.current) ref.current.setOpacity(opacity); }, [opacity]);
  return null;
}

function ManualPolygon({ points }) {
  const map = useMap();
  const polyRef    = useRef(null);
  const markerRefs = useRef([]);
  useEffect(() => {
    if (polyRef.current) { map.removeLayer(polyRef.current); polyRef.current = null; }
    markerRefs.current.forEach(m => map.removeLayer(m));
    markerRefs.current = [];
    points.forEach((p, i) => {
      const m = L.circleMarker([p.lat, p.lng], {
        radius: 7, fillColor: "#3b82f6", color: "#fff", weight: 2, fillOpacity: 1,
      }).addTo(map);
      m.bindTooltip(`P${i + 1}`, { permanent: true, direction: "top" });
      markerRefs.current.push(m);
    });
    if (points.length >= 3) {
      polyRef.current = L.polygon(points.map(p => [p.lat, p.lng]), {
        color: "#3b82f6", fillColor: "#3b82f6", fillOpacity: 0.12,
        weight: 2, dashArray: "6 4",
      }).addTo(map);
    }
    return () => {
      if (polyRef.current) map.removeLayer(polyRef.current);
      markerRefs.current.forEach(m => map.removeLayer(m));
    };
  }, [points, map]);
  return null;
}

// Scene Browser panel
function SceneBrowser({ aoi, onSelectScene, onClose }) {
  const [startDate, setStartDate] = useState("");
  const [endDate,   setEndDate]   = useState("");
  const [maxCloud,  setMaxCloud]  = useState(50);
  const [loading,   setLoading]   = useState(false);
  const [scenes,    setScenes]    = useState([]);
  const [error,     setError]     = useState("");
  const [activeId,  setActiveId]  = useState(null);
  const [viewMode,  setViewMode]  = useState("rgb");

  const fetchScenes = async () => {
    setLoading(true); setError(""); setScenes([]);
    try {
      const payload = { start_date: startDate, end_date: endDate, max_cloud: maxCloud };
      if (aoi.geojson) payload.geojson = aoi.geojson;
      else payload.coordinates = aoi.coordinates;
      const r = await fetch(`${API}/scenes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const d = await r.json();
      if (!r.ok) { setError(d.error); setLoading(false); return; }
      setScenes(d.scenes);
      if (d.scenes.length === 0) setError("No scenes found for this range.");
    } catch (e) { setError(e.message); }
    setLoading(false);
  };

  const pickScene = (sc) => {
    setActiveId(sc.scene_id);
    onSelectScene({
      url:  viewMode === "rgb" ? sc.rgb_url : sc.mndwi_url,
      name: `${sc.date} (cloud: ${sc.cloud_pct}%)`,
      date: sc.date,
    });
  };

  return (
    <div style={{
      position: "absolute", top: 0, right: 0, bottom: 0, width: 300,
      background: "#1f2937", borderLeft: "1px solid #374151",
      display: "flex", flexDirection: "column", zIndex: 2000,
    }}>
      <div style={{ padding: "12px 14px", borderBottom: "1px solid #374151",
        display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <div style={{ fontSize: 13, fontWeight: 600, color: "#60a5fa" }}>
          Sentinel-2 Scene Browser
        </div>
        <button onClick={onClose} style={{ background: "none", border: "none",
          color: "#9ca3af", cursor: "pointer", fontSize: 18 }}>x</button>
      </div>

      <div style={{ padding: "10px 12px", borderBottom: "1px solid #374151",
        display: "flex", flexDirection: "column", gap: 8 }}>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
          <div>
            <div style={lsm}>Start</div>
            <input type="date" value={startDate} onChange={e => setStartDate(e.target.value)} style={ism} />
          </div>
          <div>
            <div style={lsm}>End</div>
            <input type="date" value={endDate} onChange={e => setEndDate(e.target.value)} style={ism} />
          </div>
        </div>
        <div>
          <div style={lsm}>Max cloud: {maxCloud}%</div>
          <input type="range" min={0} max={100} value={maxCloud}
            onChange={e => setMaxCloud(+e.target.value)}
            style={{ width: "100%", accentColor: "#3b82f6" }} />
        </div>
        <button onClick={fetchScenes} disabled={!startDate || !endDate || loading}
          style={{ background: "#1d4ed8", color: "white", border: "none",
            borderRadius: 6, padding: 8, fontSize: 13, cursor: "pointer",
            opacity: loading ? 0.6 : 1 }}>
          {loading ? "Fetching..." : "Fetch Scenes"}
        </button>
        {error && <div style={{ fontSize: 11, color: "#f87171" }}>{error}</div>}

        {scenes.length > 0 && (
          <div style={{ display: "flex", borderRadius: 6, overflow: "hidden", border: "1px solid #374151" }}>
            {["rgb","mndwi"].map(m => (
              <button key={m} onClick={() => setViewMode(m)} style={{
                flex: 1, padding: 6, fontSize: 11, border: "none", cursor: "pointer",
                background: viewMode === m ? "#1d4ed8" : "none",
                color: viewMode === m ? "white" : "#9ca3af" }}>
                {m === "rgb" ? "True Color" : "MNDWI"}
              </button>
            ))}
          </div>
        )}
      </div>

      <div style={{ flex: 1, overflowY: "auto", padding: 8,
        display: "flex", flexDirection: "column", gap: 5 }}>
        {scenes.map(sc => (
          <button key={sc.scene_id} onClick={() => pickScene(sc)} style={{
            background: activeId === sc.scene_id ? "#1e3a5f" : "#111827",
            border: `1px solid ${activeId === sc.scene_id ? "#3b82f6" : "#374151"}`,
            borderRadius: 7, padding: "9px 10px", cursor: "pointer",
            display: "flex", justifyContent: "space-between", alignItems: "center",
          }}>
            <div style={{ textAlign: "left" }}>
              <div style={{ fontSize: 12, fontWeight: 600, color: "#e5e7eb" }}>{sc.date}</div>
              <div style={{ fontSize: 10, color: "#6b7280", marginTop: 2 }}>
                {sc.scene_id.slice(-18)}
              </div>
            </div>
            <div style={{
              fontSize: 11, fontWeight: 600, padding: "2px 8px", borderRadius: 10,
              background: sc.cloud_pct < 10 ? "#064e3b" : sc.cloud_pct < 30 ? "#1c3a1c" : "#450a0a",
              color:      sc.cloud_pct < 10 ? "#6ee7b7" : sc.cloud_pct < 30 ? "#86efac" : "#fca5a5",
            }}>
              {sc.cloud_pct}% cloud
            </div>
          </button>
        ))}
        {!loading && scenes.length === 0 && !error && (
          <div style={{ fontSize: 11, color: "#4b5563", padding: 10, textAlign: "center", lineHeight: 1.6 }}>
            Select a date range and click Fetch Scenes to browse individual Sentinel-2 acquisitions for your AOI
          </div>
        )}
      </div>
    </div>
  );
}

// Layer row with opacity slider
function LayerRow({ layer, onToggle, onOpacity }) {
  const [open, setOpen] = useState(false);
  return (
    <div style={{ marginBottom: 5 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <input type="checkbox" checked={layer.visible} onChange={onToggle} />
        {layer.color && <span style={{ width: 10, height: 10, borderRadius: 2,
          background: layer.color, display: "inline-block", flexShrink: 0 }} />}
        <span style={{ fontSize: 12, color: "#d1d5db", flex: 1 }}>{layer.name}</span>
        <button onClick={() => setOpen(o => !o)} style={{
          background: "none", border: "none", color: "#6b7280",
          cursor: "pointer", fontSize: 10 }}>{open ? "hide" : "opacity"}</button>
      </div>
      {open && (
        <div style={{ paddingLeft: 22, marginTop: 4, display: "flex", alignItems: "center", gap: 6 }}>
          <span style={{ fontSize: 10, color: "#6b7280", width: 34 }}>
            {Math.round(layer.opacity * 100)}%
          </span>
          <input type="range" min={0} max={1} step={0.05} value={layer.opacity}
            onChange={e => onOpacity(+e.target.value)}
            style={{ flex: 1, accentColor: "#3b82f6" }} />
        </div>
      )}
    </div>
  );
}

// Main App
export default function App() {
  const [aoiMode,       setAoiMode]       = useState("place");
  const [placeInput,    setPlaceInput]    = useState("");
  const [placeResult,   setPlaceResult]   = useState(null);
  const [searchGeojson, setSearchGeojson] = useState(null);
  const [searchLayer,   setSearchLayer]   = useState(null);
  const [manualPts,     setManualPts]     = useState([]);
  const [manualLat,     setManualLat]     = useState("");
  const [manualLng,     setManualLng]     = useState("");

  const [yearStart,  setYearStart]  = useState(CURRENT_YEAR);
  const [yearEnd,    setYearEnd]    = useState(CURRENT_YEAR);
  const [multiYear,  setMultiYear]  = useState(false);
  const [season,     setSeason]     = useState("monsoon");
  const [startDate,  setStartDate]  = useState("");
  const [endDate,    setEndDate]    = useState("");

  const [indexMode,     setIndexMode]     = useState("mndwi");
  const [threshMode,    setThreshMode]    = useState("otsu");
  const [minAreaPx,     setMinAreaPx]     = useState(9);
  const [aMax,          setAMax]          = useState(500000);

  const [running,    setRunning]    = useState(false);
  const [statusMsg,  setStatusMsg]  = useState("Define an AOI to get started...");
  const [statusType, setStatusType] = useState("idle");

  const [result,     setResult]     = useState(null);
  const [layers,     setLayers]     = useState([]);
  const [flyTo,      setFlyTo]      = useState(null);
  const [aoiGeojson, setAoiGeojson] = useState(null);

  const [showScenes, setShowScenes] = useState(false);
  const [sceneLayer, setSceneLayer] = useState(null);

  const searchPlace = async () => {
    const q = placeInput.trim();
    if (!q) return;
    setPlaceResult({ ok: "loading", msg: "Searching..." });
    try {
      const r = await fetch(`${API}/geocode`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ place: q }),
      });
      const d = await r.json();
      if (!r.ok) { setPlaceResult({ ok: false, msg: d.error }); return; }
      setSearchGeojson(d.geojson); setSearchLayer(d.geojson);
      setFlyTo({ bounds: d.bounds });
      setPlaceResult({
        ok: true, bbox: d.bbox_polygon,
        msg: d.bbox_polygon ? `Bounding box: ${d.display_name}` : `Found: ${d.display_name}`,
      });
    } catch (e) { setPlaceResult({ ok: false, msg: e.message }); }
  };

  const addPt = useCallback((lat, lng) => {
    setManualPts(prev => [...prev, {
      lat: +parseFloat(lat).toFixed(6), lng: +parseFloat(lng).toFixed(6),
    }]);
  }, []);

  const addManual = () => {
    const lat = parseFloat(manualLat), lng = parseFloat(manualLng);
    if (isNaN(lat) || isNaN(lng)) { alert("Enter valid lat/lng"); return; }
    addPt(lat, lng); setManualLat(""); setManualLng("");
  };

  const removePt = (i) => setManualPts(prev => prev.filter((_, j) => j !== i));
  const clearAll = () => {
    setSearchGeojson(null); setSearchLayer(null);
    setPlaceResult(null); setPlaceInput(""); setManualPts([]);
  };

  const pickYear = (y) => {
    if (!multiYear) { setYearStart(y); setYearEnd(y); }
    else {
      if (y < yearStart) setYearStart(y);
      else if (yearStart === yearEnd) setYearEnd(y);
      else { setYearStart(y); setYearEnd(y); }
    }
  };

  const getDatePreview = () => {
    if (multiYear && yearEnd > yearStart)
      return `${yearStart} to ${yearEnd}  |  ${season === "custom" ? "custom" : season.replace("_", " ")}`;
    if (season === "custom") return startDate && endDate ? `${startDate} to ${endDate}` : "";
    const [s, e] = SEASONS[season];
    return `${yearStart}${s} to ${yearStart}${e}`;
  };

  const aoiStatus = aoiMode === "place"
    ? (searchGeojson ? { ok: true, msg: "Boundary loaded - ready to process" }
                     : { ok: false, msg: "Search a place to define the AOI" })
    : manualPts.length < 3
      ? { ok: false, msg: `Mark at least 3 points (${manualPts.length}/3)` }
      : { ok: true, msg: `${manualPts.length} points - polygon ready` };

  const canRun = aoiStatus.ok && !running;

  const run = async () => {
    if (!canRun) return;
    setRunning(true); setResult(null); setLayers([]);
    setAoiGeojson(null); setSceneLayer(null);

    const steps = multiYear
      ? ["Validating AOI...", "Connecting to Earth Engine...",
         `Fetching ${yearStart}-${yearEnd}...`,
         "Computing masks + min-area filter...", "Calculating statistics..."]
      : ["Validating AOI...", "Connecting to Earth Engine...",
         "Fetching Sentinel-2 imagery...",
         `Computing ${indexMode.toUpperCase()} water mask...`,
         "Applying min-area filter..."];

    let si = 0;
    setStatusMsg(steps[0]); setStatusType("idle");
    const iv = setInterval(() => { if (si < steps.length) setStatusMsg(steps[si++]); }, 4500);

    const payload = {
      a_max: aMax, season, start_date: startDate, end_date: endDate,
      year_start: yearStart, year_end: multiYear ? yearEnd : yearStart,
      index_mode: indexMode, threshold_mode: threshMode,
      min_area_pixels: minAreaPx,
      ...(aoiMode === "place" && searchGeojson
        ? { geojson: searchGeojson } : { coordinates: manualPts }),
    };

    try {
      const r = await fetch(`${API}/process`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      clearInterval(iv);
      const d = await r.json();
      if (!r.ok) { setStatusMsg(`Error: ${d.error}`); setStatusType("err"); setRunning(false); return; }
      setStatusMsg(
        d.mode === "single"
          ? `Done - ${d.img_count} scenes | Threshold: ${d.threshold} | MinArea: ${d.min_area_pixels}px`
          : `Time series complete - ${d.series.length} years`
      );
      setStatusType("ok");
      setResult(d); setLayers(d.layers || []);
      setAoiGeojson(d.aoi_geojson);
      setFlyTo({ bounds: d.bounds });
    } catch (e) {
      clearInterval(iv); setStatusMsg(`Error: ${e.message}`); setStatusType("err");
    }
    setRunning(false);
  };

  const toggleLayer  = (i) => setLayers(prev => prev.map((l, j) => j === i ? { ...l, visible: !l.visible } : l));
  const setOpacity   = (i, v) => setLayers(prev => prev.map((l, j) => j === i ? { ...l, opacity: v } : l));

  const openFullscreenMap = useCallback(() => {
    if (!result) return;
    const vis = layers.filter(l => l.tile_url && l.visible);
    const { bounds, center } = result;
    const aoiJson = aoiGeojson ? JSON.stringify(aoiGeojson) : null;
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"/>
<title>Water Mask Map</title>
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css"/>
<style>*{margin:0;padding:0;box-sizing:border-box;}body{background:#111827;}
#map{width:100vw;height:100vh;}
.badge{position:absolute;top:10px;left:50%;transform:translateX(-50%);
background:rgba(17,24,39,.9);color:#60a5fa;padding:6px 16px;border-radius:20px;
font-family:sans-serif;font-size:13px;z-index:1000;pointer-events:none;border:1px solid #374151;}</style>
</head><body>
<div class="badge">Water Body Mask - Interactive Map</div>
<div id="map"></div>
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<script>
const map=L.map('map').setView([${center.lat},${center.lng}],9);
const osm=L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',{attribution:'OpenStreetMap',zIndex:200}).addTo(map);
const sat=L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',{attribution:'Esri',zIndex:200});
const ctrl=L.control.layers({"OpenStreetMap":osm,"Satellite":sat},{},{position:'topright',collapsed:false}).addTo(map);
${vis.map((l, i) => `const ly${i}=L.tileLayer(${JSON.stringify(l.tile_url)},{opacity:${l.opacity},zIndex:${400+i}}).addTo(map);ctrl.addOverlay(ly${i},${JSON.stringify(l.name)});`).join("")}
${aoiJson ? `const aoi=L.geoJSON(${aoiJson},{style:{color:'#ef4444',weight:2,fillOpacity:0.04}}).addTo(map);ctrl.addOverlay(aoi,'AOI Boundary');` : ""}
map.fitBounds([[${bounds[0][0]},${bounds[0][1]}],[${bounds[1][0]},${bounds[1][1]}]],{padding:[30,30]});
</script></body></html>`;
    const blob = new Blob([html], { type: "text/html" });
    const url  = URL.createObjectURL(blob);
    window.open(url, "_blank");
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }, [result, layers, aoiGeojson]);

  const aoiForScenes = aoiMode === "place" && searchGeojson
    ? { geojson: searchGeojson } : { coordinates: manualPts };

  const maskLayers = layers.filter(l => l.group === "mask");
  const rgbLayers  = layers.filter(l => l.group === "rgb");

  return (
    <div style={{ display: "flex", height: "100vh", fontFamily: "'DM Sans', sans-serif",
      background: "#111827", color: "#e5e7eb" }}>
      <link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600&display=swap" rel="stylesheet"/>

      {/* Sidebar */}
      <div style={{ width: 340, minWidth: 340, background: "#1f2937", padding: 14,
        display: "flex", flexDirection: "column", gap: 10, overflowY: "auto",
        borderRight: "1px solid #374151" }}>

        <div style={{ fontSize: 15, fontWeight: 600, color: "#60a5fa" }}>
          Water Body Masking Tool
        </div>

        {/* AOI Card */}
        <Card>
          <CL>Area of Interest</CL>
          <div style={{ display: "flex", borderRadius: 7, overflow: "hidden",
            border: "1px solid #374151", marginBottom: 10 }}>
            {[["place","Search by name"],["manual","Draw on map"]].map(([m, label]) => (
              <button key={m} onClick={() => setAoiMode(m)} style={{
                flex: 1, padding: 7, fontSize: 12, border: "none", cursor: "pointer",
                background: aoiMode === m ? "#1d4ed8" : "none",
                color: aoiMode === m ? "white" : "#9ca3af" }}>
                {label}
              </button>
            ))}
          </div>

          {aoiMode === "place" ? (
            <>
              <div style={{ display: "flex", gap: 6 }}>
                <input value={placeInput} onChange={e => setPlaceInput(e.target.value)}
                  onKeyDown={e => e.key === "Enter" && searchPlace()}
                  placeholder="Bhopal, Dal Lake, Pithampur..." style={inp} />
                <button onClick={searchPlace} style={bb}>Search</button>
              </div>
              {placeResult && (
                <div style={{ marginTop: 6, fontSize: 11, padding: "6px 8px", borderRadius: 5,
                  background: placeResult.ok === true && !placeResult.bbox ? "#064e3b"
                    : placeResult.ok === true ? "#422006"
                    : placeResult.ok === "loading" ? "#1f2937" : "#450a0a",
                  color: placeResult.ok === true && !placeResult.bbox ? "#6ee7b7"
                    : placeResult.ok === true ? "#fcd34d"
                    : placeResult.ok === "loading" ? "#9ca3af" : "#fca5a5" }}>
                  {placeResult.msg}
                </div>
              )}
            </>
          ) : (
            <>
              <p style={{ fontSize: 11, color: "#6b7280", margin: "0 0 8px" }}>Click map or enter lat/lng (min 3 points)</p>
              <div style={{ display: "flex", gap: 6 }}>
                <input type="number" value={manualLat} onChange={e => setManualLat(e.target.value)}
                  placeholder="Lat" style={{ ...inp, flex: 1 }} />
                <input type="number" value={manualLng} onChange={e => setManualLng(e.target.value)}
                  placeholder="Lng" style={{ ...inp, flex: 1 }} />
                <button onClick={addManual} style={bb}>+</button>
              </div>
              <div style={{ marginTop: 6, maxHeight: 100, overflowY: "auto",
                display: "flex", flexDirection: "column", gap: 3 }}>
                {manualPts.map((p, i) => (
                  <div key={i} style={{ display: "flex", justifyContent: "space-between",
                    background: "#111827", borderRadius: 5, padding: "5px 8px",
                    fontSize: 11, color: "#d1d5db" }}>
                    <span>P{i+1}: {p.lat}, {p.lng}</span>
                    <button onClick={() => removePt(i)} style={{ background: "none",
                      border: "none", color: "#f87171", cursor: "pointer" }}>x</button>
                  </div>
                ))}
              </div>
            </>
          )}

          <div style={{ marginTop: 8, padding: "7px 10px", borderRadius: 6, background: "#111827",
            fontSize: 12, color: aoiStatus.ok ? "#34d399" : "#9ca3af" }}>
            {aoiStatus.msg}
          </div>
          <button onClick={clearAll} style={{ width: "100%", padding: 7, marginTop: 6,
            border: "1px solid #374151", borderRadius: 6, background: "none",
            color: "#9ca3af", cursor: "pointer", fontSize: 12 }}>Clear AOI</button>
        </Card>

        {/* Date Card */}
        <Card>
          <CL>Date Range</CL>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 5, marginBottom: 8 }}>
            {YEARS.map(y => {
              const sel = y === yearStart || y === yearEnd;
              const mid = multiYear && y > yearStart && y < yearEnd;
              return (
                <button key={y} onClick={() => pickYear(y)} style={{
                  padding: "4px 10px", borderRadius: 6, fontSize: 12, cursor: "pointer",
                  border: `1px solid ${sel ? "#3b82f6" : "#374151"}`,
                  background: sel ? "#1d4ed8" : mid ? "#1e3a5f" : "none",
                  color: sel ? "white" : mid ? "#93c5fd" : "#9ca3af" }}>
                  {y}
                </button>
              );
            })}
          </div>
          <label style={{ display: "flex", alignItems: "center", gap: 8,
            fontSize: 12, color: "#9ca3af", cursor: "pointer" }}>
            <input type="checkbox" checked={multiYear}
              onChange={e => { setMultiYear(e.target.checked); if (!e.target.checked) setYearEnd(yearStart); }}
              style={{ width: "auto" }} />
            Multi-year time series
          </label>
          {multiYear && <div style={{ fontSize: 11, color: "#60a5fa", marginTop: 4 }}>
            Click a second year to set end of range
          </div>}
          <div style={{ display: "flex", flexWrap: "wrap", gap: 5, marginTop: 10 }}>
            {Object.keys(SEASON_LABELS).map(s => (
              <button key={s} onClick={() => setSeason(s)} style={{
                padding: "4px 10px", borderRadius: 20, fontSize: 11, cursor: "pointer",
                border: `1px solid ${season === s ? "#3b82f6" : "#374151"}`,
                background: season === s ? "#1d4ed8" : "none",
                color: season === s ? "white" : "#9ca3af" }}>
                {SEASON_LABELS[s]}
              </button>
            ))}
          </div>
          {season === "custom" && (
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginTop: 10 }}>
              <div>
                <div style={lsm}>Start</div>
                <input type="date" value={startDate} onChange={e => setStartDate(e.target.value)} style={inp} />
              </div>
              <div>
                <div style={lsm}>End</div>
                <input type="date" value={endDate} onChange={e => setEndDate(e.target.value)} style={inp} />
              </div>
            </div>
          )}
          <div style={{ fontSize: 11, color: "#60a5fa", marginTop: 8 }}>{getDatePreview()}</div>
        </Card>

        {/* Settings Card */}
        <Card>
          <CL>Water Detection Settings</CL>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginBottom: 10 }}>
            <div>
              <div style={lsm}>Water Index</div>
              <select value={indexMode} onChange={e => setIndexMode(e.target.value)} style={inp}>
                <option value="mndwi">MNDWI (open water)</option>
                <option value="ndwi">NDWI (turbid/shallow)</option>
                <option value="combined">Combined (urban areas)</option>
              </select>
            </div>
            <div>
              <div style={lsm}>Threshold</div>
              <select value={threshMode} onChange={e => setThreshMode(e.target.value)} style={inp}>
                <option value="otsu">Otsu adaptive</option>
                <option value="fixed">Fixed = 0.0</option>
              </select>
            </div>
          </div>

          <div style={{ background: "#0d1117", borderRadius: 8, padding: 10, border: "1px solid #374151" }}>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 6, alignItems: "center" }}>
              <div style={{ fontSize: 12, fontWeight: 600, color: "#e5e7eb" }}>Min Area Filter</div>
              <div style={{ fontSize: 12, color: "#60a5fa", fontWeight: 600 }}>
                {minAreaPx === 0 ? "OFF" : `${minAreaPx}px / ~${minAreaPx * 100}m²`}
              </div>
            </div>
            <input type="range" min={0} max={50} step={1} value={minAreaPx}
              onChange={e => setMinAreaPx(+e.target.value)}
              style={{ width: "100%", accentColor: "#3b82f6", marginBottom: 2 }} />
            <div style={{ display: "flex", justifyContent: "space-between",
              fontSize: 10, color: "#4b5563" }}>
              <span>Off</span><span>9px (default)</span><span>50px (strict)</span>
            </div>
            <p style={{ fontSize: 10, color: "#6b7280", marginTop: 8, lineHeight: 1.5 }}>
              Removes water patches smaller than N connected pixels.
              <br/>Eliminates building roof and shadow false positives.
              <br/>Recommended: <b style={{ color: "#9ca3af" }}>9px</b> for urban, <b style={{ color: "#9ca3af" }}>25px</b> for large AOIs.
            </p>
          </div>
        </Card>

        <Card>
          <CL>Max AOI Area (km2)</CL>
          <input type="number" value={aMax} onChange={e => setAMax(e.target.value)} min={1} style={inp} />
        </Card>

        <button onClick={run} disabled={!canRun} style={{
          width: "100%", padding: 12, border: "none", borderRadius: 8,
          background: canRun ? "#1d4ed8" : "#374151",
          color: canRun ? "white" : "#6b7280",
          fontSize: 14, fontWeight: 500, cursor: canRun ? "pointer" : "not-allowed" }}>
          {running ? "Processing..." : "Generate Water Mask"}
        </button>

        <div style={{ fontSize: 12, padding: 10, borderRadius: 6, background: "#111827",
          color: statusType === "ok" ? "#34d399" : statusType === "err" ? "#f87171" : "#9ca3af",
          minHeight: 36, lineHeight: 1.5 }}>
          {statusMsg}
        </div>

        {/* Results */}
        {result && (
          <Card>
            <CL>Results</CL>
            {result.mode === "single" ? (
              <>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginBottom: 8 }}>
                  <SC label="AOI Area (km2)"   value={result.aoi_area_km2} color="#60a5fa" />
                  <SC label="Water Area (km2)" value={result.water_km2}    color="#3b82f6" />
                  <SC label="Land Area (km2)"  value={result.land_km2}     color="#34d399" />
                  <SC label="Coverage"         value={`${result.coverage_pct}%`} color="#a78bfa" />
                </div>
                <IR label="Dates"     value={`${result.start_date} to ${result.end_date}`} />
                <IR label="Scenes"    value={`${result.img_count} scenes`} />
                <IR label="Index"     value={result.index_mode.toUpperCase()} />
                <IR label="Threshold" value={result.threshold_mode === "otsu" ? `Otsu = ${result.threshold}` : "Fixed = 0.0"} />
                <IR label="Min Area"  value={result.min_area_pixels ? `${result.min_area_pixels}px` : "Disabled"} />
              </>
            ) : (
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 11, margin: "4px 0 8px" }}>
                <thead><tr>
                  {["Year","Water km2","Cover%","Scenes","Thresh"].map(h =>
                    <th key={h} style={{ color: "#6b7280", padding: "4px 4px",
                      borderBottom: "1px solid #374151", textAlign: "left", fontWeight: 600 }}>{h}</th>)}
                </tr></thead>
                <tbody>
                  {result.series.map(row => row.water_km2 !== null ? (
                    <tr key={row.year}>
                      <td style={tds}>{row.year}</td><td style={tds}>{row.water_km2}</td>
                      <td style={tds}>{row.coverage_pct}%</td><td style={tds}>{row.img_count}</td>
                      <td style={tds}>{row.threshold ?? "-"}</td>
                    </tr>
                  ) : (
                    <tr key={row.year}>
                      <td style={tds}>{row.year}</td>
                      <td style={{ ...tds, color: "#6b7280", fontStyle: "italic" }} colSpan={4}>No images</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            {result.chart_b64 && (
              <img src={`data:image/png;base64,${result.chart_b64}`} alt="Chart"
                style={{ width: "100%", borderRadius: 8, margin: "6px 0" }} />
            )}

            {/* Grouped layer controls */}
            {maskLayers.length > 0 && (
              <div style={{ marginTop: 8 }}>
                <div style={gl}>Water Masks</div>
                {maskLayers.map(l => {
                  const i = layers.indexOf(l);
                  return <LayerRow key={i} layer={l}
                    onToggle={() => toggleLayer(i)} onOpacity={v => setOpacity(i, v)} />;
                })}
              </div>
            )}
            {rgbLayers.length > 0 && (
              <div style={{ marginTop: 8 }}>
                <div style={gl}>True Color (Sentinel-2)</div>
                {rgbLayers.map(l => {
                  const i = layers.indexOf(l);
                  return <LayerRow key={i} layer={l}
                    onToggle={() => toggleLayer(i)} onOpacity={v => setOpacity(i, v)} />;
                })}
              </div>
            )}

            <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 10 }}>
              <a href={`${API}/download_shapefile`} target="_blank" rel="noreferrer"
                style={dl("#064e3b","#6ee7b7")}>Download Shapefile (.zip)</a>
              <a href={`${API}/download_raster`} target="_blank" rel="noreferrer"
                style={dl("#312e81","#c4b5fd")}>Download Water Mask GeoTIFF</a>
              {result.mode === "single" && (
                <a href={`${API}/download_rgb_raster`} target="_blank" rel="noreferrer"
                  style={dl("#1c1917","#a8a29e","#374151")}>Download RGB GeoTIFF</a>
              )}
            </div>
          </Card>
        )}

        {(searchGeojson || manualPts.length >= 3) && (
          <button onClick={() => setShowScenes(s => !s)} style={{
            width: "100%", padding: 10, border: "1px solid #374151", borderRadius: 8,
            background: showScenes ? "#1e3a5f" : "none",
            color: showScenes ? "#93c5fd" : "#9ca3af",
            fontSize: 13, cursor: "pointer" }}>
            {showScenes ? "Close Scene Browser" : "Open Scene Browser (Sentinel-2)"}
          </button>
        )}
      </div>

      {/* Map area */}
      <div style={{ flex: 1, position: "relative" }}>
        <MapContainer center={[20.59, 78.96]} zoom={5}
          style={{ width: "100%", height: "100%" }}>
          <MapController flyTo={flyTo} />
          <MapClickHandler active={aoiMode === "manual"} onMapClick={addPt} />

          <LayersControl position="topright">
            <LayersControl.BaseLayer checked name="OpenStreetMap">
              <TileLayer url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
                attribution="OpenStreetMap" zIndex={200} />
            </LayersControl.BaseLayer>
            <LayersControl.BaseLayer name="Satellite (Esri)">
              <TileLayer
                url="https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
                attribution="Esri" zIndex={200} />
            </LayersControl.BaseLayer>
          </LayersControl>

          {searchLayer && (
            <GeoJSON key={JSON.stringify(searchLayer)} data={searchLayer}
              style={{ color: "#3b82f6", weight: 2, fillColor: "#3b82f6",
                fillOpacity: 0.12, dashArray: "6 4" }} />
          )}

          {/* EE result layers — zIndex 400+ */}
          {layers.filter(l => l.tile_url && l.visible).map((l, i) => (
            <EETileLayer key={`${l.name}-${i}-${l.visible}`}
              url={l.tile_url} opacity={l.opacity} zIndex={400 + i} />
          ))}

          {/* Scene browser preview — zIndex 500 */}
          {sceneLayer && (
            <EETileLayer url={sceneLayer.url} opacity={0.9} zIndex={500} />
          )}

          {aoiGeojson && (
            <GeoJSON key={JSON.stringify(aoiGeojson) + "-aoi"} data={aoiGeojson}
              style={{ color: "#ef4444", weight: 2.5, fillOpacity: 0.04 }} />
          )}

          <ManualPolygon points={manualPts} />
        </MapContainer>

        {aoiMode === "manual" && (
          <div style={{ position: "absolute", bottom: 20, left: "50%",
            transform: "translateX(-50%)", background: "rgba(17,24,39,0.85)",
            color: "#93c5fd", fontSize: 12, padding: "6px 14px", borderRadius: 20,
            pointerEvents: "none", zIndex: 1000 }}>
            Click map to add polygon points
          </div>
        )}

        {sceneLayer && (
          <div style={{ position: "absolute", top: 10, left: "50%",
            transform: "translateX(-50%)", background: "rgba(17,24,39,0.9)",
            color: "#60a5fa", fontSize: 12, padding: "6px 14px", borderRadius: 20,
            zIndex: 1000, border: "1px solid #374151",
            display: "flex", alignItems: "center", gap: 8 }}>
            {sceneLayer.name}
            <button onClick={() => setSceneLayer(null)} style={{
              background: "none", border: "none", color: "#9ca3af", cursor: "pointer" }}>x</button>
          </div>
        )}

        {result && (
          <button onClick={openFullscreenMap} style={{
            position: "absolute", bottom: 20, right: 20,
            background: "#1e3a5f", color: "#93c5fd",
            border: "1px solid #2563eb", borderRadius: 8,
            padding: "8px 16px", fontSize: 13, cursor: "pointer",
            zIndex: 1000, boxShadow: "0 2px 12px rgba(0,0,0,0.4)" }}>
            Open Interactive Map
          </button>
        )}

        {showScenes && (
          <SceneBrowser
            aoi={aoiForScenes}
            onSelectScene={sc => setSceneLayer(sc)}
            onClose={() => setShowScenes(false)}
          />
        )}
      </div>
    </div>
  );
}

function Card({ children }) {
  return <div style={{ background: "#111827", borderRadius: 8, padding: 14 }}>{children}</div>;
}
function CL({ children }) {
  return <div style={{ fontSize: 10, color: "#9ca3af", marginBottom: 8,
    textTransform: "uppercase", letterSpacing: "0.06em", fontWeight: 600 }}>{children}</div>;
}
function SC({ label, value, color }) {
  return (
    <div style={{ background: "#1f2937", borderRadius: 6, padding: 10, textAlign: "center" }}>
      <div style={{ fontSize: 17, fontWeight: 600, color }}>{value}</div>
      <div style={{ fontSize: 10, color: "#6b7280", marginTop: 2 }}>{label}</div>
    </div>
  );
}
function IR({ label, value }) {
  return (
    <div style={{ fontSize: 11, color: "#6b7280", padding: "4px 0",
      borderTop: "1px solid #1f2937", display: "flex", justifyContent: "space-between" }}>
      {label} <span style={{ color: "#9ca3af" }}>{value}</span>
    </div>
  );
}

const inp = {
  width: "100%", background: "#1f2937", border: "1px solid #374151",
  borderRadius: 6, color: "#e5e7eb", padding: "8px 10px", fontSize: 13,
  fontFamily: "inherit", boxSizing: "border-box",
};
const ism  = { ...inp, padding: "6px 8px", fontSize: 12 };
const lsm  = { fontSize: 10, color: "#6b7280", marginBottom: 3 };
const bb   = { background: "#1d4ed8", color: "white", border: "none", borderRadius: 6,
  padding: "8px 14px", cursor: "pointer", fontSize: 13, whiteSpace: "nowrap" };
const tds  = { color: "#d1d5db", padding: "4px 4px", borderBottom: "1px solid #1f2937" };
const dl   = (bg, color, border) => ({
  display: "block", padding: 9, borderRadius: 8, fontSize: 12, fontWeight: 500,
  cursor: "pointer", textAlign: "center", textDecoration: "none",
  background: bg, color, border: border ? `1px solid ${border}` : "none",
});
const gl = {
  fontSize: 10, color: "#6b7280", fontWeight: 600,
  textTransform: "uppercase", letterSpacing: "0.05em", marginBottom: 6,
};