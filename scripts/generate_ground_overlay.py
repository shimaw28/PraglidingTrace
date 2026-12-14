#!/usr/bin/env python3
"""
ParaTrace Local Real-Video Ground Texture Mapper (Apple Silicon MPS / CUDA / CPU)
Usage:
  .venv/bin/python scripts/generate_ground_overlay.py <flight_id> [--hfov 102] [--pitch -12] [--frames 140] [--size 2048]

Reads flights/<flight_id>/flight.json, track.igc, video_light.mp4, and local .cache/tiles DEM tiles,
masks out sky/wing/pilot via SegFormer-b0 on Apple Silicon MPS GPU, raycasts ground pixels onto DEM,
and saves ground_overlay.png + ground_overlay.json directly into the flight bundle.
"""
import argparse
import io
import json
import math
import sys
from datetime import datetime, timezone
from pathlib import Path

import cv2
import numpy as np
import requests
import torch
from PIL import Image
from scipy.ndimage import map_coordinates
from transformers import AutoImageProcessor, SegformerForSemanticSegmentation

EARTH_R = 6371000.0
MODEL_ID = 'nvidia/segformer-b0-finetuned-ade-512-512'
GROUND_CLASSES = np.array(
    [1, 3, 4, 6, 9, 11, 13, 16, 17, 21, 25, 26, 29, 34, 46, 52, 60, 68],
    dtype=np.int32,
)


def emit(stage: str, percent: int, **extra):
    payload = {'stage': stage, 'percent': int(percent), **extra}
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def lon2tx(lon: float, z: int) -> float:
    return ((lon + 180.0) / 360.0) * (2 ** z)


def lat2ty(lat: float, z: int) -> float:
    rad = math.radians(max(-85.0, min(85.0, lat)))
    return ((1.0 - math.log(math.tan(rad) + 1.0 / math.cos(rad)) / math.pi) / 2.0) * (2 ** z)


def tx2lon(x: float, z: int) -> float:
    return (x / (2 ** z)) * 360.0 - 180.0


def ty2lat(y: float, z: int) -> float:
    n = math.pi - 2.0 * math.pi * y / (2 ** z)
    return math.degrees(math.atan(0.5 * (math.exp(n) - math.exp(-n))))


def parse_igc(path: Path) -> np.ndarray:
    pts = []
    lad, lod = None, None
    with open(path, 'r', encoding='utf-8', errors='ignore') as f:
        for raw in f:
            line = raw.strip()
            if line.startswith('I'):
                cnt = int(line[1:3])
                for i in range(cnt):
                    b = 3 + i * 7
                    s, e, code = int(line[b:b + 2]) - 1, int(line[b + 2:b + 4]), line[b + 4:b + 7]
                    if code == 'LAD':
                        lad = (s, e)
                    if code == 'LOD':
                        lod = (s, e)
            elif line.startswith('B') and len(line) >= 35:
                hh, mm, ss = int(line[1:3]), int(line[3:5]), int(line[5:7])
                lat_d = int(line[7:9])
                lat_m_str = line[9:14] + (line[lad[0]:lad[1]] if lad and len(line) >= lad[1] else '')
                lat = lat_d + (int(lat_m_str) / (10 ** (len(lat_m_str) - 2))) / 60.0
                if line[14] == 'S':
                    lat = -lat
                lon_d = int(line[15:18])
                lon_m_str = line[18:23] + (line[lod[0]:lod[1]] if lod and len(line) >= lod[1] else '')
                lon = lon_d + (int(lon_m_str) / (10 ** (len(lon_m_str) - 2))) / 60.0
                if line[23] == 'W':
                    lon = -lon
                p_alt, g_alt = int(line[25:30]), int(line[30:35])
                alt = g_alt if g_alt > 0 else p_alt
                sec = hh * 3600 + mm * 60 + ss
                pts.append([sec, lat, lon, alt])
    if len(pts) < 10:
        raise RuntimeError('IGC file contains too few B records')
    arr = np.array(pts, dtype=np.float64)
    for i in range(1, len(arr)):
        if arr[i, 0] < arr[i - 1, 0] - 3600:
            arr[i:, 0] += 86400
    arr[:, 0] -= arr[0, 0]
    return arr


