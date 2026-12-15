"""Turn a trained ARIEN SNN-1 run (from the ARIEN Machine Learning project, `arien-snn`) into the twin's model file.

    python tools/snn/build_snn_asset.py --run <run folder with arien_snn1.onnx, arien_snn1.json, report.json> \
        [--synthetic] --out src/snn-model.json

The file holds the network's weights (read from the ONNX file itself, base64 float32), the model card and test
metrics, and the parts of pvlib's two lookup grids that the inputs need, cut to Great Britain and Northern Ireland:
Linke turbidity by month (LinkeTurbidities.h5) and the coarse ground height (Altitude.h5), both 1/12 degree.
The twin builds the 24 inputs itself (src/snn.js) exactly as arien_snn/features.py does with pvlib.
Needs: numpy, onnx, h5py, pvlib (for the grid files). Run with the same pvlib major version used in training.
"""
from __future__ import annotations

import argparse, base64, gzip, json, os
from pathlib import Path

import h5py
import numpy as np
import onnx
import pvlib
from onnx import numpy_helper

# Great Britain and Northern Ireland (the model is trained on GB systems only)
BOX = {"lat_min": 49.5, "lat_max": 61.0, "lon_min": -8.75, "lon_max": 2.0}


def deg_index(deg: float, lat: bool) -> int:
    """pvlib.clearsky._degrees_to_index for the 2160 x 4320 grids"""
    lo, hi, n = (90.0, -90.0, 2160) if lat else (-180.0, 180.0, 4320)
    scale = n / (hi - lo)
    center = lo + 1 / scale / 2
    return int(np.around((deg - center) * scale))


def b64(a: np.ndarray, dtype) -> str:
    return base64.b64encode(np.ascontiguousarray(a, dtype=dtype).tobytes()).decode()


def weights(path: Path) -> dict:
    m = onnx.load(str(path))
    init = {t.name: numpy_helper.to_array(t) for t in m.graph.initializer}
    W = {}
    for k in ("norm.mean", "norm.std", "fc1.bias", "lif1.beta", "fc2.weight", "fc2.bias", "lif2.beta", "fc3.weight", "fc3.bias"):
        if k not in init:
            raise SystemExit(f"{path.name}: weight {k} not found; is this an SNN-1 export?")
        W[k] = init[k]
    # fc1 and the recurrent weights are exported as MatMul constants (transposed); find them by the node that uses them
    unnamed = {}
    for n in m.graph.node:
        if n.op_type == "MatMul":
            for i in n.input:
                if i in init and i not in W:
                    unnamed.setdefault(init[i].shape, []).append(i)
    f = init["norm.mean"].shape[0]
    h = init["fc1.bias"].shape[0]
    a1, ar = unnamed.get((f, h), []), unnamed.get((h, h), [])
    if len(a1) != 1 or len(ar) != 1:
        raise SystemExit(f"could not identify fc1 / recurrent weights: {unnamed.keys()}")
    W["fc1.weight"] = init[a1[0]].T            # [h, f]
    W["lif2.rec"] = init[ar[0]].T              # [h, h], applied as rec @ spikes
    thr = init.get("lif1.threshold", np.array(1.0))
    readout = "membrane" if "beta_out" in init else "rate"
    out = {"hidden": int(h), "n_in": int(f), "threshold": float(thr), "readout": readout,
           "beta_out": float(init["beta_out"]) if readout == "membrane" else None}
    out["w"] = {k: {"shape": list(v.shape), "b64": b64(v, "<f4")} for k, v in W.items()}
    return out


def grids() -> dict:
    d = Path(pvlib.__file__).parent / "data"
    i0, i1 = deg_index(BOX["lat_max"], True), deg_index(BOX["lat_min"], True)
    j0, j1 = deg_index(BOX["lon_min"], False), deg_index(BOX["lon_max"], False)
    with h5py.File(d / "LinkeTurbidities.h5", "r") as f:
        lt = f["LinkeTurbidity"][i0:i1 + 1, j0:j1 + 1, :]          # uint8, value / 20, [lat, lon, month]
    with h5py.File(d / "Altitude.h5", "r") as f:
        alt = f["Altitude"][i0:i1 + 1, j0:j1 + 1]                   # uint8: 255 = sea (0 m), else v * 28 - 450
    gz = lambda a: base64.b64encode(gzip.compress(np.ascontiguousarray(a, np.uint8).tobytes(), 9, mtime=0)).decode()
    return {"box": BOX, "i0": i0, "i1": i1, "j0": j0, "j1": j1, "rows": i1 - i0 + 1, "cols": j1 - j0 + 1,
            "lt_gz": gz(lt), "alt_gz": gz(alt), "pvlib": pvlib.__version__,
            "note": "pvlib LinkeTurbidities.h5 (uint8 / 20, monthly) and Altitude.h5 (255 = 0 m, else v*28-450), 1/12 degree"}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--run", required=True)
    ap.add_argument("--synthetic", action="store_true", help="weights trained on the synthetic fixture: label them so")
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    run = Path(a.run)
    onnx_path = run / "arien_snn1.onnx"
    card = json.loads((run / "arien_snn1.json").read_text()) if (run / "arien_snn1.json").exists() else {}
    report = json.loads((run / "report.json").read_text()) if (run / "report.json").exists() else {}
    models = report.get("models", {})
    test = {k: {m: v.get("test", {}).get(m) for m in ("RMSE", "MAE", "MBE", "daily_energy_MAPE")} for k, v in models.items() if isinstance(v, dict) and "test" in v}
    seasons = {k: {s: v["test"].get("RMSE_" + s) for s in ("DJF", "MAM", "JJA", "SON")} for k, v in models.items() if isinstance(v, dict) and "test" in v}
    out = {
        "format": "arien-snn1-twin-v1",
        "model": card.get("model", "ARIEN SNN-1"),
        "synthetic": bool(a.synthetic),
        "features": card.get("features"), "seq_len": card.get("seq_len", 24), "n_sub": card.get("n_sub", 4),
        "onnx": {"file": onnx_path.name, "size_kB": round(onnx_path.stat().st_size / 1024, 1),
                 "parity_vs_torch": card.get("max_abs_diff_vs_torch")},
        "trained": {"years": report.get("years", card.get("trained_years")), "n_systems": report.get("n_systems"),
                    "weather": report.get("wx_source"), "samples": report.get("samples"),
                    "orientation_check": report.get("orientation_check")},
        "test": test, "test_by_season": seasons, "energy": report.get("energy"),
        "net": weights(onnx_path), "grid": grids(),
    }
    Path(a.out).write_text(json.dumps(out, separators=(",", ":")))
    print(f"wrote {a.out}: {os.path.getsize(a.out) / 1024:.0f} kB, synthetic={a.synthetic}, test={test.get('snn')}")


if __name__ == "__main__":
    main()
