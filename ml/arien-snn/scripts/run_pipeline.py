"""End-to-end: select systems -> clean PV -> weather -> features -> train SNN + baselines -> evaluate -> export.

    python scripts/run_pipeline.py --data /path/to/uk_pv --years 2023 2024 --n-systems 300 \
        --wx-cache cache/wx --out runs/2026-12

Split (tests what ARIEN needs: a new site, with no generation history, in a future period):
    systems 70% train / 10% validation / 20% test (by system, seeded)
    train = train systems x first year; validation = validation systems x first year
    test  = test systems x last year  (unseen sites AND unseen year)
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from arien_snn import config, data_ukpv, dataset, export, train, weather  # noqa: E402
from arien_snn.model import physics_proxy  # noqa: E402


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", required=True)
    ap.add_argument("--years", type=int, nargs="+", default=[2023, 2024])
    ap.add_argument("--n-systems", type=int, default=300)
    ap.add_argument("--wx-cache", default="cache/wx")
    ap.add_argument("--wx-source", default="historical-forecast", choices=["historical-forecast", "archive"])
    ap.add_argument("--wx-api-key", default=None)
    ap.add_argument("--out", default="runs/latest")
    ap.add_argument("--models", nargs="+", default=["snn", "gru", "mlp"])
    ap.add_argument("--epochs", type=int, default=25)
    ap.add_argument("--hidden", type=int, default=64)
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--grid-deg", type=float, default=0.25, help="weather grid; systems in one cell share a request")
    ap.add_argument("--candidates", type=float, default=2.5, help="systems drawn per system kept, before the coverage check")
    ap.add_argument("--min-coverage", type=float, default=0.6, help="share of each year's hours with data")
    ap.add_argument("--max-wx-calls", type=float, default=9000, help="Open-Meteo weighted calls for the whole run (free API: 10,000 a day)")
    ap.add_argument("--threads", type=int, default=2)
    ap.add_argument("--allow-partial-weather", action="store_true",
                    help="if Open-Meteo refuses (e.g. daily limit), train with the cells already cached")
    ap.add_argument("--calls-per-hour", type=float, default=None, help="weather pacing; default 4,500 without a key")
    a = ap.parse_args(argv)
    out = Path(a.out); out.mkdir(parents=True, exist_ok=True)
    log_f = open(out / "log.txt", "a")

    def log(*s):
        msg = " ".join(str(x) for x in s)
        print(msg, flush=True); log_f.write(msg + "\n"); log_f.flush()

    t0 = time.time()
    config.WX_GRID_DEG = a.grid_deg
    meta = data_ukpv.load_metadata(a.data)
    bad = data_ukpv.load_bad_data(a.data)
    cand = data_ukpv.select_systems(meta, int(a.n_systems * a.candidates), a.seed, bad, years=a.years)
    log(f"metadata: {len(meta)} systems; {len(cand)} candidates spanning {a.years}")
    gen = data_ukpv.load_generation(a.data, a.years, cand.ss_id.tolist())
    log(f"generation rows: {len(gen):,}")
    gen = data_ukpv.drop_bad_periods(gen, bad)
    hourly = data_ukpv.to_hourly_yield(gen, meta)
    del gen
    cov = data_ukpv.coverage(hourly, a.years)
    ok = cov[(cov >= a.min_coverage).all(axis=1)].index
    sel = cand[cand.ss_id.isin(ok)]
    sel = sel.sample(n=min(a.n_systems, len(sel)), random_state=a.seed).reset_index(drop=True)
    log(f"coverage >= {a.min_coverage:.0%} in every year: {len(ok)} of {len(cand)}; keeping {len(sel)}")
    # keep the weather requests within budget: drop systems alone in their cell until it fits
    rng = np.random.default_rng(a.seed)
    sel["cell"] = [weather.grid_key(r.lat, r.lon) for r in sel.itertuples()]
    days = sum(366 if y % 4 == 0 else 365 for y in a.years)
    def calls(df):
        return weather.weighted_calls(df.cell.nunique(), days // len(a.years)) * len(a.years)
    while calls(sel) > a.max_wx_calls:
        counts = sel.cell.map(sel.cell.value_counts())
        lone = sel.index[counts == counts.min()]
        sel = sel.drop(index=rng.choice(lone))
    sel = sel.reset_index(drop=True)
    log(f"weather: {sel.cell.nunique()} cells of {a.grid_deg} deg, about {calls(sel):,.0f} weighted calls; systems {len(sel)}")
    hourly = hourly[hourly.ss_id.isin(sel.ss_id)]
    order = rng.permutation(len(sel))
    n_tr, n_va = int(0.7 * len(sel)), int(0.1 * len(sel))
    role = np.empty(len(sel), dtype=object)
    role[order[:n_tr]], role[order[n_tr:n_tr + n_va]], role[order[n_tr + n_va:]] = "train", "val", "test"
    sel["role"] = role
    sel.drop(columns="cell").to_csv(out / "systems.csv", index=False)
    log(f"hourly rows: {len(hourly):,}")
    conv = data_ukpv.check_orientation_convention(hourly, meta)
    log("orientation check:", conv)

    cells = sorted({weather.grid_key(r.lat, r.lon) for r in sel.itertuples()})
    log(f"weather cells: {len(cells)} ({a.wx_source})")
    parts, wx_cover = {}, {}
    for y in a.years:
        wx = weather.cached(cells, y, a.wx_cache, source=a.wx_source, api_key=a.wx_api_key,
                            calls_per_hour=a.calls_per_hour, log=log, allow_partial=a.allow_partial_weather)
        wx_cover[y] = len(wx)
        no_wx = sel[~sel.ss_id.isin([r.ss_id for r in sel.itertuples() if weather.grid_key(r.lat, r.lon) in wx])]
        if len(no_wx):
            log(f"{y}: weather for {len(wx)} of {len(cells)} cells; {len(no_wx)} systems without weather "
                f"({ {k: int(v) for k, v in no_wx.role.value_counts().items()} }) are left out of {y}")
        d = dataset.build(sel, hourly[hourly.hour.dt.year.isin([y, y + 1])], wx, y)
        log(f"{y}: {d['stats']}")
        parts[y] = d
    roles = dict(zip(sel.ss_id, sel.role))

    def pick(d, r):
        return dataset.subset(d, np.array([roles[s] == r for s in d["ss_id"]], dtype=bool))

    y0, y1 = a.years[0], a.years[-1]
    tr, va, te = pick(parts[y0], "train"), pick(parts[y0], "val"), pick(parts[y1], "test")
    te_site = pick(parts[y0], "test")             # unseen sites, training year
    log(f"samples (system-days): train {len(tr['X'])}, val {len(va['X'])}, test {len(te['X'])}")
    np.savez_compressed(out / "test_set.npz", **{k: te[k] for k in ("X", "Y", "M", "ss_id", "date")})

    report = {"years": a.years, "n_systems": len(sel), "wx_source": a.wx_source, "grid_deg": a.grid_deg,
              "orientation_check": conv, "weather_cells": {"total": len(cells), "fetched": wx_cover}, "dataset": "openclimatefix/uk_pv (CC BY 4.0, Sheffield Solar)",
              "samples": {"train": len(tr["X"]), "val": len(va["X"]), "test": len(te["X"])}, "models": {}}
    pr = train.fit_pr(tr["X"], tr["Y"], tr["M"])
    import torch
    phys = {k: physics_proxy(torch.as_tensor(d["X"]), pr).numpy() for k, d in (("test", te), ("test_site", te_site))}
    report["models"]["physics_proxy"] = {"PR": pr,
                                         "test": train.metrics(train.postprocess(phys["test"], te["X"]), te["Y"], te["M"], te["X"], te["date"]),
                                         "test_site_same_year": train.metrics(train.postprocess(phys["test_site"], te_site["X"]), te_site["Y"], te_site["M"], te_site["X"])}
    log("physics proxy:", json.dumps(report["models"]["physics_proxy"]["test"]))
    trained = {}
    for name in a.models:
        r = train.train(name, tr, va, out, hidden=a.hidden, epochs=a.epochs, seed=a.seed, log=log, threads=a.threads)
        m = r["model"]; trained[name] = m
        res = {"train_s": r["train_s"], "epochs": len(r["history"]),
               "params": int(sum(p.numel() for p in m.parameters())),
               "test": train.metrics(train.predict(m, te["X"]), te["Y"], te["M"], te["X"], te["date"]),
               "test_site_same_year": train.metrics(train.predict(m, te_site["X"]), te_site["Y"], te_site["M"], te_site["X"]),
               "cpu_ms_7day": round(train.cpu_latency_ms(m), 2)}
        res["skill_vs_physics_RMSE"] = 1 - res["test"]["RMSE"] / report["models"]["physics_proxy"]["test"]["RMSE"]
        report["models"][name] = res
        log(f"{name} test:", json.dumps(res["test"]))
    if "snn" in trained:
        gru_macs = trained["gru"].macs_per_day() if "gru" in trained else None
        report["energy"] = train.energy_report(trained["snn"], te["X"], gru_macs)
        report["export"] = export.export_onnx(trained["snn"], out / "arien_snn1.onnx",
                                              meta={"model": "ARIEN SNN-1", "trained_years": [y0],
                                                    "test_RMSE_kW_per_kWp": report["models"]["snn"]["test"]["RMSE"]})
        log("energy:", json.dumps(report["energy"]))
        log("export:", json.dumps(report["export"]))
    report["elapsed_s"] = round(time.time() - t0, 1)
    (out / "report.json").write_text(json.dumps(report, indent=1, default=float))
    log(f"done in {report['elapsed_s']} s -> {out / 'report.json'}")
    return report


if __name__ == "__main__":
    main()
