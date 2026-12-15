"""Training and evaluation for SNN-1 and its baselines."""
from __future__ import annotations

import json
import time
from pathlib import Path

import numpy as np
import torch

from . import config
from .model import Standardize, build, physics_proxy

I_CS_GHI = config.FEATURES.index("cs_ghi")
SEASON = {12: "DJF", 1: "DJF", 2: "DJF", 3: "MAM", 4: "MAM", 5: "MAM",
          6: "JJA", 7: "JJA", 8: "JJA", 9: "SON", 10: "SON", 11: "SON"}

# Energy per operation used across the SNN literature: 32-bit float at 45 nm (Horowitz, ISSCC 2014).
# Indicative only: it assumes hardware that skips work when no spike arrives (neuromorphic chips).
E_MAC_PJ, E_AC_PJ = 4.6, 0.9


def _t(a):
    return torch.as_tensor(a)


def fit_scalers(model, X: np.ndarray):
    Xt = _t(X)
    for m in model.modules():
        if isinstance(m, Standardize):
            m.fit(Xt)


def predict(model, X: np.ndarray, batch: int = 1024) -> np.ndarray:
    model.eval()
    out = []
    with torch.no_grad():
        for i in range(0, len(X), batch):
            out.append(model(_t(X[i:i + batch])).numpy())
    y = np.concatenate(out) if out else np.zeros((0, config.SEQ_LEN), np.float32)
    return postprocess(y, X)


def postprocess(y: np.ndarray, X: np.ndarray) -> np.ndarray:
    """Clip to the physical range and force zero when the clear sky has no sun."""
    y = np.clip(y, 0.0, config.MAX_YIELD)
    return np.where(X[..., I_CS_GHI] > 0, y, 0.0).astype(np.float32)


def fit_pr(X: np.ndarray, Y: np.ndarray, M: np.ndarray) -> float:
    b = physics_proxy(_t(X), 1.0).numpy()
    w = M & (X[..., I_CS_GHI] > 0)
    return float((Y[w] * b[w]).sum() / max((b[w] ** 2).sum(), 1e-9))


def metrics(pred: np.ndarray, Y: np.ndarray, M: np.ndarray, X: np.ndarray, dates=None) -> dict:
    """Errors in kW per kWp over daylight hours with a measurement (so MAE 0.05 = 5% of capacity)."""
    w = M & (X[..., I_CS_GHI] > 0)
    e = (pred - Y)[w]
    out = {"hours": int(w.sum()), "MAE": float(np.abs(e).mean()), "RMSE": float(np.sqrt((e ** 2).mean())),
           "MBE": float(e.mean())}
    full = M.all(1)                                       # daily energy on fully measured days
    if full.any():
        ep, ey = pred[full].sum(1), Y[full].sum(1)
        ok = ey > 0.05
        out["daily_energy_MAPE"] = float(np.mean(np.abs(ep[ok] - ey[ok]) / ey[ok]))
        out["daily_energy_bias"] = float((ep[ok].sum() - ey[ok].sum()) / ey[ok].sum())
    if dates is not None:
        months = np.array([int(d[5:7]) for d in dates])
        for s in ("DJF", "MAM", "JJA", "SON"):
            sel = np.array([SEASON[m] == s for m in months])
            ws = w & sel[:, None]
            if ws.any():
                out[f"RMSE_{s}"] = float(np.sqrt(((pred - Y)[ws] ** 2).mean()))
    return out


