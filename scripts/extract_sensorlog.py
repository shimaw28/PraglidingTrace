#!/usr/bin/env python3
"""
Extract rich 10Hz IMU + Orientation + Barometer + Linear Accel + Metadata JSON
from one or more iPhone/Android Sensor Logger ZIP or CSV files.

Supports:
  - 1 long SensorLog covering multiple flights (auto-trims to IGC [start_ms, end_ms] window!)
  - Multiple SensorLog files for a single flight (merges chronologically by UTC epoch)
  - Orientation.csv (roll, pitch, yaw in deg)
  - Barometer.csv (pressure in hPa, relativeAltitude in m, computed baroVario in m/s)
  - Accelerometer.csv (gravity-removed linear surge acceleration on iOS)
  - AccelerometerUncalibrated.csv / TotalAcceleration.csv (total G-load with gravity)
  - Gyroscope.csv (angular rates in deg/s)
  - Metadata.csv (device model, platform version)

Usage:
  python3 scripts/extract_sensorlog.py --out <output_10hz.json> [--start-ms <ms>] [--end-ms <ms>] [--margin-sec 60] <in1> [in2 ...]
  (Backwards-compatible positional form: extract_sensorlog.py <input> <output>)
"""
import argparse
import csv
import io
import json
import math
import sys
import zipfile
from pathlib import Path

TARGET_HZ = 10.0


def parse_csv_rows(text: str):
    reader = csv.DictReader(io.StringIO(text.lstrip('\ufeff')))
    if not reader.fieldnames:
        return [], {}
    fields = {f.strip().lower(): f for f in reader.fieldnames if f}
    return list(reader), fields


def get_float(row, fields, candidates, default=None):
    for c in candidates:
        key = fields.get(c)
        if key is not None:
            val = row.get(key)
            if val is not None and val != '':
                try:
                    return float(val)
                except ValueError:
                    pass
    return default


def raw_time_to_epoch_sec(raw_time: float):
    if raw_time > 1e16:
        return raw_time / 1e9
    if raw_time > 1e11:
        return raw_time / 1e3
    if raw_time > 1e8:
        return raw_time
    return None


def extract_cols(rows, fields, col_groups):
    """Extract list of (t_sec, vals_tuple, is_epoch) for each group of candidate column names."""
    if not rows:
        return []

    first_epoch = None
    first_elapsed = None
    for row in rows[:20]:
        rt = get_float(row, fields, ['time', 'timestamp', 'epoch'])
        if rt is not None:
            ep = raw_time_to_epoch_sec(rt)
            if ep is not None:
                first_epoch = ep
                first_elapsed = get_float(row, fields, ['seconds_elapsed', 'elapsed', 't', 'time_sec'])
                break

    pts = []
    for row in rows:
        vals = []
        ok = True
        for candidates in col_groups:
            v = get_float(row, fields, candidates)
            if v is None:
                ok = False
                break
            vals.append(v)
        if not ok:
            continue

        rt = get_float(row, fields, ['time', 'timestamp', 'epoch'])
        ep = raw_time_to_epoch_sec(rt) if rt is not None else None
        sec = get_float(row, fields, ['seconds_elapsed', 'elapsed', 't', 'time_sec'])

        if ep is not None:
            pts.append((ep, tuple(vals), True))
        elif first_epoch is not None and sec is not None and first_elapsed is not None:
            pts.append((first_epoch + (sec - first_elapsed), tuple(vals), True))
        elif sec is not None:
            pts.append((sec, tuple(vals), False))

    return pts


