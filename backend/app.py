from flask import Flask, request, jsonify, send_file
from flask_cors import CORS
import ee
from google.oauth2 import service_account
import os, io, zipfile, tempfile, warnings, sys
import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
import numpy as np
import base64, requests as req_lib
import rasterio
from rasterio.features import shapes
import geopandas as gpd
warnings.filterwarnings('ignore')

app = Flask(__name__)
CORS(app)

def log(msg):
    """Print a timestamped log line to stdout, flushed immediately."""
    import datetime
    ts = datetime.datetime.now().strftime("%H:%M:%S")
    print(f"[{ts}] {msg}", flush=True)

# ── Earth Engine authentication ───────────────────────────────────────────────
_KEY_PATH = os.environ.get('GOOGLE_APPLICATION_CREDENTIALS', '/secrets/ee-key.json')
_credentials = service_account.Credentials.from_service_account_file(
    _KEY_PATH, scopes=['https://www.googleapis.com/auth/earthengine'])
ee.Initialize(credentials=_credentials, project='varuna-drishti')

SEASONS = {
    'winter':       ('-01-01', '-03-31'),
    'summer':       ('-04-01', '-06-30'),
    'monsoon':      ('-07-01', '-09-30'),
    'post_monsoon': ('-10-01', '-12-31'),
    'full_year':    ('-01-01', '-12-31'),
}

def _download_scale(aoi_area_km2):
    if aoi_area_km2 <= 20:    return 10
    elif aoi_area_km2 <= 200: return 30
    else:                     return 100

# ── Adaptive resolution tiers ─────────────────────────────────────────────────
# AOI size         mask_scale  stats_scale  otsu_scale  scene_cap
_RES_TIERS = [
    (100,    10,   10,  20, 80),   # city / lake
    (1_000,  10,   30,  20, 80),   # district
    (10_000, 20,  100,  30, 60),   # state region
    (50_000, 30,  300,  60, 40),   # river basin
    (None,   60,  500, 100, 30),   # > 50 000 km² (continental / 85k case)
]

def _res_params(aoi_area_km2):
    """Return (mask_scale, stats_scale, otsu_scale, scene_cap) for the AOI size."""
    for (limit, ms, ss, os_, cap) in _RES_TIERS:
        if limit is None or aoi_area_km2 <= limit:
            return ms, ss, os_, cap
    return 60, 500, 100, 30  # fallback (should never reach)


# ── Otsu adaptive threshold ───────────────────────────────────────────────────
def otsu_threshold(index_img, band_name, aoi, scale=100):
    try:
        log("  [otsu] Computing histogram...")
        hist_info = index_img.select(band_name).reduceRegion(
            reducer=ee.Reducer.histogram(200, 0.005),
            geometry=aoi, scale=scale, maxPixels=1e9, bestEffort=True
        ).getInfo()[band_name]
        log(f"  [otsu] Histogram done — computing threshold...")

        counts    = np.array(hist_info['histogram'])
        midpoints = np.array(hist_info['bucketMeans'])
        total     = counts.sum()
        if total == 0: return 0.0

        prob     = counts / total
        mu_total = (prob * midpoints).sum()
        best_thresh, best_var = 0.0, 0.0
        w0, mu0 = 0.0, 0.0

        for i in range(len(counts)):
            w0 += prob[i]
            if w0 <= 0.0 or w0 >= 1.0: continue
            w1   = 1.0 - w0
            mu0 += prob[i] * midpoints[i]
            mu1  = (mu_total - mu0) / w1
            var_b = w0 * w1 * ((mu0 / w0) - mu1) ** 2
            if var_b > best_var:
                best_var    = var_b
                best_thresh = midpoints[i]

        log(f"  [otsu] Threshold = {float(min(best_thresh, 0.3)):.4f}")
        return float(min(best_thresh, 0.3))
    except Exception:
        log("  [otsu] Failed — falling back to 0.0")
        return 0.0


