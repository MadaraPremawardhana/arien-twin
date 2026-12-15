"""Loading and cleaning Open Climate Fix's `uk_pv` dataset (Hugging Face: openclimatefix/uk_pv, CC BY 4.0).

Layout (dataset card, checked 3 Dec 2026):
    metadata.csv   ss_id, start_datetime_GMT, end_datetime_GMT, latitude_rounded, longitude_rounded,
                   orientation (deg), tilt (deg, 0 = horizontal), kWp
    bad_data.csv   ss_id, start_datetime_GMT, end_datetime_GMT (blank = to the end), reason
    30_minutely/year=YYYY/month=MM/data.parquet   ss_id, datetime_GMT, generation_Wh
        each row = energy in the half hour ENDING at datetime_GMT.

We work hourly to match Open-Meteo's hourly weather (radiation = mean of the preceding hour), so
both series are labelled by the END of the hour, in UTC.
"""
from __future__ import annotations

from pathlib import Path

import numpy as np
import pandas as pd
import pyarrow.dataset as ds

from . import config


def load_metadata(root: str | Path) -> pd.DataFrame:
    m = pd.read_csv(Path(root) / "metadata.csv")
    m = m.rename(columns={"latitude_rounded": "lat", "longitude_rounded": "lon"})
    need = {"ss_id", "lat", "lon", "orientation", "tilt", "kWp"}
    if not need <= set(m.columns):
        raise SystemExit(f"metadata.csv: expected columns {sorted(need)}, found {list(m.columns)}")
    return m


def coverage(hourly: pd.DataFrame, years: list[int]) -> pd.DataFrame:
    """Share of each year's hours with a valid hourly value, per system (night hours count too)."""
    h = hourly.assign(year=hourly.hour.dt.year)
    c = h.groupby(["ss_id", "year"]).size().unstack(fill_value=0)
    for y in years:
        if y not in c:
            c[y] = 0
    hours = {y: (366 if y % 4 == 0 else 365) * 24 for y in years}
    return pd.DataFrame({y: c[y] / hours[y] for y in years})


def load_bad_data(root: str | Path) -> pd.DataFrame:
    p = Path(root) / "bad_data.csv"
    if not p.exists():
        return pd.DataFrame(columns=["ss_id", "start", "end", "reason"])
    b = pd.read_csv(p)
    b["start"] = pd.to_datetime(b["start_datetime_GMT"], utc=True, errors="coerce")
    b["end"] = pd.to_datetime(b["end_datetime_GMT"], utc=True, errors="coerce")
    return b[["ss_id", "start", "end", "reason"]]


