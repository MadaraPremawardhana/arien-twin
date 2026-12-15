"""SYNTHETIC test fixture in the exact uk_pv + weather-cache layout. For testing the code only.

Results from this fixture say nothing about real accuracy. It writes:
    <out>/uk_pv/metadata.csv, bad_data.csv, 30_minutely/year=Y/month=MM/data.parquet
    <out>/wx/historical-forecast/<lat>_<lon>_<year>.parquet
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

import numpy as np
import pandas as pd
import pvlib

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from arien_snn import config, weather  # noqa: E402


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="fixture")
    ap.add_argument("--n", type=int, default=24)
    ap.add_argument("--years", type=int, nargs="+", default=[2023, 2024])
    ap.add_argument("--seed", type=int, default=1)
    a = ap.parse_args(argv)
    rng = np.random.default_rng(a.seed)
    out = Path(a.out); root = out / "uk_pv"; root.mkdir(parents=True, exist_ok=True)
    lat = rng.uniform(50.5, 57.5, a.n).round(2); lon = rng.uniform(-4.5, 1.2, a.n).round(2)
    meta = pd.DataFrame({"ss_id": np.arange(1000, 1000 + a.n), "start_datetime_GMT": "2015-01-01 00:00:00",
                         "end_datetime_GMT": "2025-06-01 00:00:00", "latitude_rounded": lat, "longitude_rounded": lon,
                         "orientation": rng.choice([90, 135, 180, 180, 180, 225, 270], a.n).astype(float),
                         "tilt": rng.uniform(15, 45, a.n).round(0), "kWp": rng.uniform(1.5, 4.5, a.n).round(2)})
    meta.to_csv(root / "metadata.csv", index=False)
    pd.DataFrame({"ss_id": [1003], "start_datetime_GMT": [f"{a.years[0]}-03-01 00:00:00"],
                  "end_datetime_GMT": [f"{a.years[0]}-03-20 00:00:00"], "reason": ["fixture outage"]}).to_csv(root / "bad_data.csv", index=False)
    rows = []
    for y in a.years:
        hours = pd.date_range(f"{y}-01-01 01:00", f"{y + 1}-01-01 00:00", freq="h", tz="UTC")
        mid = hours - pd.Timedelta(minutes=30)
        cells = {}
        for r in meta.itertuples():
            cell = weather.grid_key(r.latitude_rounded, r.longitude_rounded)
            if cell not in cells:
                # hourly cloud fraction: AR(1) around a seasonal mean
                c = np.empty(len(hours)); c[0] = 0.6
                mean = 0.65 + 0.1 * np.cos(2 * np.pi * (hours.dayofyear.values - 15) / 365)
                for i in range(1, len(c)):
                    c[i] = mean[i] + 0.93 * (c[i - 1] - mean[i - 1]) + rng.normal(0, 0.12)
                c = np.clip(c, 0, 1)
                sp = pvlib.solarposition.get_solarposition(mid, *cell)
                cs = pvlib.location.Location(*cell).get_clearsky(mid, model="ineichen")
                kt = 1 - 0.75 * c ** 3.4
                ghi = (cs["ghi"].values * kt).clip(0)
                e = pvlib.irradiance.erbs(ghi, sp["apparent_zenith"].values, mid)
                temp = 10 + 7 * np.sin(2 * np.pi * (hours.dayofyear.values - 110) / 365) + 4 * np.sin(2 * np.pi * (hours.hour.values - 9) / 24)
                # the "forecast" the model sees: truth plus forecast error
                cf = np.clip(c + rng.normal(0, 0.15, len(c)), 0, 1)
                ghi_f = (cs["ghi"].values * (1 - 0.75 * cf ** 3.4)).clip(0)
                ef = pvlib.irradiance.erbs(ghi_f, sp["apparent_zenith"].values, mid)
                wx = pd.DataFrame({"temperature_2m": temp + rng.normal(0, 1, len(c)),
                                   "relative_humidity_2m": 70 + 20 * cf,
                                   "cloud_cover_low": 100 * cf, "cloud_cover_mid": 100 * np.clip(cf * 0.7, 0, 1),
                                   "cloud_cover_high": 100 * np.clip(cf * 0.4, 0, 1),
                                   "shortwave_radiation": ghi_f, "direct_normal_irradiance": ef["dni"].values,
                                   "diffuse_radiation": ef["dhi"].values, "wind_speed_10m": np.abs(rng.normal(4, 2, len(c))),
                                   "precipitation": np.where(cf > 0.85, rng.exponential(0.5, len(c)), 0.0)}, index=hours)
                wx.index.name = "hour"
                d = out / "wx" / "historical-forecast"; d.mkdir(parents=True, exist_ok=True)
                wx.to_parquet(d / f"{cell[0]:.3f}_{cell[1]:.3f}_{y}.parquet")
                cells[cell] = (sp, ghi, e, temp)
            sp, ghi, e, temp = cells[cell]
            poa = pvlib.irradiance.get_total_irradiance(r.tilt, r.orientation, sp["apparent_zenith"], sp["azimuth"],
                                                        e["dni"], ghi, e["dhi"], model="isotropic")["poa_global"].values.clip(0)
            t_cell = temp + poa / 800 * 20
            shade = np.where(sp["apparent_elevation"].values < 12, 0.5, 1.0)       # a horizon obstruction
            p_kw = r.kWp * 0.82 * poa / 1000 * (1 - 0.004 * (t_cell - 25)) * shade
            p_kw = np.minimum(p_kw, 0.85 * r.kWp) * rng.normal(1, 0.03, len(p_kw))    # inverter clipping, noise
            wh_half = np.clip(p_kw, 0, None) * 1000 / 2
            for off in (pd.Timedelta(minutes=30), pd.Timedelta(0)):
                rows.append(pd.DataFrame({"ss_id": r.ss_id, "datetime_GMT": hours - off, "generation_Wh": wh_half}))
    gen = pd.concat(rows)
    gen["year"] = gen.datetime_GMT.dt.year; gen["month"] = gen.datetime_GMT.dt.month
    for (y, m), g in gen.groupby(["year", "month"]):
        if y not in a.years:
            continue
        d = root / "30_minutely" / f"year={y}" / f"month={m:02d}"; d.mkdir(parents=True, exist_ok=True)
        g.sort_values(["ss_id", "datetime_GMT"]).drop(columns=["year", "month"]).assign(
            datetime_GMT=lambda x: x.datetime_GMT.dt.tz_localize(None)).to_parquet(d / "data.parquet", index=False)
    print(f"fixture written to {out} ({a.n} systems, years {a.years})")


if __name__ == "__main__":
    main()