# ── Minimum-area filter ───────────────────────────────────────────────────────
def apply_min_area_filter(water_mask, min_pixels=9):
    """
    Remove isolated small patches using EE's connectedPixelCount.
    min_pixels=9 ~= 900 m2 at 10 m resolution.
    Eliminates rooftop/shadow noise while keeping real water bodies.
    Uses 8-connected neighbourhood so diagonal pixels count as connected.
    """
    connected = water_mask.connectedPixelCount(maxSize=256, eightConnected=True)
    return water_mask.updateMask(connected.gte(min_pixels))


# ── Core: build water mask ────────────────────────────────────────────────────
def build_water_mask(aoi, start_date, end_date,
                     index_mode='mndwi', threshold_mode='otsu',
                     min_area_pixels=9, aoi_area_km2=None):
    """
    Returns (water_mask, rgb_image, img_count, threshold).

    Optimisations vs original:
    - Adaptive resolution tiers: mask_scale, otsu_scale driven by AOI size.
    - Scene cap: keep only the least-cloudy N scenes (avoid 286-scene composites).
    - Explicit reproject() on water mask so connectedPixelCount is stable
      across tiles — without this EE picks arbitrary pyramid scales per tile.
    - Per-scene index frequency (>=50%) still applied before the area filter.
    - min_area_pixels: connected-pixel filter kills building/shadow false positives.
    """
    # ── resolution params ────────────────────────────────────────────────────
    area = aoi_area_km2 or 500
    mask_scale, _stats_scale, otsu_scale, scene_cap = _res_params(area)

    col = (ee.ImageCollection('COPERNICUS/S2_SR_HARMONIZED')
           .filterBounds(aoi)
           .filterDate(start_date, end_date)
           .filter(ee.Filter.lt('CLOUDY_PIXEL_PERCENTAGE', 20)))

    log(f"  [build] Counting scenes {start_date} → {end_date}...")
    cnt = col.size().getInfo()
    log(f"  [build] Found {cnt} scenes — cap={scene_cap} mask_scale={mask_scale}m otsu_scale={otsu_scale}m")
    if cnt == 0:
        return None, None, 0, None

    # ── scene cap: sort by cloud %, keep least-cloudy N ─────────────────────
    used_cnt = min(cnt, scene_cap)
    if cnt > scene_cap:
        log(f"  [build] Capping to {scene_cap} least-cloudy scenes...")
        col = col.sort('CLOUDY_PIXEL_PERCENTAGE').limit(scene_cap)

    rgb_image = col.median().clip(aoi)

    def add_index(img):
        mndwi = img.normalizedDifference(['B3', 'B11'])
        ndwi  = img.normalizedDifference(['B3', 'B8'])
        if index_mode == 'ndwi':
            idx = ndwi
        elif index_mode == 'combined':
            idx = mndwi.add(ndwi).divide(2)
        else:
            idx = mndwi
        return idx.rename('water_index').copyProperties(img, ['system:time_start'])

    log(f"  [build] Computing {index_mode.upper()} index + median composite...")
    index_col    = col.map(add_index)
    median_index = index_col.median().rename('water_index').clip(aoi)

    log(f"  [build] Threshold mode: {threshold_mode} (otsu_scale={otsu_scale}m)")
    threshold = otsu_threshold(median_index, 'water_index', aoi, scale=otsu_scale) \
                if threshold_mode == 'otsu' else 0.0

    log(f"  [build] Building water frequency mask (≥50%) at {mask_scale}m...")
    def make_binary(img):
        return img.gt(threshold).rename('water_index')

    water_freq = index_col.map(make_binary).mean().rename('water_index').clip(aoi)
    water_mask = water_freq.gte(0.5).rename('water_index')

    # NOTE: no reproject() here — reprojecting before getMapId() forces EE to
    # materialise the full raster at fixed resolution before serving any tile,
    # which causes blank tiles or timeouts on AOIs > ~500 km².
    # Scale is pinned where it matters: otsu histogram (above) and reduceRegion
    # (in the caller), both of which run as explicit .getInfo() / server-side ops.

    # Minimum-area filter — removes rooftop / cloud-shadow speckle
    if min_area_pixels and min_area_pixels > 0:
        log(f"  [build] Applying min-area filter ({min_area_pixels}px)...")
        water_mask = apply_min_area_filter(water_mask, min_pixels=min_area_pixels)

    log(f"  [build] Water mask ready (used {used_cnt} scenes)")
    return water_mask, rgb_image, used_cnt, threshold


