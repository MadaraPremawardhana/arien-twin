"""Compare SNN-1 (and its GRU/MLP/proxy baselines) with the twin's own physics pathways on the same test systems,
hours and weather source.

    python tools/snn/compare_physics.py --run ml/runs/<run> --data data/uk_pv --wx-cache wx-cache \
        --twin-wx-cache twin-wx --out ml/runs/<run>/compare

Test: the run's test systems in its last year (unseen sites, unseen year). Calibration: the run's validation
systems in its first year. Weather for the physics pathways: Open-Meteo Historical Forecast with the twin's own
variables (src/weather.js BASE_VARS + USM_VARS + snow depth) and CAMS aerosol, at the same 0.25-degree cell as SNN-1.
The pathways run through tools/snn/physics_compare.js, which reproduces the twin's unshaded yield to ~1e-15
(tools/snn/check_physics_compare.py). Physics output is DC; it is compared
  (a) as the twin delivers it: x (1 - 14% system losses), and
  (b) calibrated: one factor per model fitted on the validation systems (least squares, daylight hours),
      as the PVWatts-style proxy's performance ratio was fitted on the training systems.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import time
from pathlib import Path

import httpx
import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "ml" / "arien-snn"))
from arien_snn import config, data_ukpv, dataset, train, weather  # noqa: E402
from arien_snn.model import physics_proxy  # noqa: E402

TWIN_VARS = ["temperature_2m", "cloud_cover", "wind_speed_10m", "wind_direction_10m", "weather_code",
             "shortwave_radiation", "diffuse_radiation", "cloud_cover_low", "cloud_cover_mid", "cloud_cover_high",
             "precipitation", "surface_pressure", "relative_humidity_2m", "snow_depth"]
HOSTS = {"wx": "https://historical-forecast-api.open-meteo.com/v1/forecast",
         "aod": "https://air-quality-api.open-meteo.com/v1/air-quality"}
PHYS = ["kasten", "balint", "karamov", "hdkr", "rwghi", "usm1", "seasonal"]
LABEL = {"kasten": "Kasten", "balint": "Bálint", "karamov": "Karamov–Naumov", "hdkr": "HDKR", "rwghi": "Real-World GHI",
         "usm1": "USM-1", "seasonal": "Seasonal rule", "snn": "SNN-1", "gru": "GRU", "mlp": "MLP", "proxy": "PVWatts-style proxy"}
LOSSES = 0.14
SEASON = train.SEASON
I_KT, I_CS = config.FEATURES.index("kt"), config.FEATURES.index("cs_ghi")


class DailyLimit(RuntimeError):
    pass


def log(*a):
    print(*a, flush=True)


def fetch_json(client, kind, cell, year, pause, api_key=None, attempts=3):
    """One cell-year, requested as two half-years (year-long 14-variable answers timed out on the free API) and
    joined. Raises DailyLimit, or RuntimeError after `attempts` failures of a half."""
    lat, lon = cell
    halves = [(f"{year}-01-01", f"{year}-06-30"), (f"{year}-07-01", f"{year}-12-31")]
    joined = None
    for start, end in halves:
        params = {"latitude": f"{lat:.3f}", "longitude": f"{lon:.3f}", "timezone": "GMT", "timeformat": "unixtime",
                  "start_date": start, "end_date": end}
        if kind == "wx":
            params.update(hourly=",".join(TWIN_VARS), wind_speed_unit="ms")
        else:
            params.update(hourly="aerosol_optical_depth")
        url = HOSTS[kind]
        if api_key:
            params["apikey"] = api_key; url = url.replace("https://", "https://customer-")
        j = None
        for attempt in range(attempts):
            try:
                r = client.get(url, params=params)
            except httpx.HTTPError as e:
                log(f"  {kind} {cell} {start}: {str(e)[:80]}; retry"); time.sleep(15 * (attempt + 1)); continue
            if r.status_code == 200:
                j = r.json(); break
            if r.status_code == 429 and "daily" in r.text.lower():
                raise DailyLimit(r.text[:200])
            if r.status_code in (429, 500, 502, 503, 504):
                log(f"  {kind} {cell} {start}: HTTP {r.status_code}; retry"); time.sleep(45 * (attempt + 1)); continue
            raise RuntimeError(f"{kind} {cell} {start}: HTTP {r.status_code} {r.text[:200]}")
        if j is None:
            raise RuntimeError(f"{kind} {cell} {start}: no answer after {attempts} tries")
        if joined is None:
            joined = j
        else:
            for k, v in j["hourly"].items():
                joined["hourly"][k] = joined["hourly"][k] + v
        time.sleep(pause)
    return joined


def twin_weather(cells_years, cache: Path, api_key=None, pause=None, budget_min=100.0):
    """Cached Open-Meteo JSON (twin variables) and CAMS aerosol per cell and year. Stops a kind at a daily limit,
    skips a cell-year that keeps failing, and stops all fetching after budget_min minutes (the comparison then
    uses what is cached; systems without weather are dropped for every model)."""
    cache.mkdir(parents=True, exist_ok=True)
    got, stopped, t0, skipped = {}, {"wx": False, "aod": False}, time.time(), []
    with httpx.Client(timeout=httpx.Timeout(60.0, connect=20.0)) as client:
        for kind in ("aod", "wx"):        # aerosol first: one variable, quick; then the remaining weather
            for (cell, year) in cells_years:
                f = cache / f"{kind}_{cell[0]:.3f}_{cell[1]:.3f}_{year}.json"
                if f.exists():
                    got[(kind, cell, year)] = json.loads(f.read_text()); continue
                if stopped[kind] or (time.time() - t0) / 60 > budget_min:
                    continue
                # free API: pace by weighted calls (half-year of 14 variables = 1.4 x 13 two-week blocks) ~4,500 an hour
                wait = 0.0 if api_key else (pause if pause is not None else (15.0 if kind == "wx" else 11.0))
                try:
                    j = fetch_json(client, kind, cell, year, wait, api_key)
                except DailyLimit as e:
                    log(f"  {kind}: daily limit reached ({e}); using what is cached"); stopped[kind] = True; continue
                except RuntimeError as e:
                    log(f"  {kind}: skipped ({e})"); skipped.append(f"{kind} {cell} {year}"); continue
                f.write_text(json.dumps(j)); got[(kind, cell, year)] = j
    n_wx = sum(1 for k in got if k[0] == "wx"); n_aod = sum(1 for k in got if k[0] == "aod")
    log(f"twin weather: {n_wx} of {len(cells_years)} cell-years; aerosol {n_aod}; skipped {len(skipped)}; "
        f"{(time.time() - t0) / 60:.0f} min")
    return got


def run_physics(systems: pd.DataFrame, year: int, wxj: dict, work: Path) -> dict:
    """Run the twin's pathways (Node harness). Returns {ss_id: DataFrame indexed by hour-end UTC, DC kW/kWp}."""
    inp, outp = work / f"phys_in_{year}.jsonl", work / f"phys_out_{year}.jsonl"
    n = 0
    with open(inp, "w") as fh:
        for r in systems.itertuples():
            cell = weather.grid_key(r.lat, r.lon)
            wx = wxj.get(("wx", cell, year))
            if wx is None:
                continue
            fh.write(json.dumps({"ss_id": int(r.ss_id), "lat": float(r.lat), "lon": float(r.lon), "tilt": float(r.tilt),
                                 "orient": float(r.orientation), "wx": wx, "aod": wxj.get(("aod", cell, year))}) + "\n")
            n += 1
    subprocess.run(["node", str(ROOT / "tools" / "snn" / "physics_compare.js"), str(inp), str(outp)], check=True)
    out = {}
    for line in outp.read_text().splitlines():
        r = json.loads(line)
        idx = pd.to_datetime(r["time"], unit="ms", utc=True)
        df = pd.DataFrame({k: pd.to_numeric(pd.Series(v), errors="coerce").values for k, v in r["models"].items()}, index=idx)
        out[r["ss_id"]] = (df, r.get("usmNotes", []))
    log(f"physics {year}: {len(out)} of {len(systems)} systems")
    return out


