"""
Extract Insta360 v3 trailer IMU (Accelerometer + Gyroscope) data from source MP4/INSV files.
Outputs:
  1. data/imu_<prefix>_100hz.csv.gz  (100 Hz antialiased full archive, ~3-4 MB)
  2. data/imu_<prefix>_10hz.json     (10 Hz compact JSON ready for web visualization)
"""
import gzip
import json
import math
import os
import re
import struct
import sys
from pathlib import Path

MAGIC = b'8db42d694ccc418790edff439fe026bf'
ACCEL_LSB_PER_G = 1024.0       # +-32G full-scale (32768 / 32)
GYRO_LSB_PER_DPS = 16.384      # +-2000 deg/s full-scale (32768 / 2000)


def read_insta360_imu(file_path: Path):
    sz = file_path.stat().st_size
    with open(file_path, 'rb') as f:
        f.seek(sz - 72)
        hdr = f.read(72)
        if hdr[40:] != MAGIC:
            raise ValueError(f'{file_path.name}: Insta360 trailer magic not found')
        trailer_size, version = struct.unpack('<II', hdr[32:40])
        trailer_start = sz - trailer_size

        # v3 directory table: 300 bytes right before the 6-byte dir footer + 72-byte header
        f.seek(sz - 72 - 306)
        dir_bytes = f.read(300)
        entries = {}
        for i in range(0, 300, 10):
            rid, rfmt, rsz, roff = struct.unpack('<BBII', dir_bytes[i:i + 10])
            if rsz > 0:
                entries[rid] = (rfmt, rsz, roff)

        if 0x03 not in entries:
            raise ValueError(f'{file_path.name}: IMU record (0x03) not found')

        # Extract camera model string from 0x01 if available
        camera_model = 'Insta360'
        if 0x01 in entries:
            _, rsz1, roff1 = entries[0x01]
            f.seek(trailer_start + roff1)
            raw1 = f.read(min(rsz1, 4096))
            m = re.search(rb'Insta360[A-Za-z0-9 _.-]+', raw1)
            if m:
                camera_model = m.group(0).decode('ascii', errors='ignore').strip()

        _, rsz, roff = entries[0x03]
        f.seek(trailer_start + roff)
        buf = f.read(rsz)

    n = len(buf) // 20
    return camera_model, buf, n