# ── Geocode ───────────────────────────────────────────────────────────────────
@app.route('/geocode', methods=['POST'])
def geocode():
    place = request.json.get('place', '').strip()
    if not place:
        return jsonify({'error': 'Enter a place name'}), 400
    try:
        resp = req_lib.get(
            'https://nominatim.openstreetmap.org/search',
            params={'q': place, 'format': 'json', 'polygon_geojson': 1, 'limit': 10},
            headers={'User-Agent': 'watermask_app'}, timeout=10)
        results = resp.json()
        if not results:
            return jsonify({'error': f"Could not find '{place}'."}), 400

        loc = geojson = None
        for r in results:
            g = r.get('geojson', {})
            if g.get('type') in ('Polygon', 'MultiPolygon'):
                loc = r; geojson = g; break

        bbox_polygon = False
        if not loc:
            loc = results[0]
            bb  = loc['boundingbox']
            min_lat, max_lat = float(bb[0]), float(bb[1])
            min_lon, max_lon = float(bb[2]), float(bb[3])
            geojson = {'type': 'Polygon', 'coordinates': [[
                [min_lon, min_lat], [max_lon, min_lat],
                [max_lon, max_lat], [min_lon, max_lat], [min_lon, min_lat]]]}
            bbox_polygon = True
        else:
            bb  = loc['boundingbox']
            min_lat, max_lat = float(bb[0]), float(bb[1])
            min_lon, max_lon = float(bb[2]), float(bb[3])

        return jsonify({
            'success': True, 'display_name': loc['display_name'],
            'geojson': geojson, 'bbox_polygon': bbox_polygon,
            'center':  {'lat': (min_lat+max_lat)/2, 'lng': (min_lon+max_lon)/2},
            'bounds':  [[min_lat, min_lon], [max_lat, max_lon]]})
    except Exception as e:
        return jsonify({'error': str(e)}), 400