def train(name: str, tr: dict, va: dict, out_dir: str | Path, hidden: int = 64, epochs: int = 25,
          batch: int = 256, lr: float = 2e-3, patience: int = 4, rate_target: float = 0.1,
          rate_weight: float = 0.5, seed: int = 0, threads: int = 2, log=print, model_kw: dict | None = None) -> dict:
    torch.manual_seed(seed); np.random.seed(seed); torch.set_num_threads(threads)
    out_dir = Path(out_dir); out_dir.mkdir(parents=True, exist_ok=True)
    model_kw = model_kw or {}
    model = build(name, hidden, **model_kw)
    fit_scalers(model, tr["X"])
    opt = torch.optim.AdamW(model.parameters(), lr=lr, weight_decay=1e-4)
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=epochs)
    Xtr, Ytr, Mtr = _t(tr["X"]), _t(tr["Y"]), _t(tr["M"]).float()
    best, best_state, bad, history = np.inf, None, 0, []
    t0 = time.time()
    for ep in range(epochs):
        model.train()
        perm = torch.randperm(len(Xtr))
        tot, nb = 0.0, 0
        for i in range(0, len(perm), batch):
            idx = perm[i:i + batch]
            x, y, m = Xtr[idx], Ytr[idx], Mtr[idx]
            p = model(x)
            loss = ((p - y) ** 2 * m).sum() / m.sum().clamp_min(1)
            if name == "snn" and rate_weight > 0:          # keep firing sparse (cheaper on neuromorphic HW)
                s = model.last_spikes
                rate = (s["l1"] + s["l2"]) / (2 * s["B"] * s["T"] * model.n_sub * model.hidden)
                loss = loss + rate_weight * torch.relu(rate - rate_target) ** 2
            opt.zero_grad(); loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            opt.step()
            tot += loss.item(); nb += 1
        sched.step()
        pv = predict(model, va["X"])
        mv = metrics(pv, va["Y"], va["M"], va["X"])
        history.append({"epoch": ep + 1, "train_loss": tot / max(nb, 1), "val_RMSE": mv["RMSE"],
                        "val_MAE": mv["MAE"], "elapsed_s": round(time.time() - t0, 1)})
        log(f"[{name}] epoch {ep + 1:2d}  train {tot / max(nb, 1):.5f}  val RMSE {mv['RMSE']:.4f}  MAE {mv['MAE']:.4f}  ({time.time() - t0:.0f}s)")
        if mv["RMSE"] < best - 1e-5:
            best, bad = mv["RMSE"], 0
            best_state = {k: v.detach().clone() for k, v in model.state_dict().items()}
        else:
            bad += 1
            if bad >= patience:
                break
    model.load_state_dict(best_state)
    torch.save({"name": name, "hidden": hidden, "kw": model_kw, "state": best_state, "features": config.FEATURES,
                "seq_len": config.SEQ_LEN, "n_sub": config.N_SUB}, out_dir / f"{name}.pt")
    (out_dir / f"{name}_history.json").write_text(json.dumps(history, indent=1))
    return {"model": model, "history": history, "train_s": round(time.time() - t0, 1)}


def load(path: str | Path):
    ck = torch.load(path, map_location="cpu", weights_only=False)
    m = build(ck["name"], ck["hidden"], **ck.get("kw", {}))
    m.load_state_dict(ck["state"])
    m.eval()
    return m


def energy_report(model, X: np.ndarray, gru_macs: float | None = None) -> dict:
    """Operations and indicative energy per 24-hour forecast for the SNN, against a GRU."""
    model.eval()
    with torch.no_grad():
        model(_t(X[:2048]))
    ops = model.synops_per_day()
    e_snn = ops["AC"] * E_AC_PJ + ops["MAC"] * E_MAC_PJ
    rep = {**ops, "energy_pJ_per_day_forecast": e_snn}
    if gru_macs:
        rep["gru_MAC"] = gru_macs
        rep["gru_energy_pJ"] = gru_macs * E_MAC_PJ
        rep["snn_vs_gru_energy_ratio"] = e_snn / (gru_macs * E_MAC_PJ)
    return rep


def cpu_latency_ms(model, n_days: int = 7, reps: int = 20) -> float:
    x = torch.zeros(n_days, config.SEQ_LEN, config.N_FEATURES)
    model.eval()
    with torch.no_grad():
        model(x)
        t0 = time.perf_counter()
        for _ in range(reps):
            model(x)
    return (time.perf_counter() - t0) / reps * 1000
