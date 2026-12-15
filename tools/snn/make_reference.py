"""Reference cases for test/snn.test.js: weather -> arien_snn features (pvlib) -> ONNX Runtime output.

    python tools/snn/make_reference.py --snn-src <arien-snn folder> --run <run folder> --out test/fixtures/snn_reference.json
"""
from __future__ import annotations

import argparse, json, sys
from pathlib import Path

import numpy as np
import pandas as pd
import pvlib
import onnxruntime as ort

CASES = [  # site, tilt, compass orientation, first hour-end (UTC), hours, options
    dict(name="Buckingham south 35°, winter week", lat=51.9956, lon=-0.9906, tilt=35, orient=180, start="2024-01-08 01:00", hours=7 * 24),
    dict(name="Edinburgh east 20°, June, starts mid-day", lat=55.95, lon=-3.19, tilt=20, orient=90, start="2025-06-19 07:00", hours=3 * 24 + 10),
    dict(name="Cornwall west 45°, March equinox, leap year", lat=50.27, lon=-5.05, tilt=45, orient=270, start="2024-03-19 01:00", hours=2 * 24),
    dict(name="Belfast flat 5°, October, no DNI/DHI (erbs)", lat=54.6, lon=-5.93, tilt=5, orient=180, start="2026-10-14 01:00", hours=2 * 24, no_dni=True),
    dict(name="Norfolk south-west 30°, August, across midnight", lat=52.63, lon=1.30, tilt=30, orient=225, start="2023-08-01 13:00", hours=36),
]


def weather(c, rng):
    idx = pd.date_range(c["start"], periods=c["hours"], freq="h", tz="UTC")
    mid = idx - pd.Timedelta(minutes=30)
    loc = pvlib.location.Location(c["lat"], c["lon"])
    cs = loc.get_clearsky(mid, model="ineichen")["ghi"].values
    n = len(idx)
    day_kt = np.repeat(rng.uniform(0.2, 1.0, n // 24 + 2), 24)[:n]
    kt = np.clip(day_kt + rng.normal(0, 0.12, n), 0.05, 1.05)
    ghi = np.round(cs * kt, 1)
    zen = pvlib.solarposition.get_solarposition(mid, c["lat"], c["lon"])["apparent_zenith"].values
    e = pvlib.irradiance.erbs(ghi, zen, mid)
    dni = np.round(np.nan_to_num(e["dni"].values) * rng.uniform(0.85, 1.1, n), 1)
    dhi = np.round(np.nan_to_num(e["dhi"].values), 1)
    w = pd.DataFrame(index=idx)
    w["temperature_2m"] = np.round(8 + 8 * rng.random() + 4 * np.sin(2 * np.pi * (idx.hour.values - 9) / 24) + rng.normal(0, 1, n), 1)
    w["relative_humidity_2m"] = np.round(np.clip(80 + rng.normal(0, 12, n), 25, 100), 0)
    for k in ("cloud_cover_low", "cloud_cover_mid", "cloud_cover_high"):
        w[k] = np.round(np.clip((1 - kt) * 100 + rng.normal(0, 25, n), 0, 100), 0)
    w["shortwave_radiation"], w["direct_normal_irradiance"], w["diffuse_radiation"] = ghi, dni, dhi
    w["wind_speed_10m"] = np.round(np.abs(rng.normal(4, 2.5, n)), 1)
    w["precipitation"] = np.round(np.where(rng.random(n) < 0.15, rng.exponential(0.8, n), 0.0), 1)
    if c.get("no_dni"):
        w["direct_normal_irradiance"] = np.nan
        w["diffuse_radiation"] = np.nan
    return w


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--snn-src", required=True); ap.add_argument("--run", required=True); ap.add_argument("--out", required=True)
    a = ap.parse_args()
    sys.path.insert(0, str(Path(a.snn_src).resolve()))
    from arien_snn import features, train, config  # noqa: E402
    sess = ort.InferenceSession(str(Path(a.run) / "arien_snn1.onnx"), providers=["CPUExecutionProvider"])
    rng = np.random.default_rng(7)
    out = {"pvlib": pvlib.__version__, "onnxruntime": ort.__version__, "features": config.FEATURES, "cases": []}
    for c in CASES:
        wx = weather(c, rng)
        f = features.build_features(wx, c["lat"], c["lon"], c["tilt"], c["orient"])
        X, _, present, days, full = features.to_days(f)
        raw = sess.run(None, {"features": X})[0]
        post = train.postprocess(raw, X)
        g = lambda col: [None if pd.isna(v) else float(v) for v in wx[col].values]
        sp = pvlib.solarposition.get_solarposition(wx.index - pd.Timedelta(minutes=30), c["lat"], c["lon"])
        out["cases"].append({
            **{k: c[k] for k in ("name", "lat", "lon", "tilt", "orient")},
            "hours": {"t": [int(t.value // 10**6) for t in wx.index], "ghi": g("shortwave_radiation"), "dni": g("direct_normal_irradiance"),
                      "dhi": g("diffuse_radiation"), "temp": g("temperature_2m"), "rh": g("relative_humidity_2m"), "cL": g("cloud_cover_low"),
                      "cM": g("cloud_cover_mid"), "cH": g("cloud_cover_high"), "wind": g("wind_speed_10m"), "precip": g("precipitation")},
            "sun": {"apparent_zenith": sp["apparent_zenith"].round(6).tolist(), "azimuth": sp["azimuth"].round(6).tolist()},
            "X": np.round(X.reshape(-1, X.shape[-1]), 7).tolist(), "present": present.reshape(-1).tolist(),
            "day_hours": [int(t.value // 10**6) for t in full], "raw": np.round(raw.reshape(-1), 7).tolist(), "post": np.round(post.reshape(-1), 7).tolist(),
        })
        print(f"{c['name']}: {len(days)} days, daily kWh/kWp {np.round(post.sum(1), 2).tolist()}")
    Path(a.out).write_text(json.dumps(out, separators=(",", ":")))


if __name__ == "__main__":
    main()