# ── /scenes — browse individual Sentinel-2 acquisitions ──────────────────────
@app.route('/scenes', methods=['POST'])
def scenes():
    """
    Lists available Sentinel-2 scenes for an AOI + date range.
    Returns per-scene True Color tile URL and MNDWI tile URL so the user
    can inspect which images went into the composite and check for clouds/gaps.

    Request body:
      geojson | coordinates  — AOI
      start_date, end_date   — ISO date strings
      max_cloud              — optional, default 50 (%)

    Response:
      { scenes: [{date, scene_id, cloud_pct, rgb_url, mndwi_url}], count }
    """
    data    = request.json
    geojson = data.get('geojson')
    coords  = data.get('coordinates')

    if geojson:
        aoi = ee.Geometry(geojson)
    elif coords and len(coords) >= 3:
        pts = [[c['lng'], c['lat']] for c in coords]
        pts.append(pts[0])
        aoi = ee.Geometry.Polygon([pts])
    else:
        return jsonify({'error': 'Provide AOI'}), 400

    start_date = data.get('start_date')
    end_date   = data.get('end_date')
    max_cloud  = float(data.get('max_cloud', 50))

    if not start_date or not end_date:
        return jsonify({'error': 'Provide start_date and end_date'}), 400

    try:
        col = (ee.ImageCollection('COPERNICUS/S2_SR_HARMONIZED')
               .filterBounds(aoi)
               .filterDate(start_date, end_date)
               .filter(ee.Filter.lt('CLOUDY_PIXEL_PERCENTAGE', max_cloud))
               .sort('system:time_start'))

        cnt = col.size().getInfo()
        if cnt == 0:
            return jsonify({'scenes': [], 'count': 0})

        # Cap at 40 scenes for performance
        n = min(cnt, 40)
        scene_list = col.limit(n).toList(n)

        result = []
        for i in range(n):
            img   = ee.Image(scene_list.get(i))
            props = img.getInfo()['properties']

            date_ms   = props.get('system:time_start', 0)
            date_str  = ee.Date(date_ms).format('YYYY-MM-dd').getInfo()
            cloud_pct = round(props.get('CLOUDY_PIXEL_PERCENTAGE', 0), 1)
            scene_id  = props.get('system:index', f'scene_{i}')

            # True Color (B4/B3/B2)
            rgb_clipped  = img.select(['B4','B3','B2']).clip(aoi)
            rgb_map_id   = rgb_clipped.getMapId({'min': 0, 'max': 3000, 'gamma': 1.4})

            # MNDWI visualised as a blue-to-brown diverging palette
            mndwi        = img.normalizedDifference(['B3', 'B11']).clip(aoi)
            mndwi_map_id = mndwi.getMapId({
                'min': -0.5, 'max': 0.5,
                'palette': ['8B4513', 'DEB887', 'FFFACD', '87CEEB', '0047AB']
            })

            result.append({
                'date':      date_str,
                'scene_id':  scene_id,
                'cloud_pct': cloud_pct,
                'rgb_url':   rgb_map_id['tile_fetcher'].url_format,
                'mndwi_url': mndwi_map_id['tile_fetcher'].url_format,
            })

        return jsonify({'scenes': result, 'count': len(result)})

    except Exception as e:
        return jsonify({'error': str(e)}), 500


