"""Hourly weather from Open-Meteo, cached on disk.

Training uses the Historical Forecast API (archived model forecasts, so the network learns from the
same kind of input it gets at inference) or the ERA5 archive. Inference uses the Forecast API, or
weather supplied by the caller (Plane A's shared weather cache), which is preferred in production.

Licence: Open-Meteo data are CC BY 4.0; the free API is for non-commercial use. Commercial training
or serving needs an Open-Meteo API subscription (see the handoff memo).
"""
from __future__ import annotations

import json
import time
from pathlib import Path

import httpx
import numpy as np
import pandas as pd

from . import config

ENDPOINTS = {
    "historical-forecast": "https://historical-forecast-api.open-meteo.com/v1/forecast",
    "archive": "https://archive-api.open-meteo.com/v1/archive",
    "forecast": "https://api.open-meteo.com/v1/forecast",
}


def grid_key(lat: float, lon: float, step: float | None = None) -> tuple[float, float]:
    step = step or config.WX_GRID_DEG
    return (round(round(lat / step) * step, 3), round(round(lon / step) * step, 3))


def _frame(block: dict) -> pd.DataFrame:
    h = block["hourly"]
    df = pd.DataFrame({k: h[k] for k in config.WEATHER_VARS if k in h})
    df.index = pd.to_datetime(h["time"], utc=True)   # requested with timezone=GMT
    df.index.name = "hour"
    return df


class DailyLimit(RuntimeError):
    """Open-Meteo refused with its daily limit: waiting in the same run will not help."""


def weighted_calls(n_locations: int, n_days: int, n_vars: int = len(config.WEATHER_VARS)) -> float:
    """Open-Meteo counts a request as several calls when it asks for more than 10 variables or more
    than two weeks of data, once per location."""
    return n_locations * max(1.0, n_vars / 10) * max(1.0, n_days / 14)


def fetch(points: list[tuple[float, float]], start: str, end: str, source: str = "historical-forecast",
          api_key: str | None = None, client: httpx.Client | None = None, batch: int = 10,
          calls_per_hour: float | None = None, max_wait_s: float = 3 * 3600, log=print
          ) -> dict[tuple[float, float], pd.DataFrame]:
    """Fetch hourly weather for several points (Open-Meteo accepts comma-separated coordinates).

    calls_per_hour paces requests by Open-Meteo's weighted call count. The free API allows 600 calls a
    minute, 5,000 an hour and 10,000 a day; default pacing (free API, no key) is 4,500 an hour.
    Rate-limit answers (HTTP 429) are retried with growing waits for up to max_wait_s in total.
    """
    own = client is None
    client = client or httpx.Client(timeout=180)
    if calls_per_hour is None:
        calls_per_hour = None if api_key else 4500.0
    n_days = 7 if source == "forecast" else (pd.Timestamp(end) - pd.Timestamp(start)).days + 1
    out: dict[tuple[float, float], pd.DataFrame] = {}
    waited = 0.0
    try:
        for i in range(0, len(points), batch):
            chunk = points[i:i + batch]
            params = {
                "latitude": ",".join(f"{p[0]:.3f}" for p in chunk),
                "longitude": ",".join(f"{p[1]:.3f}" for p in chunk),
                "hourly": ",".join(config.WEATHER_VARS),
                "timezone": "GMT", "wind_speed_unit": "ms",
            }
            if source == "forecast":
                params["forecast_days"] = 7
            else:
                params["start_date"], params["end_date"] = start, end
            if api_key:
                params["apikey"] = api_key
            url = ENDPOINTS[source]
            if api_key:  # commercial endpoints use the customer- prefix
                url = url.replace("https://", "https://customer-")
            t0 = time.time()
            attempt = 0
            while True:
                try:
                    r = client.get(url, params=params)
                except httpx.HTTPError as e:          # network blip
                    r, err = None, str(e)
                if r is not None and r.status_code == 200:
                    break
                if r is not None and r.status_code == 429 and "daily" in r.text.lower():
                    raise DailyLimit(f"Open-Meteo daily limit: {r.text[:200]}")
                if r is not None and r.status_code not in (429, 500, 502, 503, 504):
                    raise RuntimeError(f"Open-Meteo {r.status_code}: {r.text[:300]}")
                attempt += 1
                wait = min(60 * 2 ** min(attempt, 5), 1800)
                if waited + wait > max_wait_s:
                    raise RuntimeError(f"Open-Meteo still refusing after {waited:.0f}s: "
                                       f"{(r.text[:200] if r is not None else err)}")
                log(f"  weather: HTTP {r.status_code if r is not None else 'error'}, waiting {wait}s "
                    f"({(r.text[:120] if r is not None else err)})")
                time.sleep(wait)
                waited += wait
            data = r.json()
            blocks = data if isinstance(data, list) else [data]
            for p, b in zip(chunk, blocks):
                out[p] = _frame(b)
            log(f"  weather: {min(i + batch, len(points))}/{len(points)} points ({source} {start}..{end})")
            if calls_per_hour:
                need = weighted_calls(len(chunk), n_days) / calls_per_hour * 3600
                spent = time.time() - t0
                if need > spent:          # also after the last batch: the caller may send more
                    time.sleep(need - spent)
    finally:
        if own:
            client.close()
    return out


def cached(points: list[tuple[float, float]], year: int, cache_dir: str | Path,
           source: str = "historical-forecast", batch: int = 10, allow_partial: bool = False,
           **kw) -> dict[tuple[float, float], pd.DataFrame]:
    """Per grid cell and year parquet cache in `cache_dir/source/`, written batch by batch so an
    interrupted run resumes where it stopped. With allow_partial, a refusal (daily limit, or no answer
    after the retries) ends the fetching and returns the cells that are cached."""
    d = Path(cache_dir) / source
    d.mkdir(parents=True, exist_ok=True)
    have, need = {}, []
    for p in points:
        f = d / f"{p[0]:.3f}_{p[1]:.3f}_{year}.parquet"
        if f.exists():
            have[p] = pd.read_parquet(f)
        else:
            need.append(p)
    log = kw.get("log", print)
    for i in range(0, len(need), batch):
        try:
            got = fetch(need[i:i + batch], f"{year}-01-01", f"{year}-12-31", source=source, batch=batch, **kw)
        except RuntimeError as e:
            if not allow_partial:
                raise
            log(f"  weather: stopped fetching {year} ({e}); {len(have)} of {len(points)} cells available")
            break
        for p, df in got.items():
            df.to_parquet(d / f"{p[0]:.3f}_{p[1]:.3f}_{year}.parquet")
            have[p] = df
    return have


def from_payload(payload: dict) -> pd.DataFrame:
    """Weather supplied by the caller, in Open-Meteo's hourly shape: {"time": [...], var: [...]}.

    Times must be UTC hour-ending labels (ISO strings). Missing variables are filled with NaN and
    handled by features.build_features (cloud layers default to the total-cloud estimate, etc.).
    """
    df = pd.DataFrame({k: payload.get(k, [np.nan] * len(payload["time"])) for k in config.WEATHER_VARS})
    df.index = pd.to_datetime(payload["time"], utc=True)
    df.index.name = "hour"
    return df.astype(float)


def load_json_series(path: str | Path) -> pd.DataFrame:
    """Read a saved Open-Meteo JSON response (e.g. ARIEN's weather-data branch files)."""
    return _frame(json.loads(Path(path).read_text()))
