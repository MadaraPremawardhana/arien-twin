"""Export a trained model to ONNX and check it against PyTorch.

Input  "features": float32 [days, 24, N_FEATURES] (dynamic number of days)
Output "yield":    float32 [days, 24], kW per kWp before clipping (see train.postprocess)
The same file runs in the Plane A service (onnxruntime), Unreal Engine's NNE (NNERuntimeORT, CPU)
and the browser (onnxruntime-web).
"""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import onnxruntime as ort
import torch

from . import config


def export_onnx(model: torch.nn.Module, path: str | Path, meta: dict | None = None, opset: int = 17) -> dict:
    path = Path(path)
    model.eval()
    x = torch.randn(3, config.SEQ_LEN, config.N_FEATURES)
    torch.onnx.export(model, (x,), str(path), input_names=["features"], output_names=["yield"],
                      dynamic_axes={"features": {0: "days"}, "yield": {0: "days"}},
                      opset_version=opset, dynamo=False)
    sess = ort.InferenceSession(str(path), providers=["CPUExecutionProvider"])
    xt = torch.rand(7, config.SEQ_LEN, config.N_FEATURES)
    with torch.no_grad():
        ref = model(xt).numpy()
    got = sess.run(None, {"features": xt.numpy()})[0]
    info = {"onnx": path.name, "opset": opset, "max_abs_diff_vs_torch": float(np.abs(ref - got).max()),
            "size_kB": round(path.stat().st_size / 1024, 1), "features": config.FEATURES,
            "seq_len": config.SEQ_LEN, "n_sub": getattr(model, "n_sub", None)}
    if meta:
        info.update(meta)
    path.with_suffix(".json").write_text(json.dumps(info, indent=1))
    return info