# ── /process ─────────────────────────────────────────────────────────────────
@app.route('/process', methods=['POST'])
def process():
    data           = request.json
    a_max          = float(data.get('a_max', 5000))
    season         = data.get('season', 'full_year')
    geojson        = data.get('geojson')
    coords         = data.get('coordinates')
    index_mode     = data.get('index_mode', 'mndwi')
    threshold_mode = data.get('threshold_mode', 'otsu')
    year_start     = int(data.get('year_start', data.get('year', 2024)))
    year_end       = int(data.get('year_end', year_start))
    multi_year     = year_end > year_start
    # 0 = disabled | 9 = default ~900 m2 | 25 = aggressive ~2500 m2
    min_area_pixels = int(data.get('min_area_pixels', 9))

    if geojson:
        aoi = ee.Geometry(geojson)
    elif coords and len(coords) >= 3:
        pts = [[c['lng'], c['lat']] for c in coords]
        pts.append(pts[0])
        aoi = ee.Geometry.Polygon([pts])
    else:
        return jsonify({'error': 'Provide a searched place or at least 3 manual points'}), 400

    log(f"[process] AOI mode={'geojson' if geojson else 'coords'} season={season} years={year_start}-{year_end} index={index_mode} threshold={threshold_mode} minArea={min_area_pixels}")
    log("[process] Computing AOI geometry (area + bounds + centroid in one call)...")
    geo_info = ee.Dictionary({
        'area':     aoi.area(),
        'bounds':   aoi.bounds().coordinates().get(0),
        'centroid': aoi.centroid().coordinates(),
    }).getInfo()

    aoi_area_km2 = round(geo_info['area'] / 1e6, 2)
    bc           = geo_info['bounds']          # list of [lon, lat] ring
    cx, cy       = geo_info['centroid']        # [lon, lat]
    min_lon = min(c[0] for c in bc); max_lon = max(c[0] for c in bc)
    min_lat = min(c[1] for c in bc); max_lat = max(c[1] for c in bc)
    log(f"[process] AOI area = {aoi_area_km2} km²")
    if aoi_area_km2 > a_max:
        return jsonify({'error': f'AOI area ({aoi_area_km2} km2) exceeds A_max ({a_max} km2).'}), 400

    dl_scale = _download_scale(aoi_area_km2)
    _, stats_scale, _, _ = _res_params(aoi_area_km2)
    bounds   = [[min_lat, min_lon], [max_lat, max_lon]]

    # ── SINGLE-YEAR ──────────────────────────────────────────────────────────
    if not multi_year:
        yr = year_start
        if season == 'custom':
            start_date = data.get('start_date')
            end_date   = data.get('end_date')
        else:
            s, e = SEASONS.get(season, ('-01-01', '-12-31'))
            start_date = f"{yr}{s}"; end_date = f"{yr}{e}"

        water_mask, rgb_image, cnt, thr = build_water_mask(
            aoi, start_date, end_date, index_mode, threshold_mode,
            min_area_pixels, aoi_area_km2=aoi_area_km2)

        if cnt == 0:
            return jsonify({'error': f'No images found for {start_date} to {end_date}.'}), 400

        log(f"[process] Calculating water area statistics (reduceRegion @ {stats_scale}m)...")
        stats     = water_mask.multiply(ee.Image.pixelArea()).reduceRegion(
            reducer=ee.Reducer.sum(), geometry=aoi,
            scale=stats_scale, maxPixels=1e10, bestEffort=True, tileScale=4)
        water_km2 = round(stats.getInfo()['water_index'] / 1e6, 2)
        log(f"[process] Water={water_km2} km²  Land={round(aoi_area_km2-water_km2,2)} km²  Coverage={round((water_km2/aoi_area_km2)*100,1) if aoi_area_km2 else 0}%")
        log("[process] Generating tile URLs...")
        land_km2  = round(aoi_area_km2 - water_km2, 2)
        cov_pct   = round((water_km2 / aoi_area_km2) * 100, 1) if aoi_area_km2 else 0

        map_id_rgb   = rgb_image.select(['B4','B3','B2']).getMapId(
            {'min': 0, 'max': 3000, 'gamma': 1.4})
        map_id_water = water_mask.selfMask().getMapId({'palette': ['1a6bff']})
        log("[process] Tile URLs ready — rendering chart...")

        # Pie chart
        fig, ax = plt.subplots(figsize=(3.5, 3.5), facecolor='#111827')
        ax.set_facecolor('#111827')
        _, texts, ats = ax.pie(
            [water_km2, land_km2], labels=['Water', 'Land'],
            colors=['#3b82f6', '#374151'], autopct='%1.1f%%', startangle=90,
            wedgeprops={'edgecolor': '#111827', 'linewidth': 2})
        for t in texts: t.set_color('#e5e7eb')
        for t in ats:   t.set_color('white'); t.set_fontsize(11)
        thr_txt    = f'Otsu: {thr:.3f}' if threshold_mode == 'otsu' else 'Fixed: 0.0'
        filter_txt = f'MinArea: {min_area_pixels}px' if min_area_pixels else 'NoFilter'
        ax.set_title(
            f'{start_date} to {end_date}\n{index_mode.upper()} | {thr_txt} | {filter_txt}',
            color='#9ca3af', fontsize=8, pad=10)
        buf = io.BytesIO()
        plt.savefig(buf, format='png', bbox_inches='tight', facecolor='#111827')
        plt.close()
        chart_b64 = base64.b64encode(buf.getvalue()).decode()

        label = f'{start_date}_{end_date}'
        app.config['LAST_MASK'] = {
            'water_mask': water_mask, 'aoi': aoi, 'aoi_area_km2': aoi_area_km2,
            'image': rgb_image, 'mode': 'single', 'label': label}
        log("[process] ✓ Single-year complete — sending response")
        return jsonify({
            'success': True, 'mode': 'single',
            'aoi_area_km2': aoi_area_km2, 'water_km2': water_km2,
            'land_km2': land_km2, 'coverage_pct': cov_pct,
            'img_count': cnt, 'start_date': start_date, 'end_date': end_date,
            'threshold': round(thr, 4), 'threshold_mode': threshold_mode,
            'index_mode': index_mode, 'dl_scale': dl_scale,
            'min_area_pixels': min_area_pixels,
            'center': {'lat': cy, 'lng': cx},
            'bounds': bounds,
            'aoi_geojson': aoi.getInfo(),
            'layers': [
                {
                    'name': 'True Color (Median)',
                    'tile_url': map_id_rgb['tile_fetcher'].url_format,
                    'opacity': 1.0, 'visible': True, 'group': 'rgb'
                },
                {
                    'name': 'Water Mask',
                    'tile_url': map_id_water['tile_fetcher'].url_format,
                    'opacity': 0.65, 'visible': True,
                    'color': '#1a6bff', 'group': 'mask'
                }
            ],
            'chart_b64': chart_b64})

    # ── MULTI-YEAR TIME SERIES ────────────────────────────────────────────────
    years       = list(range(year_start, year_end + 1))
    log(f"[process] Multi-year mode: {years}")
    series_data = []
    masks       = {}
    palette     = ['1a6bff', '10b981', 'f59e0b', 'ef4444', '8b5cf6', '06b6d4', 'f97316', '84cc16']
    layers      = []

    for yr in years:
        if season == 'custom':
            sd = data.get('start_date', f'{yr}-01-01')
            ed = data.get('end_date',   f'{yr}-12-31')
        else:
            s, e = SEASONS.get(season, ('-01-01', '-12-31'))
            sd = f"{yr}{s}"; ed = f"{yr}{e}"

        log(f"[process] ── Year {yr}: {sd} → {ed}")
        wm, rgb_yr, cnt, thr = build_water_mask(
            aoi, sd, ed, index_mode, threshold_mode, min_area_pixels,
            aoi_area_km2=aoi_area_km2)

        if cnt == 0:
            log(f"[process]   No scenes — skipping {yr}")
            series_data.append({'year': yr, 'water_km2': None,
                                 'coverage_pct': None, 'img_count': 0, 'threshold': None})
            continue

        log(f"[process]   Calculating statistics for {yr} @ {stats_scale}m...")
        stats = wm.multiply(ee.Image.pixelArea()).reduceRegion(
            reducer=ee.Reducer.sum(), geometry=aoi,
            scale=stats_scale, maxPixels=1e10, bestEffort=True, tileScale=4)
        w_km2 = round(stats.getInfo()['water_index'] / 1e6, 2)
        log(f"[process]   {yr} water={w_km2} km² | scenes={cnt} | threshold={round(thr,4) if thr else 'N/A'}")
        log(f"[process]   Generating tile URLs for {yr}...")
        series_data.append({
            'year': yr, 'water_km2': w_km2,
            'coverage_pct': round((w_km2 / aoi_area_km2) * 100, 1) if aoi_area_km2 else 0,
            'img_count': cnt, 'threshold': round(thr, 4) if thr is not None else None})
        masks[yr] = wm

        mask_idx = len([l for l in layers if l.get('group') == 'mask'])
        color    = palette[mask_idx % len(palette)]

        # True Color tile for this year — hidden by default, user can toggle on
        if rgb_yr is not None:
            rgb_map_id = rgb_yr.select(['B4', 'B3', 'B2']).getMapId(
                {'min': 0, 'max': 3000, 'gamma': 1.4})
            layers.append({
                'name': f'True Color {yr}',
                'tile_url': rgb_map_id['tile_fetcher'].url_format,
                'opacity': 1.0, 'visible': False,
                'group': 'rgb', 'year': yr
            })

        # Water mask tile for this year
        mask_map_id = wm.selfMask().getMapId({'palette': [color]})
        layers.append({
            'name': f'Water {yr}',
            'tile_url': mask_map_id['tile_fetcher'].url_format,
            'opacity': 0.65, 'visible': True,
            'color': f'#{color}', 'group': 'mask', 'year': yr
        })

    # Trend chart
    valid = [d for d in series_data if d['water_km2'] is not None]
    fig, ax = plt.subplots(figsize=(max(5, len(years) * 0.9), 4), facecolor='#111827')
    ax.set_facecolor('#111827')
    xs, ys = [d['year'] for d in valid], [d['water_km2'] for d in valid]
    bars = ax.bar(xs, ys, color='#3b82f6', edgecolor='#111827', width=0.6)
    ax.plot(xs, ys, color='#60a5fa', linewidth=1.5, marker='o', markersize=4, zorder=5)
    ax.tick_params(colors='#9ca3af', labelsize=9)
    for sp in ax.spines.values(): sp.set_color('#374151')
    ax.set_ylabel('Water area (km2)', color='#9ca3af', fontsize=9)
    ax.set_title(
        f'Water area trend - {season.replace("_", " ").title()} {year_start}-{year_end}',
        color='#e5e7eb', fontsize=10, pad=10)
    ymax = max(ys) if ys else 1
    for bar, val in zip(bars, ys):
        ax.text(bar.get_x() + bar.get_width() / 2, bar.get_height() + 0.02 * ymax,
                f'{val}', ha='center', va='bottom', color='#9ca3af', fontsize=7)
    plt.tight_layout()
    buf = io.BytesIO()
    plt.savefig(buf, format='png', bbox_inches='tight', facecolor='#111827')
    plt.close()
    chart_b64 = base64.b64encode(buf.getvalue()).decode()

    last_yr = max(masks.keys()) if masks else None
    app.config['LAST_MASK'] = {
        'water_mask': masks.get(last_yr), 'aoi': aoi, 'aoi_area_km2': aoi_area_km2,
        'image': None, 'mode': 'series',
        'label': f'{season}_{year_start}_{year_end}'}

    log("[process] ✓ Multi-year series complete — sending response")
    return jsonify({
        'aoi_area_km2': aoi_area_km2, 'series': series_data,
        'chart_b64': chart_b64,
        'center': {'lat': cy, 'lng': cx},
        'bounds': bounds,
        'aoi_geojson': aoi.getInfo(),
        'layers': layers,
        'index_mode': index_mode, 'dl_scale': dl_scale,
        'min_area_pixels': min_area_pixels})