def align(phys: dict, d: dict) -> dict:
    """Physics predictions on the dataset grid [N, 24] per model (NaN where missing)."""
    N = len(d["X"])
    res = {k: np.full((N, config.SEQ_LEN), np.nan, np.float32) for k in PHYS}
    for i, (sid, day) in enumerate(zip(d["ss_id"], d["date"])):
        if int(sid) not in phys:
            continue
        df = phys[int(sid)][0]
        hours = pd.date_range(pd.Timestamp(str(day), tz="UTC") + pd.Timedelta(hours=1), periods=config.SEQ_LEN, freq="h")
        sub = df.reindex(hours)
        for k in PHYS:
            res[k][i] = sub[k].values
    return res


def fit_scale(pred, Y, M, X):
    w = M & (X[..., I_CS] > 0) & np.isfinite(pred)
    return float((Y[w] * pred[w]).sum() / max((pred[w] ** 2).sum(), 1e-12))


def score(pred, Y, M, X, dates, mask, days_ok):
    """Metrics on shared masks: hourly (daylight, measured, every model present) and daily energy on the same
    days for every model (days_ok: fully measured, every model present in every daylight hour)."""
    w = mask
    e = (pred - Y)[w]
    out = {"hours": int(w.sum()), "RMSE": float(np.sqrt((e ** 2).mean())), "MAE": float(np.abs(e).mean()),
           "MBE": float(e.mean())}
    months = np.array([int(s[5:7]) for s in dates])
    for s in ("DJF", "MAM", "JJA", "SON"):
        ws = w & np.isin(months, [m for m, v in SEASON.items() if v == s])[:, None]
        if ws.any():
            out[f"RMSE_{s}"] = float(np.sqrt(((pred - Y)[ws] ** 2).mean()))
    kt = X[..., I_KT]
    for name, lo, hi in (("clear", 0.65, 9), ("partly", 0.35, 0.65), ("overcast", -1, 0.35)):
        ws = w & (X[..., I_CS] > 0.05) & (kt >= lo) & (kt < hi)
        if ws.any():
            out[f"RMSE_{name}"] = float(np.sqrt(((pred - Y)[ws] ** 2).mean()))
            out[f"MBE_{name}"] = float((pred - Y)[ws].mean())
            out[f"hours_{name}"] = int(ws.sum())
    full = days_ok
    if full.any():
        ep = np.where(X[full][..., I_CS] > 0, pred[full], 0).sum(1)
        ey = Y[full].sum(1)
        ok = ey > 0.05
        out["days"] = int(ok.sum())
        out["daily_WAPE"] = float(np.abs(ep[ok] - ey[ok]).sum() / ey[ok].sum())
        out["daily_MAPE"] = float(np.mean(np.abs(ep[ok] - ey[ok]) / ey[ok]))
        out["daily_bias"] = float((ep[ok].sum() - ey[ok].sum()) / ey[ok].sum())
    return out


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--run", required=True)
    ap.add_argument("--data", required=True)
    ap.add_argument("--wx-cache", default="wx-cache")
    ap.add_argument("--twin-wx-cache", default="twin-wx")
    ap.add_argument("--out", default=None)
    ap.add_argument("--api-key", default=None)
    ap.add_argument("--threads", type=int, default=4)
    ap.add_argument("--fetch-minutes", type=float, default=100.0)
    a = ap.parse_args(argv)
    import torch
    torch.set_num_threads(a.threads)
    run = Path(a.run); out = Path(a.out or run / "compare"); out.mkdir(parents=True, exist_ok=True)
    rep = json.loads((run / "report.json").read_text())
    y0, y1 = rep["years"][0], rep["years"][-1]
    config.WX_GRID_DEG = rep.get("grid_deg", 0.1)   # runs before 15 Dec 2026 used 0.1
    systems = pd.read_csv(run / "systems.csv")
    test, val = systems[systems.role == "test"], systems[systems.role == "val"]
    meta = data_ukpv.load_metadata(a.data)
    bad = data_ukpv.load_bad_data(a.data)
    gen = data_ukpv.load_generation(a.data, [y0, y1], pd.concat([test, val]).ss_id.tolist())
    hourly = data_ukpv.to_hourly_yield(data_ukpv.drop_bad_periods(gen, bad), meta)

    # SNN-1's own weather (same cache as training) -> the test and validation sets, exactly as in training
    def build(sel, y):
        cells = sorted({weather.grid_key(r.lat, r.lon) for r in sel.itertuples()})
        wx = weather.cached(cells, y, a.wx_cache, source=rep.get("wx_source", "historical-forecast"),
                            allow_partial=True, log=log)
        return dataset.build(sel, hourly[hourly.hour.dt.year.isin([y, y + 1])], wx, y)
    te, va = build(test, y1), build(val, y0)
    log(f"test {len(te['X'])} system-days, validation {len(va['X'])}")

    # the twin's weather and pathways
    cy = sorted({(weather.grid_key(r.lat, r.lon), y1) for r in test.itertuples()} |
                {(weather.grid_key(r.lat, r.lon), y0) for r in val.itertuples()})
    wxj = twin_weather(cy, Path(a.twin_wx_cache), a.api_key, budget_min=a.fetch_minutes)
    raw_te, raw_va = run_physics(test, y1, wxj, out), run_physics(val, y0, wxj, out)
    ph_te, ph_va = align(raw_te, te), align(raw_va, va)
    usm_notes = {}
    for raw in (raw_te, raw_va):
        for _, notes in raw.values():
            for n_ in notes:
                usm_notes[n_] = usm_notes.get(n_, 0) + 1

    # learned models and the proxy
    preds = {}
    for k in ("snn", "gru", "mlp"):
        p = run / f"{k}.pt"
        if p.exists():
            preds[k] = train.predict(train.load(p), te["X"])
    pr = rep["models"]["physics_proxy"]["PR"]
    preds["proxy"] = train.postprocess(physics_proxy(torch.as_tensor(te["X"]), pr).numpy(), te["X"])

    # physics: as delivered (x 0.86) and calibrated on the validation systems
    scales = {}
    for k in PHYS:
        dc_va = ph_va[k]
        scales[k] = fit_scale(dc_va, va["Y"], va["M"], va["X"]) if np.isfinite(dc_va).any() else float("nan")
        preds[f"{k}"] = ph_te[k] * (1 - LOSSES)
        preds[f"{k}_cal"] = ph_te[k] * scales[k]
    # one shared mask: measured, daylight, every model present
    mask = te["M"] & (te["X"][..., I_CS] > 0)
    for k, p in preds.items():
        mask &= np.isfinite(p)
    days_ok = (te["M"] | (te["X"][..., I_CS] <= 0)).all(1)
    for k, p in preds.items():
        days_ok &= np.isfinite(np.where(te["X"][..., I_CS] > 0, p, 0)).all(1)
    res = {k: score(p, te["Y"], te["M"], te["X"], te["date"], mask, days_ok) for k, p in preds.items()}
    scored_sys = sorted({int(s_) for s_, m_ in zip(te["ss_id"], mask.any(1)) if m_})
    report = {"run": run.name, "test": {"systems": int(test.ss_id.nunique()), "systems_scored": len(scored_sys),
                                        "days_scored": int(days_ok.sum()),
                                        "year": y1, "system_days": len(te["X"]),
                                        "hours_scored": int(mask.sum())},
              "calibration": {"systems": int(val.ss_id.nunique()), "year": y0, "scales": scales,
                              "losses_as_delivered": LOSSES},
              "weather": {"cell_years": len(cy), "twin_wx": sum(1 for k in wxj if k[0] == "wx"),
                          "aerosol": sum(1 for k in wxj if k[0] == "aod"), "usm1_fallbacks": usm_notes},
              "results": res}
    (out / "compare_report.json").write_text(json.dumps(report, indent=1))
    # markdown table
    order = ["snn", "gru", "mlp", "proxy"] + [k for k in PHYS] + [f"{k}_cal" for k in PHYS]
    best_phys = min(PHYS, key=lambda k: res[k]["RMSE"])
    lines = [f"Test: {report['test']['systems_scored']} of {report['test']['systems']} unseen systems (those with the twin's weather), {y1}; {report['test']['hours_scored']:,} daylight hours "
             f"scored by every model. Physics as delivered = DC x {1 - LOSSES:.2f}; '(cal)' = one factor fitted on "
             f"{report['calibration']['systems']} validation systems in {y0}.", "",
             "| Model | RMSE | MAE | Bias | Winter | Spring | Summer | Autumn | Clear | Partly | Overcast | Daily WAPE | Daily MAPE | Daily bias |",
             "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|"]
    for k in order:
        r = res[k]; nm = LABEL.get(k.replace("_cal", ""), k) + (" (cal)" if k.endswith("_cal") else "")
        f = lambda key, pct=False: (f"{r[key] * 100:.1f}%" if pct else f"{r[key]:.3f}") if key in r else "–"
        lines.append(f"| {nm} | {f('RMSE')} | {f('MAE')} | {f('MBE')} | {f('RMSE_DJF')} | {f('RMSE_MAM')} | {f('RMSE_JJA')} | "
                     f"{f('RMSE_SON')} | {f('RMSE_clear')} | {f('RMSE_partly')} | {f('RMSE_overcast')} | {f('daily_WAPE', 1)} | "
                     f"{f('daily_MAPE', 1)} | {f('daily_bias', 1)} |")
    lines += ["", f"Best physics pathway as delivered: {LABEL[best_phys]} (RMSE {res[best_phys]['RMSE']:.3f}). "
              f"SNN-1 RMSE {res['snn']['RMSE']:.3f}: {100 * (1 - res['snn']['RMSE'] / res[best_phys]['RMSE']):+.1f}% skill.",
              "Calibration factors (validation): " + ", ".join(f"{LABEL[k]} {scales[k]:.3f}" for k in PHYS)]
    (out / "compare.md").write_text("\n".join(lines) + "\n")
    log("\n".join(lines))


if __name__ == "__main__":
    main()
