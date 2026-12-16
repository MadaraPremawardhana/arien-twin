"""Assemble (system, day) training samples from uk_pv yields and cached weather."""
from __future__ import annotations

import numpy as np
import pandas as pd

from . import config, features, weather

I_CS_GHI = config.FEATURES.index("cs_ghi")
I_COSZ = config.FEATURES.index("cos_zenith")
I_POA_WX = config.FEATURES.index("poa_wx")
I_CS_POA = config.FEATURES.index("cs_poa")


def build(meta_sel: pd.DataFrame, hourly: pd.DataFrame, wx_by_cell: dict, year: int) -> dict:
    Xs, Ys, Ms, ids, dates = [], [], [], [], []
    stats = {"systems": 0, "days_total": 0, "days_kept": 0, "days_dead": 0}
    by_sys = {k: g.set_index("hour")["yield"] for k, g in hourly.groupby("ss_id")}
    for r in meta_sel.itertuples():
        if r.ss_id not in by_sys:
            continue
        wx = wx_by_cell.get(weather.grid_key(r.lat, r.lon))
        if wx is None:
            continue
        wx = wx[(wx.index > pd.Timestamp(f"{year}-01-01", tz="UTC")) & (wx.index <= pd.Timestamp(f"{year + 1}-01-01", tz="UTC"))]
        feat = features.build_features(wx, r.lat, r.lon, r.tilt, r.orientation)
        X, Y, present, days, _ = features.to_days(feat, by_sys[r.ss_id])
        daylight = X[:, :, I_CS_GHI] > 0
        night = (~daylight) & (X[:, :, I_COSZ] < 0)
        Y = np.where(np.isnan(Y) & night, 0.0, Y)               # sun down: output is zero
        has = ~np.isnan(Y)
        cov = (has & daylight).sum(1) / np.maximum(daylight.sum(1), 1)
        # outage / snow-cover days: almost nothing generated on a day the weather says was bright
        e_pv = np.nansum(np.where(daylight, Y, 0), 1)
        e_wx = (X[:, :, I_POA_WX] * daylight).sum(1)
        dead = (e_wx > 1.0) & (e_pv < 0.05 * e_wx)
        keep = (cov >= config.MIN_COVERAGE) & present.all(1) & ~dead
        stats["systems"] += 1
        stats["days_total"] += len(days)
        stats["days_dead"] += int(dead.sum())
        stats["days_kept"] += int(keep.sum())
        Xs.append(X[keep]); Ys.append(np.nan_to_num(Y[keep])); Ms.append(has[keep])
        ids += [r.ss_id] * int(keep.sum()); dates += [d for d, k in zip(days, keep) if k]
    return {
        "X": np.concatenate(Xs) if Xs else np.zeros((0, config.SEQ_LEN, config.N_FEATURES), np.float32),
        "Y": np.concatenate(Ys).astype(np.float32) if Ys else np.zeros((0, config.SEQ_LEN), np.float32),
        "M": np.concatenate(Ms) if Ms else np.zeros((0, config.SEQ_LEN), bool),
        "ss_id": np.array(ids), "date": np.array([str(d.date()) for d in dates]), "stats": stats,
    }


def concat(parts: list[dict]) -> dict:
    keys = ["X", "Y", "M", "ss_id", "date"]
    return {k: np.concatenate([p[k] for p in parts]) for k in keys}


def subset(d: dict, mask: np.ndarray) -> dict:
    return {k: v[mask] for k, v in d.items() if isinstance(v, np.ndarray)}