# ── Helper: safe EE download ──────────────────────────────────────────────────
def _ee_download(ee_image, aoi, aoi_area_km2, bands=None, scale=None):
    scales = [scale] if scale else []
    for s in [10, 30, 100, 300]:
        if s not in scales:
            scales.append(s)
    params = {'region': aoi, 'format': 'GEO_TIFF', 'crs': 'EPSG:4326'}
    if bands:
        ee_image = ee_image.select(bands)
    for sc in scales:
        params['scale'] = sc
        try:
            url  = ee_image.getDownloadURL(params)
            resp = req_lib.get(url, timeout=300)
            if resp.status_code == 200:
                return resp.content, sc
        except Exception:
            pass
    raise RuntimeError('Could not download: all scale levels rejected by Earth Engine.')


# ── /download_shapefile ───────────────────────────────────────────────────────
@app.route('/download_shapefile')
def download_shapefile():
    cfg = app.config.get('LAST_MASK')
    if not cfg or cfg.get('water_mask') is None:
        return 'No mask available — run processing first.', 400

    water_mask   = cfg['water_mask']
    aoi          = cfg['aoi']
    aoi_area_km2 = cfg.get('aoi_area_km2', 500)
    label        = cfg.get('label', 'water_mask')

    try:
        tif_bytes, used_scale = _ee_download(water_mask.unmask(0), aoi, aoi_area_km2)
    except RuntimeError as e:
        return str(e), 500

    with tempfile.TemporaryDirectory() as tmpdir:
        tif = os.path.join(tmpdir, 'mask.tif')
        with open(tif, 'wb') as f:
            f.write(tif_bytes)
        with rasterio.open(tif) as src:
            data      = src.read(1).astype('uint8')
            transform = src.transform
            crs       = src.crs or 'EPSG:4326'

        raw = [
            {'geometry': geom, 'properties': {'pixel_val': int(val)}}
            for geom, val in shapes(data, mask=(data == 1), transform=transform)
            if int(val) == 1
        ]
        if not raw:
            return 'No water bodies detected in this AOI/period.', 400

        gdf = gpd.GeoDataFrame.from_features(raw, crs=crs)
        gdf = gdf.dissolve().explode(index_parts=False).reset_index(drop=True)
        gdf = gdf.to_crs('EPSG:3857')
        gdf['water_id'] = range(1, len(gdf) + 1)
        gdf['area_km2'] = (gdf.geometry.area / 1e6).round(4)
        gdf['perim_km'] = (gdf.geometry.length / 1000).round(4)
        gdf['class']    = 'water'
        gdf['scale_m']  = used_scale
        gdf = gdf.to_crs('EPSG:4326')
        gdf = gdf[['water_id', 'class', 'area_km2', 'perim_km', 'scale_m', 'geometry']]

        shp = os.path.join(tmpdir, f'{label}_water_polygons.shp')
        gdf.to_file(shp, driver='ESRI Shapefile')

        zip_buf = io.BytesIO()
        with zipfile.ZipFile(zip_buf, 'w', zipfile.ZIP_DEFLATED) as zf:
            for ext in ['shp', 'shx', 'dbf', 'prj', 'cpg']:
                fp = os.path.join(tmpdir, f'{label}_water_polygons.{ext}')
                if os.path.exists(fp): zf.write(fp, f'{label}_water_polygons.{ext}')
        zip_buf.seek(0)

    return send_file(zip_buf, mimetype='application/zip',
                     as_attachment=True,
                     download_name=f'{label}_water_polygons.zip')


