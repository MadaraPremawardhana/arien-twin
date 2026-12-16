"""Plane A forecast endpoint for ARIEN SNN-1 (FastAPI + ONNX Runtime, CPU only).

    ARIEN_SNN_MODEL=/models/arien_snn1.onnx uvicorn service.app:app --port 8080

POST /v1/forecast/snn
    {"latitude": 52.0, "longitude": -0.98, "tilt": 35, "azimuth": 180, "kwp": 5.16,
     "weather": {"time": ["2026-12-04T01:00Z", ...], "shortwave_radiation": [...], ...}}   # optional
    azimuth is a compass bearing (90 east, 180 south). Weather times are UTC hour-END labels in
    Open-Meteo's hourly shape; if "weather" is omitted the service fetches Open-Meteo's 7-day forecast.
    Production should pass Plane A's cached weather so the twin, the dashboard and every model use the
    same inputs.
returns hourly kW (unshaded, typical UK rooftop losses as learned from uk_pv) and daily kWh.
The 3D twin applies its own per-cell shading on top (see the spec).
"""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

import numpy as np
import onnxruntime as ort
import pandas as pd
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from arien_snn import config, features, weather  # noqa: E402

MODEL_PATH = Path(os.environ.get("ARIEN_SNN_MODEL", Path(__file__).resolve().parents[1] / "models" / "arien_snn1.onnx"))
app = FastAPI(title="ARIEN SNN-1 forecast", version="0.1.0")
_sess: ort.InferenceSession | None = None


def session() -> ort.InferenceSession:
    global _sess
    if _sess is None:
        if not MODEL_PATH.exists():
            raise HTTPException(503, f"model file not found: {MODEL_PATH.name}")
        so = ort.SessionOptions(); so.intra_op_num_threads = 1
        _sess = ort.InferenceSession(str(MODEL_PATH), so, providers=["CPUExecutionProvider"])
    return _sess


def model_card() -> dict:
    side = MODEL_PATH.with_suffix(".json")
    return json.loads(side.read_text()) if side.exists() else {}


class Request(BaseModel):
    latitude: float = Field(ge=-90, le=90)
    longitude: float = Field(ge=-180, le=180)
    tilt: float = Field(ge=0, le=90)
    azimuth: float = Field(ge=0, le=360, description="compass bearing the panels face; 180 = south")
    kwp: float = Field(gt=0, le=10000)
    weather: dict | None = None


def run(req: Request, wx: pd.DataFrame) -> dict:
    if wx["shortwave_radiation"].isna().all():
        raise HTTPException(422, "weather needs shortwave_radiation")
    feat = features.build_features(wx, req.latitude, req.longitude, req.tilt, req.azimuth)
    X, _, present, days, full = features.to_days(feat)
    y = session().run(None, {"features": X})[0]
    y = np.clip(y, 0, config.MAX_YIELD) * (X[..., config.FEATURES.index("cs_ghi")] > 0)
    s = pd.Series(y.reshape(-1), index=full)[present.reshape(-1)]
    s = s.reindex(wx.index).fillna(0.0)
    kw = (s * req.kwp).round(4)
    daily = kw.groupby((kw.index - pd.Timedelta(minutes=1)).floor("D")).sum()   # kWh: hourly kW x 1 h
    card = model_card()
    return {
        "model": card.get("model", "ARIEN SNN-1"), "model_file": MODEL_PATH.name,
        "experimental": True,
        "units": {"time": "UTC, end of hour", "kw": "mean kW over the hour", "kwh": "kWh per UTC day"},
        "hourly": {"time": [t.strftime("%Y-%m-%dT%H:%MZ") for t in kw.index], "kw": kw.tolist(),
                   "kw_per_kwp": s.round(5).tolist()},
        "daily": [{"date": str(d.date()), "kwh": round(float(v), 3)} for d, v in daily.items()],
        "notes": ["Unshaded output for a typical UK rooftop; apply site shading in the twin.",
                  "Learned model, trained on UK systems only; not validated outside Great Britain."],
    }


@app.get("/healthz")
def healthz():
    return {"ok": MODEL_PATH.exists(), "model": MODEL_PATH.name}


@app.get("/v1/models/snn")
def card():
    return model_card()


def _weather(req: Request) -> tuple[pd.DataFrame, str]:
    if req.weather:
        try:
            wx = weather.from_payload(req.weather)
        except (KeyError, ValueError) as e:
            raise HTTPException(422, f"bad weather payload: {e}")
        return wx, "caller"
    got = weather.fetch([(req.latitude, req.longitude)], "", "", source="forecast")
    return next(iter(got.values())), "open-meteo forecast"


@app.post("/v1/forecast/snn")
def forecast(req: Request):
    wx, source = _weather(req)
    out = run(req, wx)
    out["weather_source"] = source
    return out


@app.post("/v1/features/snn")
def feature_tensor(req: Request):
    """The model's input tensor [days, 24, F] for clients that run the ONNX file themselves
    (Unreal NNE, onnxruntime-web), so no client re-implements the feature code."""
    wx, source = _weather(req)
    feat = features.build_features(wx, req.latitude, req.longitude, req.tilt, req.azimuth)
    X, _, present, days, full = features.to_days(feat)
    return {"shape": list(X.shape), "features": config.FEATURES, "data": X.reshape(-1).round(6).tolist(),
            "time": [t.strftime("%Y-%m-%dT%H:%MZ") for t in full], "present": present.reshape(-1).tolist(),
            "weather_source": source}
