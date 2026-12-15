# ARIEN SNN-1: spiking neural network PV forecaster

A spiking neural network (leaky integrate-and-fire neurons, surrogate-gradient training) that turns an
hourly weather forecast plus the sun's position into PV output for any UK rooftop. It is trained on
Open Climate Fix's `uk_pv` dataset (about 30,000 GB home systems, CC BY 4.0) with Open-Meteo
historical weather. **It needs no generation history at inference.** The inputs are the same as for
ARIEN's physics pathways: location, tilt, azimuth, kWp and the weather forecast.

Status (15 Dec 2026): trained by the GitHub Actions workflow `.github/workflows/snn-train.yml` on the
`snn-train` branch of arien-twin. Each run commits its model, report and log to `ml/runs/<date>-run<id>/`
and rebuilds the twin's `src/snn-model.json` and `test/fixtures/snn_reference.json`.

## Training on GitHub Actions
1. Accept the conditions on huggingface.co/datasets/openclimatefix/uk_pv, create a **read-only** token
   (huggingface.co/settings/tokens) and add it as the repository secret `HF_TOKEN`.
2. Push to `snn-train` (or re-run the workflow). The runner downloads about 0.9 GB, fetches Open-Meteo
   historical forecasts for about 170 cells of 0.25° (about 2 hours, paced under the free API's 10,000
   weighted calls a day; resumable through the Actions cache), trains SNN-1, GRU and MLP, and commits.
3. Optional secret `OPEN_METEO_KEY` (a Professional plan; the Standard plan has no historical APIs)
   removes the pacing and the free API's non-commercial restriction.

## Layout
```
arien_snn/      config (feature list), data_ukpv (load/clean), weather (Open-Meteo + cache),
                features (pvlib geometry + clear sky), dataset, model (SNN-1 + baselines),
                train (training, metrics, energy), export (ONNX + parity check)
scripts/        run_pipeline.py (end to end), make_fixture.py (SYNTHETIC test data only)
service/        app.py: Plane A FastAPI endpoints (ONNX Runtime, no PyTorch needed)
unreal/         UE5 module ArienForecast: HTTP client component (primary) + optional NNE runner
tests/          pytest suite (neurons match snnTorch exactly, ONNX parity, data handling, service)
```

## Model
- Per UTC day: 24 hourly steps x 4 SNN sub-steps. Input features (24 per hour) feed one LIF layer
  (64 neurons), then a recurrent LIF layer (64), then a linear readout of each hour's layer-2 spike
  counts → kW per kWp. Only the first layer sees real numbers; every later synapse carries spikes.
- Neuron update identical to snnTorch `Leaky` / `RLeaky` (reset by subtraction), written in plain
  PyTorch so it exports to ONNX. Fixed threshold; recurrent spikes detached in the backward pass
  (without this, gradients exploded to ~1e8 in testing).
- Baselines trained the same way: GRU (64), MLP (64), and a PVWatts-style physics proxy
  (fitted performance ratio x weather POA x temperature derate).
- Split: systems 70/10/20 (train/val/test); test = **unseen systems in an unseen year**.

## Run
```bash
pip install -r requirements.txt
python -m pytest -q tests                                     # 8 tests

# synthetic smoke test (numbers mean nothing)
python scripts/make_fixture.py --out fixture
python scripts/run_pipeline.py --data fixture/uk_pv --wx-cache fixture/wx --n-systems 24 --out runs/fixture

# real data: uk_pv folder with metadata.csv, bad_data.csv, 30_minutely/year=2023, year=2024
python scripts/run_pipeline.py --data /data/uk_pv --years 2023 2024 --n-systems 300 \
    --wx-cache cache/wx --wx-source historical-forecast --out runs/real-v1
# commercial Open-Meteo key (Professional plan has the historical APIs): --wx-api-key KEY
```
Outputs: `report.json` (metrics for every model, energy estimate, export check), `arien_snn1.onnx`
(+ `.json` model card), `systems.csv`, `log.txt`.

## Serve (Plane A)
```bash
ARIEN_SNN_MODEL=runs/real-v1/arien_snn1.onnx uvicorn service.app:app --port 8080
curl -X POST localhost:8080/v1/forecast/snn -H 'content-type: application/json' \
  -d '{"latitude":52.0,"longitude":-0.98,"tilt":35,"azimuth":180,"kwp":5.16}'
```
`POST /v1/forecast/snn` → hourly kW (unshaded) + daily kWh. Pass `weather` (Open-Meteo hourly shape,
UTC hour-end times) from Plane A's cache in production. `POST /v1/features/snn` → the input tensor for
clients running the ONNX file themselves. `GET /v1/models/snn` → model card.

## Unreal (Plane B)
Copy `unreal/Source/ArienForecast` into the project's `Source/`, add the module to the `.uproject`.
`UArienSnnForecastComponent::RequestForecast()` calls Plane A; bind `OnForecastReady`, then
`ApplyShading()` with the twin's per-hour unshaded fraction from the cell ray-casts. `UArienSnnNNE`
(optional) runs the ONNX file in-engine via NNE / NNERuntimeORTCpu. Targets UE 5.5–5.7; **not compiled yet**.

## Licences
- `uk_pv`: CC BY 4.0, gated (accept conditions on Hugging Face). Cite DOI 10.57967/hf/0878 and credit
  Sheffield Solar.
- Open-Meteo: data CC BY 4.0; the free API is non-commercial, and its terms count undisclosed research
  at a commercial company as commercial. Historical APIs need the Professional plan or higher.
- PyTorch (BSD), snnTorch (MIT, tests only), pvlib (BSD-3), ONNX Runtime (MIT), FastAPI (MIT).