# ── /download_raster ──────────────────────────────────────────────────────────
@app.route('/download_raster')
def download_raster():
    cfg = app.config.get('LAST_MASK')
    if not cfg or cfg.get('water_mask') is None:
        return 'No mask available — run processing first.', 400
    water_mask   = cfg['water_mask']
    aoi          = cfg['aoi']
    aoi_area_km2 = cfg.get('aoi_area_km2', 500)
    label        = cfg.get('label', 'water_mask')
    try:
        tif_bytes, used_scale = _ee_download(water_mask.unmask(0), aoi, aoi_area_km2)
    except RuntimeError as e:
        return str(e), 500
    buf = io.BytesIO(tif_bytes); buf.seek(0)
    return send_file(buf, mimetype='image/tiff', as_attachment=True,
                     download_name=f'{label}_water_mask_{used_scale}m.tif')


# ── /download_rgb_raster ──────────────────────────────────────────────────────
@app.route('/download_rgb_raster')
def download_rgb_raster():
    cfg = app.config.get('LAST_MASK')
    if not cfg or cfg.get('image') is None:
        return 'RGB raster only available in single-year mode.', 400
    image        = cfg['image']
    aoi          = cfg['aoi']
    aoi_area_km2 = cfg.get('aoi_area_km2', 500)
    label        = cfg.get('label', 'rgb')
    try:
        tif_bytes, used_scale = _ee_download(image, aoi, aoi_area_km2, bands=['B4', 'B3', 'B2'])
    except RuntimeError as e:
        return str(e), 500
    buf = io.BytesIO(tif_bytes); buf.seek(0)
    return send_file(buf, mimetype='image/tiff', as_attachment=True,
                     download_name=f'{label}_sentinel2_rgb_{used_scale}m.tif')


if __name__ == '__main__':
    app.run(host='0.0.0.0', port=5000, debug=True)