"""Unit and integration tests. Run: python -m pytest -q tests"""
from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import pandas as pd
import pytest
import torch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from arien_snn import config, data_ukpv, export, features  # noqa: E402
from arien_snn.model import LIF, SNN1  # noqa: E402


# ---------------------------------------------------------------- neuron model matches snnTorch
def test_lif_matches_snntorch_leaky():
    snn = pytest.importorskip("snntorch")
    torch.manual_seed(0)
    n, steps = 16, 50
    ours = LIF(n, beta=0.85).eval()
    ref = snn.Leaky(beta=torch.full((n,), 0.85), threshold=1.0, reset_mechanism="subtract", init_hidden=False)
    cur = torch.rand(steps, 4, n) * 0.6
    m_o = torch.zeros(4, n); s_o = torch.zeros(4, n); m_r = torch.zeros(4, n)
    for t in range(steps):
        s_o, m_o = ours(cur[t], m_o, s_o)
        s_r, m_r = ref(cur[t], m_r)
        assert torch.allclose(m_o, m_r, atol=1e-6)
        assert torch.equal(s_o, s_r)


def test_recurrent_lif_matches_snntorch_rleaky():
    snn = pytest.importorskip("snntorch")
    torch.manual_seed(1)
    n, steps = 8, 40
    ours = LIF(n, beta=0.9, recurrent=True).eval()
    ref = snn.RLeaky(beta=torch.full((n,), 0.9), linear_features=n, all_to_all=True, threshold=1.0,
                     reset_mechanism="subtract", init_hidden=False)
    with torch.no_grad():
        ref.recurrent.weight.copy_(ours.rec.weight)
        if ref.recurrent.bias is not None:
            ref.recurrent.bias.zero_()
    cur = torch.rand(steps, 3, n) * 0.5
    m_o = torch.zeros(3, n); s_o = torch.zeros(3, n); m_r = torch.zeros(3, n); s_r = torch.zeros(3, n)
    for t in range(steps):
        s_o, m_o = ours(cur[t], m_o, s_o)
        s_r, m_r = ref(cur[t], s_r, m_r)
        assert torch.allclose(m_o, m_r, atol=1e-5)
        assert torch.equal(s_o, s_r)


def test_surrogate_gives_gradient_and_binary_forward():
    m = SNN1(hidden=16)
    m.train()
    x = torch.rand(2, config.SEQ_LEN, config.N_FEATURES)
    y = m(x)
    y.sum().backward()
    assert m.fc1.weight.grad is not None and m.fc1.weight.grad.abs().sum() > 0
    assert y.shape == (2, config.SEQ_LEN)


def test_onnx_export_matches_torch(tmp_path):
    m = SNN1(hidden=16).eval()
    info = export.export_onnx(m, tmp_path / "m.onnx")
    assert info["max_abs_diff_vs_torch"] < 1e-4


# ---------------------------------------------------------------- data handling
def test_half_hours_aggregate_to_hour_ending():
    gen = pd.DataFrame({"ss_id": [1, 1, 1, 1],
                        "datetime_GMT": pd.to_datetime(["2024-06-01 12:30", "2024-06-01 13:00",
                                                        "2024-06-01 13:30", "2024-06-01 14:00"], utc=True),
                        "generation_Wh": [500.0, 700.0, 900.0, -5.0]})
    meta = pd.DataFrame({"ss_id": [1], "kWp": [2.0]})
    h = data_ukpv.to_hourly_yield(gen, meta)
    assert list(h.hour) == [pd.Timestamp("2024-06-01 13:00", tz="UTC")]   # 14:00 hour has a negative half
    assert h["yield"].iloc[0] == pytest.approx(1.2 / 2.0)                 # 1200 Wh in an hour / 2 kWp


def _wx(hours):
    n = len(hours)
    return pd.DataFrame({"temperature_2m": 12.0, "relative_humidity_2m": 80.0, "cloud_cover_low": 20.0,
                         "cloud_cover_mid": 10.0, "cloud_cover_high": 5.0, "shortwave_radiation": np.nan,
                         "direct_normal_irradiance": np.nan, "diffuse_radiation": np.nan,
                         "wind_speed_10m": 3.0, "precipitation": 0.0}, index=hours).assign(
        shortwave_radiation=np.linspace(0, 1, n) * 0 + 300.0)


def test_features_night_and_geometry():
    hours = pd.date_range("2024-06-21 01:00", periods=24, freq="h", tz="UTC")
    f = features.build_features(_wx(hours), 52.0, -1.0, 35.0, 180.0)
    assert list(f.columns) == config.FEATURES
    assert f.loc[hours[0], "cs_ghi"] == 0                       # 00:00-01:00 UTC, sun down in June at 52N
    noon = f.loc[pd.Timestamp("2024-06-21 13:00", tz="UTC")]    # hour ending 13:00 -> sun at 12:30 UTC
    assert noon.cos_zenith > 0.85 and noon.cs_poa > noon.cs_ghi * 0.9
    X, Y, present, days, full = features.to_days(f)
    assert X.shape == (1, 24, config.N_FEATURES) and present.all()