def load_from_zip(zip_path: Path):
    res = {
        'acc': [],
        'lin_acc': [],
        'gyro': [],
        'orient': [],
        'baro': [],
        'meta': {},
    }
    with zipfile.ZipFile(zip_path, 'r') as zf:
        names = [n for n in zf.namelist() if not n.startswith('__MACOSX')]
        by_lower = {Path(n).name.lower(): n for n in names if n.lower().endswith('.csv')}

        # Metadata.csv
        if 'metadata.csv' in by_lower:
            rows, fields = parse_csv_rows(zf.read(by_lower['metadata.csv']).decode('utf-8', errors='ignore'))
            if rows:
                r0 = rows[0]
                dev = r0.get(fields.get('device name', ''), '')
                plat = r0.get(fields.get('platform', ''), '')
                pver = r0.get(fields.get('platform version', ''), '')
                if dev:
                    res['meta']['device'] = dev.strip()
                if plat:
                    res['meta']['platform'] = plat.strip()
                if pver:
                    res['meta']['platformVersion'] = pver.strip()

        # Total acceleration (with gravity): prefer TotalAcceleration -> AccelerometerUncalibrated -> Accelerometer
        acc_name = (
            by_lower.get('totalacceleration.csv')
            or by_lower.get('accelerometeruncalibrated.csv')
            or by_lower.get('accelerometer.csv')
        )
        if acc_name:
            rows, fields = parse_csv_rows(zf.read(acc_name).decode('utf-8', errors='ignore'))
            res['acc'] = extract_cols(rows, fields, [['x'], ['y'], ['z']])

        # Linear acceleration (gravity-removed on iOS Sensor Logger = Accelerometer.csv when Uncalibrated also exists)
        if 'accelerometer.csv' in by_lower and acc_name != by_lower['accelerometer.csv']:
            rows, fields = parse_csv_rows(zf.read(by_lower['accelerometer.csv']).decode('utf-8', errors='ignore'))
            res['lin_acc'] = extract_cols(rows, fields, [['x'], ['y'], ['z']])

        # Gyroscope
        gyro_name = by_lower.get('gyroscope.csv') or by_lower.get('gyroscopeuncalibrated.csv')
        if gyro_name:
            rows, fields = parse_csv_rows(zf.read(gyro_name).decode('utf-8', errors='ignore'))
            res['gyro'] = extract_cols(rows, fields, [['x'], ['y'], ['z']])

        # Orientation (roll, pitch, yaw in radians)
        if 'orientation.csv' in by_lower:
            rows, fields = parse_csv_rows(zf.read(by_lower['orientation.csv']).decode('utf-8', errors='ignore'))
            res['orient'] = extract_cols(rows, fields, [['roll'], ['pitch'], ['yaw']])

        # Barometer (pressure hPa, relativeAltitude m)
        if 'barometer.csv' in by_lower:
            rows, fields = parse_csv_rows(zf.read(by_lower['barometer.csv']).decode('utf-8', errors='ignore'))
            res['baro'] = extract_cols(
                rows,
                fields,
                [['pressure'], ['relativealtitude', 'relative_altitude', 'altitude']],
            )

    return res


def load_from_csv(csv_path: Path):
    text = csv_path.read_text(encoding='utf-8', errors='ignore')
    rows, fields = parse_csv_rows(text)
    acc = extract_cols(rows, fields, [['accx', 'acc_x', 'ax', 'x'], ['accy', 'acc_y', 'ay', 'y'], ['accz', 'acc_z', 'az', 'z']])
    gyro = extract_cols(rows, fields, [['gyrox', 'gyro_x', 'gx'], ['gyroy', 'gyro_y', 'gy'], ['gyroz', 'gyro_z', 'gz']])
    return {'acc': acc, 'lin_acc': [], 'gyro': gyro, 'orient': [], 'baro': [], 'meta': {}}


def filter_and_sort(raw_list, has_epoch, win_start=None, win_end=None):
    pts = [(t, v) for t, v, ep in raw_list if (ep if has_epoch else True)]
    pts.sort(key=lambda r: r[0])
    if win_start is not None and win_end is not None:
        win = [p for p in pts if win_start <= p[0] <= win_end]
        if len(win) >= 3:
            return win, True
    return pts, False


