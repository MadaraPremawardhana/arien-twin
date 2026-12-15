"""Per-hour model inputs, shared by training, ONNX export and the forecast service.

Sun geometry and the clear-sky reference come from pvlib (0.16). They are inputs to the network
only; ARIEN's own physics pathways are not changed or replaced here.
"""
from __future__ import annotations

import numpy as np
import pandas as pd
import pvlib

from . import config


def _poa(tilt, orient, zen, az, dni, ghi, dhi):
    poa = pvlib.irradiance.get_total_irradiance(
        surface_tilt=tilt, surface_azimuth=orient, solar_zenith=zen, solar_azimuth=az,
        dni=dni, ghi=ghi, dhi=dhi, albedo=0.2, model="isotropic")["poa_global"]
    return np.clip(np.nan_to_num(np.asarray(poa, dtype=float)), 0, None)


def build_features(wx: pd.DataFrame, lat: float, lon: float, tilt: float, orient: float) -> pd.DataFrame:
    """wx: hourly weather indexed by hour-END (UTC). Returns config.FEATURES columns on the same index.

    orient is a compass azimuth (0 = north, 90 = east, 180 = south), as in pvlib and uk_pv.
    """
    idx = wx.index
    mid = idx - pd.Timedelta(minutes=30)                      # sun at the middle of the hour
    sp = pvlib.solarposition.get_solarposition(mid, lat, lon)
    zen = sp["apparent_zenith"].values
    az = sp["azimuth"].values
    loc = pvlib.location.Location(lat, lon)
    cs = loc.get_clearsky(mid, model="ineichen")
    w = wx.copy()
    w = w.interpolate(limit=3, limit_direction="both")
    ghi = w["shortwave_radiation"].clip(lower=0).fillna(0).values
    if w["direct_normal_irradiance"].isna().all() or w["diffuse_radiation"].isna().all():
        e = pvlib.irradiance.erbs(ghi, zen, mid)
        dni, dhi = e["dni"].values, e["dhi"].values
    else:
        dni = w["direct_normal_irradiance"].clip(lower=0).fillna(0).values
        dhi = w["diffuse_radiation"].clip(lower=0).fillna(0).values
    cs_poa = _poa(tilt, orient, zen, az, cs["dni"].values, cs["ghi"].values, cs["dhi"].values)
    poa_wx = _poa(tilt, orient, zen, az, dni, ghi, dhi)
    aoi = pvlib.irradiance.aoi(tilt, orient, zen, az)
    kt = np.where(cs["ghi"].values > 20, ghi / np.maximum(cs["ghi"].values, 1e-6), 0.0).clip(0, 1.5)
    doy = idx.dayofyear.values
    f = pd.DataFrame(index=idx)
    f["cos_zenith"] = np.cos(np.radians(zen))
    f["sin_az"], f["cos_az"] = np.sin(np.radians(az)), np.cos(np.radians(az))
    f["cos_aoi"] = np.cos(np.radians(aoi)).clip(-1, 1) * (zen < 90)
    f["cs_ghi"] = cs["ghi"].values / 1000.0
    f["cs_poa"] = np.asarray(cs_poa) / 1000.0
    f["ghi"], f["dni"], f["dhi"] = ghi / 1000.0, dni / 1000.0, dhi / 1000.0
    f["poa_wx"] = np.asarray(poa_wx) / 1000.0
    f["kt"] = kt
    for k, col in (("cc_low", "cloud_cover_low"), ("cc_mid", "cloud_cover_mid"), ("cc_high", "cloud_cover_high")):
        f[k] = (w[col].fillna(50.0).values / 100.0).clip(0, 1)
    f["temp"] = w["temperature_2m"].fillna(10.0).values / 40.0
    f["rh"] = w["relative_humidity_2m"].fillna(80.0).values / 100.0
    f["wind"] = w["wind_speed_10m"].fillna(3.0).values / 20.0
    f["precip"] = np.log1p(w["precipitation"].fillna(0.0).clip(lower=0).values) / 2.0
    f["tilt"] = tilt / 90.0
    f["sin_orient"], f["cos_orient"] = np.sin(np.radians(orient)), np.cos(np.radians(orient))
    f["lat"] = (lat - 54.0) / 4.0
    f["sin_doy"], f["cos_doy"] = np.sin(2 * np.pi * doy / 365.25), np.cos(2 * np.pi * doy / 365.25)
    return f[config.FEATURES].astype(np.float32)


def to_days(feat: pd.DataFrame, target: pd.Series | None = None):
    """Cut an hourly frame into whole UTC days of config.SEQ_LEN hours (hour-ending 01:00 .. 24:00).

    Returns X [D, 24, F], Y [D, 24] (NaN where unknown) and the list of day labels. Partial days are
    padded with NaN features (filled with 0) and flagged in the mask returned with Y.
    """
    hours = feat.index
    day = (hours - pd.Timedelta(minutes=1)).floor("D")       # 00:00 belongs to the previous day
    days = sorted(day.unique())
    full = pd.DatetimeIndex([d + pd.Timedelta(hours=h + 1) for d in days for h in range(config.SEQ_LEN)])
    F = feat.reindex(full)
    present = ~F.isna().any(axis=1).values
    X = F.fillna(0.0).values.reshape(len(days), config.SEQ_LEN, -1).astype(np.float32)
    if target is None:
        Y = np.full((len(days), config.SEQ_LEN), np.nan, dtype=np.float32)
    else:
        Y = target.reindex(full).values.reshape(len(days), config.SEQ_LEN).astype(np.float32)
    return X, Y, present.reshape(len(days), config.SEQ_LEN), list(days), full
