# ARIEN SNN-1: spiking neural network forecaster — spec and status (3 Dec 2026)

## 1. What it is
A learned PV forecaster built from spiking (leaky integrate-and-fire) neurons. For each UTC day it
takes 24 hours of weather forecast plus sun geometry and returns hourly kW per kWp for a rooftop it has
never seen. It is trained on Open Climate Fix's `uk_pv` (about 30,000 GB home systems, 30-minute data,
CC BY 4.0) with Open-Meteo historical weather.

It sits **beside** the five physics pathways and USM-1 as an experimental model. It does not change any
physics assumption. It also does not need the customer's generation history, so "point it at a roof"
still holds. "No model training" no longer holds for this model (see decisions).

## 2. Code (`arien-snn`, delivered as a zip; 8/8 tests pass)
| Part | File | Notes |
|---|---|---|
| Data | `arien_snn/data_ukpv.py` | metadata, bad_data, Hive parquet; half hours → hour-ending kW/kWp; drops negatives, >1.1 kW/kWp, flagged periods; orientation-convention check |
| Weather | `arien_snn/weather.py` | Open-Meteo historical-forecast / archive / forecast, multi-location requests, per-cell (0.1°) parquet cache, commercial-key support |
| Features | `arien_snn/features.py` | 24 per hour: pvlib 0.16 sun position (mid-hour), AOI, Ineichen clear-sky GHI and POA, weather GHI/DNI/DHI and isotropic POA, clearness, cloud layers, temperature, humidity, wind, rain, tilt, orientation, latitude, season |
| Samples | `arien_snn/dataset.py` | (system, UTC day) sequences; days with <80% daylight coverage or "dead" days (output <5% of what the weather implies: outage, snow) dropped |
| Model | `arien_snn/model.py` | SNN-1 + GRU, MLP and physics-proxy baselines; spike/operation counting |
| Train/eval | `arien_snn/train.py`, `scripts/run_pipeline.py` | AdamW, cosine LR, early stopping, sparsity penalty; metrics overall, by season, daily energy |
| Export | `arien_snn/export.py` | ONNX opset 17, dynamic number of days, parity check (5.96e-8 max difference on the fixture model) |
| Plane A | `service/app.py` | FastAPI + ONNX Runtime (no PyTorch in production) |
| Plane B | `unreal/Source/ArienForecast` | UE 5.5–5.7 HTTP client component + optional NNE runner |

## 3. Model design
- **Encoding:** each hour's 24 standardised features are a constant input current for 4 SNN sub-steps
  (direct encoding). Only layer 1 sees real numbers; every later synapse carries binary spikes.
- **Layers:** Linear(24→64) → LIF(64) → Linear(64→64) → recurrent LIF(64, all-to-all) → linear read of
  each hour's layer-2 spike counts → kW/kWp. 10,050 parameters. Output clipped to 0–1.1 and zero when
  the clear sky has no sun.
- **Neuron:** reset by subtraction with one-step delay, learnable per-neuron decay, threshold 1.
  Matches snnTorch 1.0 `Leaky` and `RLeaky` step for step (tested).
- **Training:** surrogate gradient (sigmoid, peak slope 1); recurrent spikes detached in the backward
  pass; gradient clipping at 1. Two fixes were needed:
  - a learnable threshold made training diverge;
  - full BPTT through the recurrent spikes exploded (gradient norm ~1e8 within 40 steps).
- **Split:** systems 70/10/20 by system; test = unseen systems in an unseen year (2024 if trained on
  2023), which is ARIEN's use case.

## 4. Results so far
| Data | SNN-1 | GRU | MLP | Physics proxy |
|---|---|---|---|---|
| Synthetic fixture, test RMSE (kW/kWp) | 0.051 | 0.045 | 0.055 | 0.058 |

**The fixture only proves the code runs.** Its PV is generated from a formula, so these numbers say
nothing about real accuracy. Real results come from the first `uk_pv` run.

**Speed and energy (fixture model):**
- CPU (2 threads): 12.6 ms per 7-day forecast for SNN-1, against 0.64 ms for the GRU. The SNN is about
  20× slower on ordinary hardware, because it runs 96 sub-steps a day. Either is negligible for Plane A.
- Theoretical energy on neuromorphic hardware: about 0.31 µJ against 1.87 µJ for the GRU per daily
  forecast (≈17%). Firing rates: 15% in layer 1, 6% in layer 2.
  - This uses the usual SNN-literature convention: 0.9 pJ per accumulate and 4.6 pJ per multiply-accumulate (45 nm, Horowitz 2014).
  - It applies only on hardware that skips work when no spike arrives (e.g. Loihi 2, SpiNNaker 2, Akida).
  - **Do not compare it with the thesis's measured joules per forecast.** Those were measured on a laptop GPU; this is an operation count.

## 5. Integration with the digital twin
**Principle:** the twin asks Plane A and never runs its own copy of the forecast, so the dashboard,
the API and the 3D view always agree.

1. **Plane A**
   - `POST /v1/forecast/snn {latitude, longitude, tilt, azimuth (compass), kwp, weather?}` → hourly kW (unshaded), kW/kWp and daily kWh.
   - Production passes Plane A's cached weather. Without it, the service fetches Open-Meteo's 7-day forecast.
   - `POST /v1/features/snn` returns the input tensor, for clients that run the ONNX file themselves.
   - `GET /v1/models/snn` returns the model card.