def main():
    source_dir = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(r'E:\pictures')
    root_dir = Path(__file__).resolve().parent.parent
    out_dir = root_dir / 'data'
    out_dir.mkdir(parents=True, exist_ok=True)

    files = sorted(
        p for p in source_dir.iterdir()
        if p.is_file() and p.suffix.lower() in ('.mp4', '.insv')
    )
    if not files:
        print(f'No MP4/INSV files found in {source_dir}', file=sys.stderr)
        sys.exit(1)

    base_prefix = re.sub(r'_\d+\.(mp4|insv)$', '', files[0].name, flags=re.IGNORECASE)
    print(f'Extracting IMU from {len(files)} file(s): {[f.name for f in files]}')

    # Stream-bin into 100 Hz (10ms) and 10 Hz (100ms) buckets while deduplicating overlapping timestamps
    buckets_100 = {}  # bin_idx -> [count, ax, ay, az, gx, gy, gz]
    buckets_10 = {}
    last_ts_us = -1
    first_ts_us = None
    total_raw_samples = 0
    camera_model = 'Insta360'

    for fp in files:
        cam, buf, n = read_insta360_imu(fp)
        camera_model = cam
        print(f'  {fp.name}: {n:,} raw samples ({cam})')
        valid_len = n * 20
        for ts_us, a0, a1, a2, g0, g1, g2 in struct.iter_unpack('<Q6H', buf[:valid_len]):
            if ts_us <= last_ts_us:
                continue
            last_ts_us = ts_us
            if first_ts_us is None:
                first_ts_us = ts_us
            total_raw_samples += 1

            ax = (a0 - 32768) / ACCEL_LSB_PER_G
            ay = (a1 - 32768) / ACCEL_LSB_PER_G
            az = (a2 - 32768) / ACCEL_LSB_PER_G
            gx = (g0 - 32768) / GYRO_LSB_PER_DPS
            gy = (g1 - 32768) / GYRO_LSB_PER_DPS
            gz = (g2 - 32768) / GYRO_LSB_PER_DPS

            rel_us = ts_us - first_ts_us
            b100 = rel_us // 10_000   # 10ms bin (100 Hz)
            acc = buckets_100.get(b100)
            if acc is None:
                buckets_100[b100] = [1, ax, ay, az, gx, gy, gz]
            else:
                acc[0] += 1
                acc[1] += ax
                acc[2] += ay
                acc[3] += az
                acc[4] += gx
                acc[5] += gy
                acc[6] += gz

            b10 = rel_us // 100_000   # 100ms bin (10 Hz)
            acc10 = buckets_10.get(b10)
            if acc10 is None:
                buckets_10[b10] = [1, ax, ay, az, gx, gy, gz]
            else:
                acc10[0] += 1
                acc10[1] += ax
                acc10[2] += ay
                acc10[3] += az
                acc10[4] += gx
                acc10[5] += gy
                acc10[6] += gz

    # Write 100 Hz gzip CSV archive
    csv_gz_path = out_dir / f'imu_{base_prefix}_100hz.csv.gz'
    with gzip.open(csv_gz_path, 'wt', encoding='utf-8', newline='') as gz:
        gz.write('t_sec,ax_g,ay_g,az_g,g_force,gx_dps,gy_dps,gz_dps\n')
        for b in sorted(buckets_100):
            c, ax, ay, az, gx, gy, gz_v = buckets_100[b]
            ax /= c; ay /= c; az /= c
            gx /= c; gy /= c; gz_v /= c
            gf = math.sqrt(ax * ax + ay * ay + az * az)
            gz.write(f'{b * 0.01:.2f},{ax:.4f},{ay:.4f},{az:.4f},{gf:.4f},{gx:.2f},{gy:.2f},{gz_v:.2f}\n')

    # Write 10 Hz compact JSON (columnar arrays for fast web loading)
    t_arr, g_arr, ax_arr, ay_arr, az_arr, gx_arr, gy_arr, gz_arr = [], [], [], [], [], [], [], []
    max_g = 0.0
    min_g = 99.0
    for b in sorted(buckets_10):
        c, ax, ay, az, gx, gy, gz_v = buckets_10[b]
        ax /= c; ay /= c; az /= c
        gx /= c; gy /= c; gz_v /= c
        gf = math.sqrt(ax * ax + ay * ay + az * az)
        if gf > max_g:
            max_g = gf
        if gf < min_g:
            min_g = gf
        t_arr.append(round(b * 0.1, 1))
        g_arr.append(round(gf, 3))
        ax_arr.append(round(ax, 3))
        ay_arr.append(round(ay, 3))
        az_arr.append(round(az, 3))
        gx_arr.append(round(gx, 1))
        gy_arr.append(round(gy, 1))
        gz_arr.append(round(gz_v, 1))

    json_path = out_dir / f'imu_{base_prefix}_10hz.json'
    payload = {
        'camera': camera_model,
        'sourceFiles': [f.name for f in files],
        'rawSamples': total_raw_samples,
        'rawRateHz': 1000,
        'sampleRateHz': 10,
        'firstTimestampUs': first_ts_us,
        'durationSec': round((last_ts_us - first_ts_us) / 1e6, 2),
        'scale': {
            'accelLsbPerG': ACCEL_LSB_PER_G,
            'gyroLsbPerDps': GYRO_LSB_PER_DPS,
        },
        'stats': {
            'minG': round(min_g, 2),
            'maxG': round(max_g, 2),
        },
        't': t_arr,
        'g': g_arr,
        'ax': ax_arr,
        'ay': ay_arr,
        'az': az_arr,
        'gx': gx_arr,
        'gy': gy_arr,
        'gz': gz_arr,
    }
    json_path.write_text(json.dumps(payload, separators=(',', ':')), encoding='utf-8')

    pub_imu_dir = root_dir / 'public' / 'imu'
    pub_imu_dir.mkdir(parents=True, exist_ok=True)
    pub_json_path = pub_imu_dir / json_path.name
    try:
        if pub_json_path.exists():
            pub_json_path.unlink()
        os.link(json_path, pub_json_path)
    except OSError:
        pub_json_path.write_bytes(json_path.read_bytes())

    print(f'Done! Total deduplicated raw samples: {total_raw_samples:,} ({payload["durationSec"]}s)')
    print(f'  100Hz Archive : {csv_gz_path} ({csv_gz_path.stat().st_size / 1024 / 1024:.2f} MB)')
    print(f'  10Hz Web JSON : {json_path} ({json_path.stat().st_size / 1024 / 1024:.2f} MB)')
    print(f'  G-force range : {min_g:.2f} G .. {max_g:.2f} G')


if __name__ == '__main__':
    main()