def detect_accel_in_ms2(pts):
    if not pts:
        return False
    step = max(1, len(pts) // 200)
    mags = [math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]) for _, v in pts[::step]]
    mags.sort()
    return mags[len(mags) // 2] > 3.5


def detect_gyro_in_rad(pts):
    if not pts:
        return True
    step = max(1, len(pts) // 400)
    mags = [max(abs(v[0]), abs(v[1]), abs(v[2])) for _, v in pts[::step]]
    mags.sort()
    p98 = mags[int(len(mags) * 0.98)] if mags else 0.0
    return p98 < 25.0


def bucket_resample_nd(pts, t0, n_bins, ndim, hz=TARGET_HZ):
    sums = [[0.0] * n_bins for _ in range(ndim)]
    cnt = [0] * n_bins
    for t, vals in pts:
        idx = int(round((t - t0) * hz))
        if 0 <= idx < n_bins:
            for d in range(ndim):
                sums[d][idx] += vals[d]
            cnt[idx] += 1

    out = [[0.0] * n_bins for _ in range(ndim)]
    last = [0.0] * ndim
    # Initialize 'last' from first non-empty bin
    for i in range(n_bins):
        if cnt[i] > 0:
            last = [sums[d][i] / cnt[i] for d in range(ndim)]
            break
    for i in range(n_bins):
        if cnt[i] > 0:
            last = [sums[d][i] / cnt[i] for d in range(ndim)]
        for d in range(ndim):
            out[d][i] = last[d]
    return out


def interp_resample_nd(pts, t0, n_bins, ndim, hz=TARGET_HZ):
    """Linear interpolation for lower-rate sensors like 1Hz Barometer -> smooth 10Hz."""
    if not pts:
        return [[0.0] * n_bins for _ in range(ndim)]
    out = [[0.0] * n_bins for _ in range(ndim)]
    j = 0
    m = len(pts)
    for i in range(n_bins):
        ti = t0 + i / hz
        while j + 1 < m and pts[j + 1][0] <= ti:
            j += 1
        if ti <= pts[0][0] or m == 1:
            for d in range(ndim):
                out[d][i] = pts[0][1][d]
        elif j + 1 >= m:
            for d in range(ndim):
                out[d][i] = pts[-1][1][d]
        else:
            t_a, v_a = pts[j]
            t_b, v_b = pts[j + 1]
            dt = t_b - t_a
            frac = (ti - t_a) / dt if dt > 1e-6 else 0.0
            for d in range(ndim):
                out[d][i] = v_a[d] + (v_b[d] - v_a[d]) * frac
    return out


def main():
    if len(sys.argv) == 3 and not sys.argv[1].startswith('-'):
        in_paths = [Path(sys.argv[1])]
        out_path = Path(sys.argv[2])
        start_ms = None
        end_ms = None
        margin_sec = 60.0
    else:
        ap = argparse.ArgumentParser()
        ap.add_argument('--out', required=True)
        ap.add_argument('--start-ms', type=float, default=None)
        ap.add_argument('--end-ms', type=float, default=None)
        ap.add_argument('--margin-sec', type=float, default=60.0)
        ap.add_argument('inputs', nargs='+')
        args = ap.parse_args()
        in_paths = [Path(p) for p in args.inputs]
        out_path = Path(args.out)
        start_ms = args.start_ms
        end_ms = args.end_ms
        margin_sec = float(args.margin_sec)

    merged = {'acc': [], 'lin_acc': [], 'gyro': [], 'orient': [], 'baro': [], 'meta': {}}
    for p in in_paths:
        if not p.exists():
            continue
        part = load_from_zip(p) if p.suffix.lower() == '.zip' else load_from_csv(p)
        for k in ('acc', 'lin_acc', 'gyro', 'orient', 'baro'):
            merged[k].extend(part[k])
        merged['meta'].update(part['meta'])

    if len(merged['acc']) < 10 and len(merged['gyro']) < 10:
        print('No usable accelerometer or gyroscope samples found in SensorLog file(s)', file=sys.stderr)
        sys.exit(2)

    has_epoch = any(p[2] for p in merged['acc']) or any(p[2] for p in merged['gyro'])
    win_start = (start_ms / 1000.0 - margin_sec) if (has_epoch and start_ms and end_ms and end_ms > start_ms) else None
    win_end = (end_ms / 1000.0 + margin_sec) if (has_epoch and start_ms and end_ms and end_ms > start_ms) else None

    acc_pts, trim_acc = filter_and_sort(merged['acc'], has_epoch, win_start, win_end)
    gyro_pts, trim_gyro = filter_and_sort(merged['gyro'], has_epoch, win_start, win_end)
    lin_pts, _ = filter_and_sort(merged['lin_acc'], has_epoch, win_start, win_end)
    ori_pts, _ = filter_and_sort(merged['orient'], has_epoch, win_start, win_end)
    baro_pts, _ = filter_and_sort(merged['baro'], has_epoch, win_start, win_end)
    trimmed = trim_acc or trim_gyro

    t_mins = [arr[0][0] for arr in (acc_pts, gyro_pts) if arr]
    t_maxs = [arr[-1][0] for arr in (acc_pts, gyro_pts) if arr]
    t0 = min(t_mins)
    t1 = max(t_maxs)
    dur = t1 - t0
    if dur <= 0.1:
        print('SensorLog duration too short', file=sys.stderr)
        sys.exit(2)

    n = max(1, int(math.floor(dur * TARGET_HZ)) + 1)
    acc_scale = (1.0 / 9.80665) if detect_accel_in_ms2(acc_pts) else 1.0
    gyro_scale = (180.0 / math.pi) if detect_gyro_in_rad(gyro_pts) else 1.0

    ax_b, ay_b, az_b = bucket_resample_nd(acc_pts, t0, n, 3, TARGET_HZ) if acc_pts else ([0.0] * n, [0.0] * n, [1.0] * n)
    gx_b, gy_b, gz_b = bucket_resample_nd(gyro_pts, t0, n, 3, TARGET_HZ) if gyro_pts else ([0.0] * n, [0.0] * n, [0.0] * n)

    t_out = [round(i / TARGET_HZ, 2) for i in range(n)]
    ax_out = [round(ax_b[i] * acc_scale, 4) for i in range(n)]
    ay_out = [round(ay_b[i] * acc_scale, 4) for i in range(n)]
    az_out = [round(az_b[i] * acc_scale, 4) for i in range(n)]
    gx_out = [round(gx_b[i] * gyro_scale, 3) for i in range(n)]
    gy_out = [round(gy_b[i] * gyro_scale, 3) for i in range(n)]
    gz_out = [round(gz_b[i] * gyro_scale, 3) for i in range(n)]
    g_out = [round(math.sqrt(ax_out[i] ** 2 + ay_out[i] ** 2 + az_out[i] ** 2), 4) for i in range(n)]

    device_label = merged['meta'].get('device')
    cam_label = f'{device_label} (Sensor Logger)' if device_label else 'Sensor Logger'

    stats = {
        'minG': round(min(g_out), 2),
        'maxG': round(max(g_out), 2),
    }

    payload = {
        'camera': cam_label,
        'deviceMeta': merged['meta'],
        'sourceFiles': [p.name for p in in_paths],
        'trimmedToFlight': trimmed,
        'sampleRateHz': TARGET_HZ,
        'durationSec': round(dur, 2),
        'startUtcMs': int(round(t0 * 1000.0)) if has_epoch else None,
        't': t_out,
        'ax': ax_out,
        'ay': ay_out,
        'az': az_out,
        'gx': gx_out,
        'gy': gy_out,
        'gz': gz_out,
        'g': g_out,
        'stats': stats,
    }

    # Optional: Linear Acceleration (surge / bump magnitude in G)
    if len(lin_pts) >= 10:
        # Gravity-removed linear acceleration has near-zero median, so check 99th percentile (>3.5 => m/s^2)
        step_l = max(1, len(lin_pts) // 400)
        lin_mags = sorted(math.sqrt(v[0] ** 2 + v[1] ** 2 + v[2] ** 2) for _, v in lin_pts[::step_l])
        p99 = lin_mags[int(len(lin_mags) * 0.99)] if lin_mags else 0.0
        lin_scale = (1.0 / 9.80665) if (p99 > 3.5 or merged['meta'].get('platform', '').lower() == 'ios') else 1.0
        lx, ly, lz = bucket_resample_nd(lin_pts, t0, n, 3, TARGET_HZ)
        lin_g = [round(math.sqrt((lx[i] * lin_scale) ** 2 + (ly[i] * lin_scale) ** 2 + (lz[i] * lin_scale) ** 2), 3) for i in range(n)]
        payload['linAccG'] = lin_g
        stats['maxLinAccG'] = round(max(lin_g), 2)

    # Optional: Orientation (Roll, Pitch, Yaw in degrees)
    if len(ori_pts) >= 10:
        # Unwrap yaw (rad) before resampling so +/-pi wrap doesn't glitch
        unwrapped_ori = []
        prev_yaw = ori_pts[0][1][2]
        yaw_off = 0.0
        for t, (r, p, y) in ori_pts:
            dy = y - prev_yaw
            if dy > math.pi:
                yaw_off -= 2 * math.pi
            elif dy < -math.pi:
                yaw_off += 2 * math.pi
            prev_yaw = y
            unwrapped_ori.append((t, (r, p, y + yaw_off)))

        r_rad, p_rad, y_rad = bucket_resample_nd(unwrapped_ori, t0, n, 3, TARGET_HZ)
        rad2deg = 180.0 / math.pi
        roll_raw = [r * rad2deg for r in r_rad]
        pitch_raw = [p * rad2deg for p in p_rad]
        yaw_deg = [round(((y * rad2deg) % 360.0 + 360.0) % 360.0, 1) for y in y_rad]

        # Estimate steady-flight neutral trim (median of middle 60%) and wrap delta to [-180, 180]
        i0, i1 = int(n * 0.2), max(int(n * 0.2) + 1, int(n * 0.8))
        roll_med = sorted(roll_raw[i0:i1])[(i1 - i0) // 2]
        pitch_med = sorted(pitch_raw[i0:i1])[(i1 - i0) // 2]
        wrap180 = lambda d: ((d + 180.0) % 360.0) - 180.0
        roll_rel = [round(wrap180(r - roll_med), 1) for r in roll_raw]
        pitch_rel = [round(wrap180(p - pitch_med), 1) for p in pitch_raw]

        payload['rollDeg'] = roll_rel
        payload['pitchDeg'] = pitch_rel
        payload['yawDeg'] = yaw_deg
        stats['maxAbsRollDeg'] = round(max(abs(x) for x in roll_rel), 1)
        stats['maxAbsPitchDeg'] = round(max(abs(x) for x in pitch_rel), 1)

    # Optional: Barometer (Pressure hPa, Relative Alt m, Smooth Baro Vario m/s)
    if len(baro_pts) >= 3:
        pres_b, ralt_b = interp_resample_nd(baro_pts, t0, n, 2, TARGET_HZ)
        # Re-zero relative altitude to start of flight window
        alt0 = ralt_b[0]
        ralt_rel = [round(a - alt0, 1) for a in ralt_b]
        pres_out = [round(p, 2) for p in pres_b]

        # Smooth barometric vario using +/- 1.5s central difference (3.0s window)
        half_w = int(round(1.5 * TARGET_HZ))
        baro_vario = []
        for i in range(n):
            a0 = max(0, i - half_w)
            a1 = min(n - 1, i + half_w)
            dt_v = (a1 - a0) / TARGET_HZ
            v = (ralt_b[a1] - ralt_b[a0]) / dt_v if dt_v > 0.2 else 0.0
            baro_vario.append(round(max(-15.0, min(15.0, v)), 2))

        payload['pressureHpa'] = pres_out
        payload['baroRelAlt'] = ralt_rel
        payload['baroVario'] = baro_vario
        stats['minPressureHpa'] = round(min(pres_out), 2)
        stats['maxPressureHpa'] = round(max(pres_out), 2)
        stats['maxBaroVario'] = round(max(baro_vario), 2)
        stats['minBaroVario'] = round(min(baro_vario), 2)

    out_path.write_text(json.dumps(payload, separators=(',', ':')), encoding='utf-8')
    print(json.dumps({
        'ok': True,
        'device': cam_label,
        'samples': n,
        'durationSec': round(dur, 2),
        'startUtcMs': payload['startUtcMs'],
        'trimmedToFlight': trimmed,
        'hasOrientation': 'rollDeg' in payload,
        'hasBarometer': 'pressureHpa' in payload,
        'hasLinearAccel': 'linAccG' in payload,
        'stats': stats,
    }))


if __name__ == '__main__':
    main()