2. **UE5 twin**
   - `UArienSnnForecastComponent::RequestForecast()` → `OnForecastReady(TArray<FArienHourlyForecast>)`.
   - Multiply by the twin's per-hour unshaded fraction from the cell ray-casts with `ApplyShading()`. This is how the learned model gets ARIEN's site-specific shading.
   - Optional `UArienSnnNNE` runs the ONNX file in-engine (NNE, NNERuntimeORTCpu) from Plane A's feature tensor, for offline demos.
   - Not compiled: needs a build in the ARIEN project.
3. **Browser twin** (`arien-twin`)
   - Add `snn1` to `LIVE_KEYS` / `MODEL_COLORS` / `MODEL_NOTE` beside `usm1`, labelled "SNN-1 (experimental, learned)".
   - It fetches `/v1/forecast/snn` with the series already loaded (same weather), then applies the twin's shading ratio per hour.
   - Not written yet: it needs a deployed Plane A URL first. onnxruntime-web could run the same file in the page later.

**Shading caveat:** `uk_pv` systems carry their own typical shading, soiling and inverter losses, so the
SNN output already includes an average UK amount of shading. Applying the twin's ray-cast shading on top
double-counts part of it. Options for PV Science:
- train only on systems whose output reaches their clear-sky envelope;
- apply only the twin's shading beyond a baseline;
- accept and calibrate the double count.

## 6. To run on real data
1. Accept the conditions on huggingface.co/datasets/openclimatefix/uk_pv, then download:
   - `metadata.csv` and `bad_data.csv`;
   - `30_minutely/year=2023` and `30_minutely/year=2024` (≈0.45 GB a year).
2. Weather access:
   - Open-Meteo historical-forecast, about 300 systems at 0.1° cells, one request per cell-batch-year.
   - Free tier for a non-commercial pilot only (see licences).
   - A commercial key needs the Professional plan or higher, because the Standard plan has no historical APIs.
3. `python scripts/run_pipeline.py --data <uk_pv> --years 2023 2024 --n-systems 300 --out runs/real-v1`
   - Expected time: about 15–40 minutes on a laptop CPU for 300 systems (scaled from the fixture; not measured).

**Checks on the first real run (not yet established):**
- `orientation_check` in `report.json` must show east-facing systems peaking before west-facing ones (compass convention);
- the share of "dead" days dropped;
- SNN-1 against the GRU and the physics proxy by season, especially winter and overcast hours;
- the comparison with ARIEN's own five pathways and USM-1 on the same test days (next step, run from `physics.js`).

## 7. Licences
- **uk_pv:** CC BY 4.0. Commercial use is allowed with attribution.
  - Credit Sheffield Solar and Open Climate Fix, and cite DOI 10.57967/hf/0878.
  - Gated: the downloader shares their HF profile with OCF.
- **Open-Meteo:** the data are CC BY 4.0, but the free API is non-commercial.
  - Its terms list "undisclosed research at commercial entities" as commercial, so training ARIEN's product model on the free API is likely not allowed.
  - Use a Professional subscription, or ERA5 from Copernicus directly.
  - Plan prices are not shown on the pricing page as fetched on 3 Dec 2026; check the customer portal.
- **Software:** PyTorch BSD, snnTorch MIT (tests only), pvlib BSD-3, ONNX Runtime MIT, FastAPI MIT.
- **UE:** NNE and NNERuntimeORT ship with the engine.

## Handoff memo for HQ
**Findings**
- A complete SNN-1 pipeline exists: data → weather → features → spiking model → ONNX → Plane A endpoint → UE5 client.
- It trains stably after two fixes: a fixed threshold, and detaching the recurrent spikes in the backward pass. Its neurons match snnTorch exactly.
- On synthetic data it lands between the physics proxy and a GRU. Real accuracy is unknown until it is trained on `uk_pv`.
- On ordinary CPUs it is about 20× slower than a GRU, though still about 13 ms per 7-day forecast. Its energy advantage (≈17% of a GRU's operations energy) is theoretical and needs neuromorphic hardware.

**Recommendation**
- Run the real training (2023 train, 2024 test, about 300 systems).
- Keep SNN-1 "experimental" next to USM-1 unless it beats ARIEN's own pathways on unseen sites, by season.
- Its strongest product role is as a learned correction on top of the physics, not a replacement.
- Don't market the energy claim until it is measured on neuromorphic hardware.

**Costs**
- Training: about 15–40 minutes on a laptop CPU (estimate); no GPU needed.
- Serving: about 13 ms of CPU per 7-day forecast; the ONNX file is about 0.24 MB.
- Weather for commercial training and serving: Open-Meteo Professional plan or higher (price to confirm in their portal), or ERA5 from Copernicus (free, more data handling).

**Risks**
- The fixture numbers could be mistaken for results.
- Shading is double-counted when the twin's ray-cast shading is applied on top of a model that learned typical UK shading.
- The model is trained on GB data only.
- The `uk_pv` orientation convention is checked only on the first real run.
- The UE5 code is uncompiled.
- The free Open-Meteo API is likely not allowed for commercial training.

**Decisions needed**
1. Is a trained model on-brand next to "no model training", given that it needs no *customer* data?
2. Which weather licence: an Open-Meteo plan, or ERA5?
3. PV Science: how to handle the shading double count (§5); the "dead day" filter; and which physics pathways SNN-1 must beat before it is offered to users.
4. Whether to fund a neuromorphic test (for example Intel's Loihi 2 research community, or BrainChip Akida dev kits) for the energy story.