def test_east_panel_sees_morning_first():
    hours = pd.date_range("2024-06-21 01:00", periods=24, freq="h", tz="UTC")
    east = features.build_features(_wx(hours), 52.0, -1.0, 35.0, 90.0)
    west = features.build_features(_wx(hours), 52.0, -1.0, 35.0, 270.0)
    t8 = pd.Timestamp("2024-06-21 08:00", tz="UTC")
    assert east.loc[t8, "cs_poa"] > west.loc[t8, "cs_poa"]


# ---------------------------------------------------------------- service
def test_service_forecast(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    m = SNN1(hidden=16).eval()
    export.export_onnx(m, tmp_path / "arien_snn1.onnx", meta={"model": "ARIEN SNN-1 (test)"})
    monkeypatch.setenv("ARIEN_SNN_MODEL", str(tmp_path / "arien_snn1.onnx"))
    import importlib
    import service.app as svc
    importlib.reload(svc)
    c = TestClient(svc.app)
    hours = pd.date_range("2026-12-04 01:00", periods=72, freq="h", tz="UTC")
    wx = {"time": [t.strftime("%Y-%m-%dT%H:%MZ") for t in hours], "shortwave_radiation": [100.0] * 72,
          "temperature_2m": [5.0] * 72, "cloud_cover_low": [50.0] * 72}
    r = c.post("/v1/forecast/snn", json={"latitude": 52.0, "longitude": -0.98, "tilt": 35, "azimuth": 180,
                                         "kwp": 4.0, "weather": wx})
    assert r.status_code == 200, r.text
    j = r.json()
    assert len(j["hourly"]["kw"]) == 72 and len(j["daily"]) == 3
    assert j["hourly"]["kw"][0] == 0.0                           # night
    assert all(0 <= v <= 4.0 * config.MAX_YIELD for v in j["hourly"]["kw"])
    assert j["weather_source"] == "caller" and j["model"] == "ARIEN SNN-1 (test)"
    assert c.get("/healthz").json()["ok"]
    f = c.post("/v1/features/snn", json={"latitude": 52.0, "longitude": -0.98, "tilt": 35, "azimuth": 180,
                                         "kwp": 4.0, "weather": wx}).json()
    assert f["shape"] == [3, 24, config.N_FEATURES] and len(f["data"]) == 3 * 24 * config.N_FEATURES
    bad = c.post("/v1/forecast/snn", json={"latitude": 52, "longitude": 0, "tilt": 35, "azimuth": 400, "kwp": 4})
    assert bad.status_code == 422


# ---------------------------------------------------------------- weather client (fake Open-Meteo)
def test_weather_fetch_retries_and_paces(monkeypatch):
    import httpx
    from arien_snn import weather
    sleeps, calls = [], {"n": 0}
    monkeypatch.setattr(weather.time, "sleep", lambda s: sleeps.append(s))

    def handler(request):
        calls["n"] += 1
        if calls["n"] == 1:
            return httpx.Response(429, json={"reason": "Hourly API request limit exceeded"})
        lats = request.url.params["latitude"].split(",")
        hours = [f"2024-01-01T{h:02d}:00" for h in range(24)]
        block = {"hourly": {"time": hours, **{v: [1.0] * 24 for v in config.WEATHER_VARS}}}
        return httpx.Response(200, json=[block] * len(lats) if len(lats) > 1 else block)

    client = httpx.Client(transport=httpx.MockTransport(handler))
    pts = [(52.0, -1.0), (53.0, -2.0), (54.0, -3.0)]
    got = weather.fetch(pts, "2024-01-01", "2024-12-31", client=client, batch=2, log=lambda *a: None)
    assert set(got) == set(pts) and len(got[pts[0]]) == 24
    assert calls["n"] == 3                         # one 429, then two batches
    assert sleeps[0] == 120                        # first back-off
    # pacing: 2 points x 1 year = 52.3 weighted calls at 4,500/h -> about 42 s per full batch
    assert any(35 < s < 45 for s in sleeps[1:])
    assert weather.weighted_calls(1, 366) == pytest.approx(26.14, abs=0.01)


def test_daily_limit_stops_at_once_and_partial_cache_is_used(tmp_path, monkeypatch):
    import httpx
    from arien_snn import weather
    sleeps = []
    monkeypatch.setattr(weather.time, "sleep", lambda s: sleeps.append(s))
    hours = pd.date_range("2024-01-01 01:00", periods=24, freq="h", tz="UTC")
    cached_df = pd.DataFrame({v: 1.0 for v in config.WEATHER_VARS}, index=hours)
    d = tmp_path / "historical-forecast"; d.mkdir()
    cached_df.to_parquet(d / "52.000_-1.000_2024.parquet")
    daily = lambda req: httpx.Response(429, json={"error": True, "reason": "Daily API request limit exceeded. Please try again tomorrow."})
    client = httpx.Client(transport=httpx.MockTransport(daily))
    pts = [(52.0, -1.0), (53.0, -2.0)]
    with pytest.raises(weather.DailyLimit):
        weather.cached(pts, 2024, tmp_path, client=client, log=lambda *a: None)
    got = weather.cached(pts, 2024, tmp_path, client=client, log=lambda *a: None, allow_partial=True)
    assert list(got) == [(52.0, -1.0)] and sleeps == []      # no waiting on a daily refusal