def load_dem_grid(cache_dir: Path, lats: np.ndarray, lons: np.ndarray, dem_z: int = 14):
    pad_lat = max(0.008, float(lats.max() - lats.min()) * 0.42)
    pad_lon = max(0.008, float(lons.max() - lons.min()) * 0.42)
    tx0 = math.floor(lon2tx(float(lons.min()) - pad_lon, dem_z))
    tx1 = math.floor(lon2tx(float(lons.max()) + pad_lon, dem_z))
    ty0 = math.floor(lat2ty(float(lats.max()) + pad_lat, dem_z))
    ty1 = math.floor(lat2ty(float(lats.min()) - pad_lat, dem_z))
    cols, rows = tx1 - tx0 + 1, ty1 - ty0 + 1
    dem_img = np.zeros((rows * 256, cols * 256, 3), dtype=np.float32)

    cache_dir.mkdir(parents=True, exist_ok=True)
    for ty in range(ty0, ty1 + 1):
        for tx in range(tx0, tx1 + 1):
            local_tile = cache_dir / f'dem_{dem_z}_{tx}_{ty}.png'
            tile_bytes = None
            if local_tile.exists():
                tile_bytes = local_tile.read_bytes()
            else:
                url = f'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{dem_z}/{tx}/{ty}.png'
                try:
                    r = requests.get(url, timeout=15)
                    if r.ok:
                        tile_bytes = r.content
                        local_tile.write_bytes(tile_bytes)
                except Exception:
                    pass
            if tile_bytes:
                tile = np.array(Image.open(io.BytesIO(tile_bytes)).convert('RGB'), dtype=np.float32)
                dem_img[(ty - ty0) * 256:(ty - ty0 + 1) * 256, (tx - tx0) * 256:(tx - tx0 + 1) * 256] = tile

    dem_elev = dem_img[:, :, 0] * 256.0 + dem_img[:, :, 1] + dem_img[:, :, 2] / 256.0 - 32768.0
    bounds = {
        'west_lon': tx2lon(tx0, dem_z),
        'east_lon': tx2lon(tx1 + 1, dem_z),
        'north_lat': ty2lat(ty0, dem_z),
        'south_lat': ty2lat(ty1 + 1, dem_z),
        'pad_lat': pad_lat,
        'pad_lon': pad_lon,
        'tx0': tx0,
        'ty0': ty0,
        'dem_z': dem_z,
    }
    return dem_elev, bounds


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('flight_id')
    parser.add_argument('--hfov', type=float, default=102.0)
    parser.add_argument('--pitch', type=float, default=-12.0)
    parser.add_argument('--frames', type=int, default=140)
    parser.add_argument('--size', type=int, default=2048)
    args = parser.parse_args()

    root_dir = Path(__file__).resolve().parent.parent
    bundle_dir = root_dir / 'flights' / args.flight_id
    cache_dir = root_dir / '.cache' / 'tiles'
    manifest_path = bundle_dir / 'flight.json'

    if not manifest_path.exists():
        raise FileNotFoundError(f'flight.json not found for {args.flight_id}')

    manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
    igc_name = manifest.get('files', {}).get('igc')
    vid_name = manifest.get('files', {}).get('video')
    if not igc_name or not vid_name:
        raise RuntimeError('Both IGC and video are required to generate real-video ground overlay')

    igc_path = bundle_dir / igc_name
    vid_path = bundle_dir / vid_name
    video_offset_sec = float(manifest.get('offsetSec') or 0.0)

    emit('parsing_dem', 5)
    track = parse_igc(igc_path)
    t_sec, lats, lons, alts = track[:, 0], track[:, 1], track[:, 2], track[:, 3]
    center_lat = 0.5 * float(lats.min() + lats.max())
    center_lon = 0.5 * float(lons.min() + lons.max())
    cos_lat = math.cos(math.radians(center_lat))

    xs = np.radians(lons - center_lon) * EARTH_R * cos_lat
    ys = np.radians(lats - center_lat) * EARTH_R
    vx = np.gradient(xs, t_sec)
    vy = np.gradient(ys, t_sec)
    speed_ms = np.hypot(vx, vy)
    headings = (np.degrees(np.arctan2(vx, vy)) + 360.0) % 360.0
    dhead = ((np.diff(headings, prepend=headings[0]) + 180.0) % 360.0) - 180.0
    turn_rad = np.radians(dhead / np.maximum(0.5, np.gradient(t_sec)))
    bank_deg = np.clip(np.degrees(np.arctan((speed_ms * turn_rad) / 9.80665)), -60.0, 60.0)

    dem_elev, dem_b = load_dem_grid(cache_dir, lats, lons, dem_z=14)
    dem_z, tx0, ty0 = dem_b['dem_z'], dem_b['tx0'], dem_b['ty0']

    def sample_dem_enu(e_m, n_m):
        lon = center_lon + np.degrees(e_m / (EARTH_R * cos_lat))
        lat = center_lat + np.degrees(n_m / EARTH_R)
        fx = ((lon + 180.0) / 360.0 * (2 ** dem_z) - tx0) * 256.0 - 0.5
        rad = np.radians(np.clip(lat, -85.0, 85.0))
        fy = ((1.0 - np.log(np.tan(rad) + 1.0 / np.cos(rad)) / math.pi) / 2.0 * (2 ** dem_z) - ty0) * 256.0 - 0.5
        return map_coordinates(dem_elev, [fy, fx], order=1, mode='nearest')

    track_gnd = sample_dem_enu(xs, ys)
    track_agl = np.maximum(0.0, alts - track_gnd)

    # Select device (Apple Silicon MPS -> CUDA -> CPU)
    emit('loading_model', 12)
    if torch.backends.mps.is_available():
        device = 'mps'
    elif torch.cuda.is_available():
        device = 'cuda'
    else:
        device = 'cpu'

    processor = AutoImageProcessor.from_pretrained(MODEL_ID)
    seg_model = SegformerForSemanticSegmentation.from_pretrained(MODEL_ID).to(device).eval()

    out_size = int(args.size)
    out_w_lon = max(dem_b['west_lon'], float(lons.min()) - dem_b['pad_lon'] * 0.72)
    out_e_lon = min(dem_b['east_lon'], float(lons.max()) + dem_b['pad_lon'] * 0.72)
    out_n_lat = min(dem_b['north_lat'], float(lats.max()) + dem_b['pad_lat'] * 0.72)
    out_s_lat = max(dem_b['south_lat'], float(lats.min()) - dem_b['pad_lat'] * 0.72)

    out_tx0, out_tx1 = lon2tx(out_w_lon, 16), lon2tx(out_e_lon, 16)
    out_ty0, out_ty1 = lat2ty(out_n_lat, 16), lat2ty(out_s_lat, 16)

    accum_rgb = np.zeros((out_size, out_size, 3), dtype=np.float64)
    accum_w = np.zeros((out_size, out_size), dtype=np.float64)

    cap = cv2.VideoCapture(str(vid_path))
    fps = cap.get(cv2.CAP_PROP_FPS) or 25.0
    vid_dur = (cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0) / fps

    valid_mask = (track_agl >= 22.0) & (np.abs(bank_deg) <= 28.0) & (speed_ms >= 3.5)
    valid_ts = t_sec[valid_mask]
    if len(valid_ts) < 10:
        valid_ts = t_sec[5:-5]

    n_target = min(int(args.frames), len(valid_ts))
    sample_ts = valid_ts[np.linspace(0, len(valid_ts) - 1, n_target).astype(int)]

    proj_w, proj_h = 320, 180
    hfov = math.radians(args.hfov)
    fx_cam = (proj_w * 0.5) / math.tan(hfov * 0.5)
    fy_cam = fx_cam
    uu, vv = np.meshgrid(np.arange(proj_w, dtype=np.float32), np.arange(proj_h, dtype=np.float32))
    cam_rx = (uu - proj_w * 0.5) / fx_cam
    cam_ry = np.ones_like(cam_rx)
    cam_rz = -(vv - proj_h * 0.5) / fy_cam
    norm = np.sqrt(cam_rx ** 2 + cam_ry ** 2 + cam_rz ** 2)
    cam_dirs = np.stack([cam_rx / norm, cam_ry / norm, cam_rz / norm], axis=-1)
    center_w = np.exp(
        -1.2 * (((uu - proj_w * 0.5) / (proj_w * 0.5)) ** 2 + ((vv - proj_h * 0.5) / (proj_h * 0.5)) ** 2)
    )
    ray_steps = np.geomspace(25.0, 1400.0, 44).astype(np.float32)

    used_frames = 0
    emit('projecting', 20, device=device, total=len(sample_ts))

    for idx_f, ft in enumerate(sample_ts):
        vt = float(ft) + video_offset_sec
        if vt < 0 or vt >= vid_dur:
            continue
        cap.set(cv2.CAP_PROP_POS_MSEC, vt * 1000.0)
        ok, bgr = cap.read()
        if not ok:
            continue

        rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
        small = cv2.resize(rgb, (proj_w, proj_h), interpolation=cv2.INTER_AREA)

        inputs = processor(images=Image.fromarray(small), return_tensors='pt')
        inputs = {k: v.to(device) for k, v in inputs.items()}
        with torch.no_grad():
            logits = seg_model(**inputs).logits
        up = torch.nn.functional.interpolate(
            logits.float(), size=(proj_h, proj_w), mode='bilinear', align_corners=False
        )
        seg = up.argmax(dim=1)[0].cpu().numpy()

        gnd_mask = np.isin(seg, GROUND_CLASSES)
        gnd_mask = cv2.erode(gnd_mask.astype(np.uint8), np.ones((5, 5), np.uint8), iterations=1) > 0
        if gnd_mask.sum() < 350:
            continue

        edge_dist = cv2.distanceTransform(gnd_mask.astype(np.uint8), cv2.DIST_L2, 3)
        edge_w = np.clip(edge_dist / 12.0, 0.0, 1.0)

        ce = float(np.interp(ft, t_sec, xs))
        cn = float(np.interp(ft, t_sec, ys))
        ca = float(np.interp(ft, t_sec, alts))
        i_hi = min(len(t_sec) - 1, int(np.searchsorted(t_sec, ft)))
        yaw = math.radians(float(headings[i_hi]))
        pitch = math.radians(args.pitch)
        roll = math.radians(float(bank_deg[i_hi]) * 0.65)

        cr, sr = math.cos(roll), math.sin(roll)
        cp, sp = math.cos(pitch), math.sin(pitch)
        cy, sy = math.cos(yaw), math.sin(yaw)
        r_roll = np.array([[cr, 0, sr], [0, 1, 0], [-sr, 0, cr]])
        r_pitch = np.array([[1, 0, 0], [0, cp, -sp], [0, sp, cp]])
        r_yaw = np.array([[cy, sy, 0], [-sy, cy, 0], [0, 0, 1]])
        rot = r_yaw @ r_pitch @ r_roll

        dirs_w = cam_dirs[gnd_mask] @ rot.T
        colors = small[gnd_mask].astype(np.float64)
        pix_w = (center_w[gnd_mask] * edge_w[gnd_mask]).astype(np.float64)

        down = dirs_w[:, 2] < -0.17
        dirs_w, colors, pix_w = dirs_w[down], colors[down], pix_w[down]
        if len(dirs_w) < 100:
            continue

        m_cnt = len(dirs_w)
        hit_t = np.full(m_cnt, -1.0, dtype=np.float32)
        prev_diff = None
        prev_t = 0.0
        for step_t in ray_steps:
            active = hit_t < 0
            if not np.any(active):
                break
            pe = ce + dirs_w[:, 0] * step_t
            pn = cn + dirs_w[:, 1] * step_t
            pz = ca + dirs_w[:, 2] * step_t
            diff = pz - sample_dem_enu(pe, pn)
            if prev_diff is not None:
                crossed = active & (diff <= 0.0) & (prev_diff > 0.0)
                if np.any(crossed):
                    frac = prev_diff[crossed] / np.maximum(1e-3, prev_diff[crossed] - diff[crossed])
                    hit_t[crossed] = prev_t + frac * (step_t - prev_t)
            prev_diff = diff
            prev_t = step_t

        ok_hit = hit_t > 0
        if not np.any(ok_hit):
            continue

        he = ce + dirs_w[ok_hit, 0] * hit_t[ok_hit]
        hn = cn + dirs_w[ok_hit, 1] * hit_t[ok_hit]
        hlon = center_lon + np.degrees(he / (EARTH_R * cos_lat))
        hlat = center_lat + np.degrees(hn / EARTH_R)

        htx = ((hlon + 180.0) / 360.0) * (2 ** 16)
        hrad = np.radians(np.clip(hlat, -85.0, 85.0))
        hty = ((1.0 - np.log(np.tan(hrad) + 1.0 / np.cos(hrad)) / math.pi) / 2.0) * (2 ** 16)

        px = np.round((htx - out_tx0) / (out_tx1 - out_tx0) * (out_size - 1)).astype(np.int32)
        py = np.round((hty - out_ty0) / (out_ty1 - out_ty0) * (out_size - 1)).astype(np.int32)
        in_b = (px >= 0) & (px < out_size) & (py >= 0) & (py < out_size)
        if not np.any(in_b):
            continue

        px, py = px[in_b], py[in_b]
        w_final = pix_w[ok_hit][in_b] * (-dirs_w[ok_hit, 2][in_b]) / np.maximum(60.0, hit_t[ok_hit][in_b])
        c_final = colors[ok_hit][in_b]

        np.add.at(accum_w, (py, px), w_final)
        for ch in range(3):
            np.add.at(accum_rgb[:, :, ch], (py, px), c_final[:, ch] * w_final)

        used_frames += 1
        if (idx_f + 1) % 8 == 0 or idx_f == len(sample_ts) - 1:
            pct = 20 + int(((idx_f + 1) / max(1, len(sample_ts))) * 70)
            emit('projecting', pct, done=idx_f + 1, total=len(sample_ts), used=used_frames)

    cap.release()

    emit('blending', 92)
    w_blur = cv2.GaussianBlur(accum_w.astype(np.float32), (9, 9), 2.2)
    rgb_blur = np.zeros((out_size, out_size, 3), dtype=np.float32)
    for ch in range(3):
        rgb_blur[:, :, ch] = cv2.GaussianBlur(accum_rgb[:, :, ch].astype(np.float32), (9, 9), 2.2)

    valid_px = w_blur > 1e-4
    rgba = np.zeros((out_size, out_size, 4), dtype=np.uint8)
    for ch in range(3):
        out_c = np.zeros((out_size, out_size), dtype=np.float32)
        out_c[valid_px] = np.clip(rgb_blur[:, :, ch][valid_px] / w_blur[valid_px], 0, 255)
        rgba[:, :, ch] = out_c.astype(np.uint8)

    if np.any(valid_px):
        ref_w = float(np.percentile(w_blur[valid_px], 65))
        alpha = np.clip(w_blur / max(ref_w * 0.35, 1e-5), 0.0, 1.0)
        rgba[:, :, 3] = (alpha * 255.0).astype(np.uint8)

    coverage_pct = round(float(np.mean(rgba[:, :, 3] > 32) * 100.0), 1)
    out_png = bundle_dir / 'ground_overlay.png'
    out_json = bundle_dir / 'ground_overlay.json'
    Image.fromarray(rgba, mode='RGBA').save(out_png, optimize=True)

    meta = {
        'version': 1,
        'source': f'local-{device}-segformer-dem-ortho',
        'generatedAt': datetime.now(timezone.utc).isoformat(),
        'bounds': {
            'westLon': float(out_w_lon),
            'eastLon': float(out_e_lon),
            'northLat': float(out_n_lat),
            'southLat': float(out_s_lat),
        },
        'width': out_size,
        'height': out_size,
        'framesUsed': int(used_frames),
        'coveragePct': coverage_pct,
    }
    out_json.write_text(json.dumps(meta, indent=2), encoding='utf-8')

    # Update flight.json automatically
    manifest.setdefault('files', {})
    manifest['files']['groundOverlay'] = 'ground_overlay.png'
    manifest['files']['groundOverlayMeta'] = 'ground_overlay.json'
    manifest['groundOverlayMeta'] = meta
    manifest['updatedAt'] = datetime.now(timezone.utc).isoformat()
    manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False), encoding='utf-8')

    emit('done', 100, coveragePct=coverage_pct, framesUsed=used_frames, device=device)


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        print(json.dumps({'stage': 'error', 'error': str(exc)}, ensure_ascii=False), file=sys.stderr, flush=True)
        sys.exit(1)
