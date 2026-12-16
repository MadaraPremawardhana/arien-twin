"""Score the twin's numerical models on SNN-1's uk_pv test set, with the package's own metrics.

    python ml/benchmark/twin_models.py --data data/uk_pv --run ml/runs/<run> --wx-cache wx-cache \
        --out ml/runs/<run>/twin_models.json --asset src/model-benchmark.json

1. Rebuilds the test set exactly as scripts/run_pipeline.py does (same systems from the run's systems.csv,
   same cleaning, same dataset.build for the last year), so every model is scored on the same hours.
2. Adds Open-Meteo's total cloud cover (the twin's Kasten, Bálint and Karamov models need it; the training
   weather has only the three layers) for the test cells, cached beside the training weather.
3. Runs ml/benchmark/twin_models.js: the twin's physics.js / weather.js / snn.js on those hours.
4. Scores every model with arien_snn.train.metrics and writes one comparison file, plus the twin's
   dashboard asset with the learned models' scores from the run's report.json.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "ml" / "arien-snn"))
from arien_snn import config, data_ukpv, dataset, train, weather  # noqa: E402

LABELS = {
    "rwghi": ("RW-GHI", "numerical", "Weather service GHI, isotropic sky"),
    "hdkr": ("HDKR", "numerical", "Weather service GHI and DHI, anisotropic sky (Hay–Davies–Klucher–Reindl)"),
    "karamov": ("Karamov", "numerical", "Clear sky reduced by total cloud (Karamov–Naumov)"),
    "kasten": ("Kasten", "numerical", "Kasten–Czeplak clear sky and cloud"),
    "balint": ("Bálint", "numerical", "Bálint cloud-to-irradiance fit"),
    "usm1": ("USM-1", "numerical", "Unified Sky Model: cloud layers, rain, snow, aerosol (experimental)"),
    "seasonal": ("Seasonal", "numerical", "The twin's seasonal rule (RW-GHI in summer, HDKR in spring, Karamov otherwise)"),
    "snn1": ("SNN-1 (twin's copy)", "learned", "The twin's JavaScript SNN-1, as a check that it scores the same as the package"),
    "snn": ("SNN-1", "learned", "Spiking neural network (ARIEN Machine Learning)"),
    "gru": ("GRU", "learned", "Gated recurrent network baseline"),
    "mlp": ("MLP", "learned", "Per-hour multilayer perceptron baseline"),
    "physics_proxy": ("Physics proxy", "numerical", "The training package's simple physics, with a performance ratio fitted on the training data"),
}


def _tidy_notes(notes: list[str]) -> list[str]:
    """One line per kind of missing input (pressure varies with each system's elevation)."""
    import re
    out, pres = [], []
    for n in notes:
        m = re.match(r"USM-1: pressure from elevation \((\d+) hPa\)", n)
        if m:
            pres.append(int(m.group(1)))
        elif n not in out:
            out.append(n)
    if pres:
        out.append(f"USM-1: pressure from elevation ({min(pres)}–{max(pres)} hPa)")
    return sorted(out)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", required=True)
    ap.add_argument("--run", required=True, help="run folder with systems.csv and report.json")
    ap.add_argument("--wx-cache", default="wx-cache")
    ap.add_argument("--wx-source", default=None, help="default: the run's")
    ap.add_argument("--losses", type=float, default=0.14, help="the twin's system losses")
    ap.add_argument("--out", required=True)
    ap.add_argument("--asset", default=None, help="the twin's dashboard file (src/model-benchmark.json)")
    ap.add_argument("--work", default="bench-work")
    a = ap.parse_args(argv)
    t0 = time.time()
    run = Path(a.run)
    report = json.loads((run / "report.json").read_text())
    years = report["years"]; y1 = years[-1]
    config.WX_GRID_DEG = report.get("grid_deg", config.WX_GRID_DEG)
    source = a.wx_source or report.get("wx_source", "historical-forecast")
    systems = pd.read_csv(run / "systems.csv")
    test = systems[systems.role == "test"].reset_index(drop=True)
    print(f"test systems: {len(test)} (year {y1})", flush=True)

    # 1. the test set, as run_pipeline.py builds it
    meta = data_ukpv.load_metadata(a.data)
    bad = data_ukpv.load_bad_data(a.data)
    gen = data_ukpv.load_generation(a.data, years, test.ss_id.tolist())
    gen = data_ukpv.drop_bad_periods(gen, bad)
    hourly = data_ukpv.to_hourly_yield(gen, meta)
    del gen
    cells = sorted({weather.grid_key(r.lat, r.lon) for r in test.itertuples()})
    wx = weather.cached(cells, y1, a.wx_cache, source=source, log=lambda *s: print(*s, flush=True))
    te = dataset.build(test, hourly[hourly.hour.dt.year.isin([y1, y1 + 1])], wx, y1)
    n_expected = report["samples"]["test"]
    print(f"test samples: {len(te['X'])} (report: {n_expected}); {te['stats']}", flush=True)
    if len(te["X"]) != n_expected:
        print("WARNING: the rebuilt test set differs from the run's; scores below use the rebuilt one", flush=True)

    # 2. total cloud cover for the test cells (same cache layout, its own folder)
    saved = list(config.WEATHER_VARS)
    try:
        config.WEATHER_VARS[:] = ["cloud_cover"]
        cc = weather.cached(cells, y1, Path(a.wx_cache) / "cloud_cover", source=source, log=lambda *s: print(*s, flush=True))
    finally:
        config.WEATHER_VARS[:] = saved

    # 3. the twin's models in Node
    def col(df, k):
        return [None if not np.isfinite(v) else round(float(v), 3) for v in df[k].to_numpy(dtype=float)] if k in df else None
    cells_json = {}
    for key, df in wx.items():
        df = df[(df.index > pd.Timestamp(f"{y1}-01-01", tz="UTC")) & (df.index <= pd.Timestamp(f"{y1 + 1}-01-01", tz="UTC"))]
        cdf = cc.get(key)
        cloud = cdf["cloud_cover"].reindex(df.index) if cdf is not None and "cloud_cover" in cdf else None
        if cloud is None:          # random overlap of the layers, only if the total is missing
            l, m, h = (df[f"cloud_cover_{x}"].fillna(0) / 100 for x in ("low", "mid", "high"))
            cloud = 100 * (1 - (1 - l) * (1 - m) * (1 - h))
        cells_json[f"{key[0]:.3f}_{key[1]:.3f}"] = {
            "time": [int(t.value // 1_000_000) for t in df.index],
            "ghi": col(df, "shortwave_radiation"), "dhi": col(df, "diffuse_radiation"), "dni": col(df, "direct_normal_irradiance"),
            "temp": col(df, "temperature_2m"), "wind": col(df, "wind_speed_10m"), "rh": col(df, "relative_humidity_2m"),
            "precip": col(df, "precipitation"), "cL": col(df, "cloud_cover_low"), "cM": col(df, "cloud_cover_mid"),
            "cH": col(df, "cloud_cover_high"), "cloud": [None if not np.isfinite(v) else round(float(v), 1) for v in np.asarray(cloud, dtype=float)],
        }
    sys_json = [{"ss_id": int(r.ss_id), "lat": float(r.lat), "lon": float(r.lon), "tilt": float(r.tilt), "orientation": float(r.orientation),
                 "cell": "{:.3f}_{:.3f}".format(*weather.grid_key(r.lat, r.lon))} for r in test.itertuples()]
    # to_days: a day's hours END at 01:00 ... 24:00 UTC
    day0 = [int((pd.Timestamp(d, tz="UTC") + pd.Timedelta(hours=1)).value // 1_000_000) for d in te["date"]]
    samples = [{"ss_id": int(s), "day0": d} for s, d in zip(te["ss_id"], day0)]
    work = Path(a.work); work.mkdir(parents=True, exist_ok=True)
    (work / "input.json").write_text(json.dumps({"losses": a.losses, "systems": sys_json, "cells": cells_json, "samples": samples}))
    subprocess.run(["node", str(ROOT / "ml" / "benchmark" / "twin_models.js"), str(work / "input.json"), str(work)], check=True)
    tmeta = json.loads((work / "twin_models_meta.json").read_text())

    # 4. scores
    n = len(te["X"])
    def post(p):   # zero where the clear sky has no sun, as the learned models; no clipping (the twin shows these values)
        return np.where(te["X"][..., dataset.I_CS_GHI] > 0, p, 0.0).astype(np.float32)
    models = {}
    for k in tmeta["keys"]:
        p = np.fromfile(work / f"{k}.f32", dtype=np.float32).reshape(n, 24)
        models[k] = {"test": train.metrics(post(p), te["Y"], te["M"], te["X"], te["date"])}
        print(k, json.dumps(models[k]["test"]), flush=True)
    for k in ("snn", "gru", "mlp", "physics_proxy"):
        if k in report["models"]:
            r = report["models"][k]
            models[k] = {"test": r["test"], **{x: r[x] for x in ("params", "train_s", "cpu_ms_7day") if x in r}}
            if k == "physics_proxy":
                models[k]["PR"] = r.get("PR")
    phys = models["physics_proxy"]["test"]["RMSE"] if "physics_proxy" in models else None
    for k, v in models.items():
        lab = LABELS.get(k, (k, "numerical", ""))
        v.update({"label": lab[0], "kind": lab[1], "about": lab[2]})
        if phys:
            v["skill_vs_physics_proxy_RMSE"] = 1 - v["test"]["RMSE"] / phys
    result = {
        "what": "Hourly AC output per kWp against measured uk_pv generation: unseen systems in an unseen year",
        "dataset": report.get("dataset"), "run": run.name, "years": {"train": years[0], "test": y1},
        "n_test_systems": len(test), "samples": n, "run_samples": n_expected, "hours": models[tmeta["keys"][0]]["test"]["hours"],
        "weather": f"Open-Meteo {source} (cell {config.WX_GRID_DEG}°), total cloud cover fetched for the twin's models",
        "twin_setup": {"module": tmeta["module"], "losses": a.losses, "shading": "none (uk_pv systems carry their own)",
                       "thermal": "Bálint ODE, Ca 9600 J/m²K", "notes": _tidy_notes(tmeta["notes"]),
                       "usm_hours": tmeta["usmHours"], "usm_missing_hours": tmeta["usmMissing"]},
        "order": [k for k in ("snn", "gru", "mlp", "physics_proxy", "rwghi", "hdkr", "karamov", "kasten", "balint", "usm1", "seasonal", "snn1") if k in models],
        "models": models, "built": time.strftime("%Y-%m-%d", time.gmtime()), "seconds": round(time.time() - t0, 1),
    }
    Path(a.out).write_text(json.dumps(result, indent=1))
    if a.asset:
        Path(a.asset).write_text(json.dumps(result, separators=(",", ":")))
    print(f"wrote {a.out} in {result['seconds']} s", flush=True)


if __name__ == "__main__":
    main()