def select_systems(meta: pd.DataFrame, n: int, seed: int = 0, bad: pd.DataFrame | None = None,
                   years: list[int] | None = None) -> pd.DataFrame:
    """Pick `n` systems with usable metadata, spread across Great Britain by latitude band.

    Excludes systems flagged in bad_data.csv for the whole record (blank end and no start), keeps
    kWp within config.KWP_RANGE and tilt 0-70 degrees with a known orientation, and (when `years` is
    given) systems whose record in metadata.csv spans those years.
    """
    m = meta.dropna(subset=["lat", "lon", "tilt", "orientation", "kWp"]).copy()
    if years and "start_datetime_GMT" in m and "end_datetime_GMT" in m:   # record spans the years used
        st = pd.to_datetime(m.start_datetime_GMT, utc=True, errors="coerce")
        en = pd.to_datetime(m.end_datetime_GMT, utc=True, errors="coerce")
        m = m[(st <= pd.Timestamp(f"{min(years)}-01-15", tz="UTC")) & (en >= pd.Timestamp(f"{max(years)}-12-15", tz="UTC"))]
    m = m[(m.kWp >= config.KWP_RANGE[0]) & (m.kWp <= config.KWP_RANGE[1])]
    m = m[(m.tilt >= 0) & (m.tilt <= 70) & (m.orientation >= 0) & (m.orientation <= 360)]
    if bad is not None and len(bad):
        whole = bad[bad.start.isna() & bad.end.isna()].ss_id.unique()
        m = m[~m.ss_id.isin(whole)]
    rng = np.random.default_rng(seed)
    m["band"] = pd.cut(m.lat, bins=[49, 51, 52, 53, 54, 56, 61], labels=False)
    per_band = max(1, n // max(1, m.band.nunique()))
    picks = []
    for _, g in m.groupby("band"):
        k = min(len(g), per_band)
        picks.append(g.iloc[rng.choice(len(g), size=k, replace=False)])
    out = pd.concat(picks)
    if len(out) < n:  # top up from the remainder
        rest = m[~m.ss_id.isin(out.ss_id)]
        k = min(len(rest), n - len(out))
        out = pd.concat([out, rest.iloc[rng.choice(len(rest), size=k, replace=False)]])
    return out.drop(columns="band").head(n).reset_index(drop=True)


def load_generation(root: str | Path, years: list[int], ss_ids: list[int]) -> pd.DataFrame:
    """Read 30-minute generation for the given systems and years (Hive partitions year=/month=)."""
    base = Path(root) / "30_minutely"
    dataset = ds.dataset(str(base), format="parquet", partitioning="hive")
    flt = ds.field("ss_id").isin(list(map(int, ss_ids)))
    if "year" in dataset.schema.names:
        flt = flt & ds.field("year").isin(list(map(int, years)))
    tbl = dataset.to_table(columns=["ss_id", "datetime_GMT", "generation_Wh"], filter=flt)
    df = tbl.to_pandas()
    df["datetime_GMT"] = pd.to_datetime(df["datetime_GMT"], utc=True)
    return df


def drop_bad_periods(gen: pd.DataFrame, bad: pd.DataFrame) -> pd.DataFrame:
    if bad is None or not len(bad):
        return gen
    keep = np.ones(len(gen), dtype=bool)
    for r in bad[bad.ss_id.isin(gen.ss_id.unique())].itertuples():
        start = r.start if pd.notna(r.start) else pd.Timestamp.min.tz_localize("UTC")
        end = r.end if pd.notna(r.end) else pd.Timestamp.max.tz_localize("UTC")
        sel = (gen.ss_id.values == r.ss_id) & (gen.datetime_GMT >= start).values & (gen.datetime_GMT <= end).values
        keep &= ~sel
    return gen[keep]


def to_hourly_yield(gen: pd.DataFrame, meta: pd.DataFrame) -> pd.DataFrame:
    """Half-hourly Wh -> hourly mean power per kWp (kW/kWp), labelled by hour end (UTC).

    A half hour ending 12:30 and one ending 13:00 both belong to the hour ending 13:00. Hours with
    fewer than two valid half hours, negative values, or yield above config.MAX_YIELD are dropped.
    """
    g = gen[(gen.generation_Wh >= 0) & gen.generation_Wh.notna()].copy()
    g["hour"] = g.datetime_GMT.dt.ceil("h")
    h = g.groupby(["ss_id", "hour"]).generation_Wh.agg(["sum", "count"]).reset_index()
    h = h[h["count"] == 2]
    h = h.merge(meta[["ss_id", "kWp"]], on="ss_id")
    h["yield"] = h["sum"] / 1000.0 / h["kWp"]          # Wh in one hour -> kW mean -> per kWp
    h = h[h["yield"] <= config.MAX_YIELD]
    return h[["ss_id", "hour", "yield"]]


def check_orientation_convention(hourly: pd.DataFrame, meta: pd.DataFrame) -> dict:
    """Sanity check that `orientation` is a compass azimuth (90 = east, 180 = south, 270 = west).

    East-facing systems should peak earlier in the (UTC) day than west-facing ones. Returns the
    mean hour of the yield-weighted centroid for east-ish and west-ish systems. Needs real data.
    """
    h = hourly.merge(meta[["ss_id", "orientation", "lon"]], on="ss_id")
    # solar-time hour (UTC hour + lon/15) so longitude does not blur the comparison
    h["solar_hour"] = (h.hour.dt.hour - 0.5 + h.lon / 15.0) % 24
    c = h.groupby("ss_id").apply(lambda d: np.average(d.solar_hour, weights=d["yield"] + 1e-9), include_groups=False)
    o = meta.set_index("ss_id").orientation.reindex(c.index)
    east = c[(o > 45) & (o < 135)].mean()
    west = c[(o > 225) & (o < 315)].mean()
    return {"east_centroid_solar_hour": float(east), "west_centroid_solar_hour": float(west),
            "compass_convention_ok": bool(east < west) if np.isfinite(east) and np.isfinite(west) else None}
