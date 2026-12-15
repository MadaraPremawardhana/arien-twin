"""ARIEN SNN-1 and same-size non-spiking baselines.

The spiking layers are written in plain PyTorch with the same update rule as snnTorch's `Leaky`
and `RLeaky` (reset by subtraction, one-step reset delay; checked in tests/test_model.py). Writing
them out keeps the trained network exportable to ONNX for the forecast service, Unreal's NNE
(ONNX Runtime CPU) and onnxruntime-web, with no snnTorch dependency at inference.

Architecture (per UTC day, 24 hourly steps, each held for N_SUB SNN sub-steps):
    weather + geometry features --Linear--> LIF layer (spikes)
        --Linear--> recurrent LIF layer (spikes, all-to-all recurrent weights)
        --Linear--> leaky-integrator readout (no spikes); its membrane at the end of each hour is
                    that hour's output in kW per kWp.
Only the first layer receives real-valued input ("direct encoding"); every later synapse carries
binary spikes, which is what gives SNNs their energy advantage on neuromorphic hardware.
"""
from __future__ import annotations

import torch
import torch.nn as nn

from . import config


class Standardize(nn.Module):
    """Fixed per-feature scaling from the training set (stored with the weights, exported to ONNX)."""

    def __init__(self, n: int):
        super().__init__()
        self.register_buffer("mean", torch.zeros(n))
        self.register_buffer("std", torch.ones(n))

    def fit(self, X: torch.Tensor):
        flat = X.reshape(-1, X.shape[-1])
        self.mean.copy_(flat.mean(0))
        self.std.copy_(flat.std(0).clamp_min(1e-3))

    def forward(self, x):
        return (x - self.mean) / self.std


def spike(x: torch.Tensor, slope: float, surrogate: bool) -> torch.Tensor:
    """Heaviside step forward. In training, the gradient is that of sigmoid(slope * x) (peak slope/4)."""
    hard = (x > 0).to(x.dtype)
    if not surrogate:
        return hard
    sg = torch.sigmoid(slope * x)
    return hard.detach() + sg - sg.detach()


class LIF(nn.Module):
    """Leaky integrate-and-fire with a per-neuron learnable decay (beta) and a fixed threshold."""

    def __init__(self, n: int, beta: float = 0.9, threshold: float = 1.0, slope: float = 4.0, recurrent: bool = False,
                 detach_rec: bool = True):
        super().__init__()
        self.beta = nn.Parameter(torch.full((n,), beta))
        # Fixed threshold: a learnable one gets gradient summed over every neuron and step and made
        # training diverge in tests. Scale is learned by the weights instead.
        self.register_buffer("threshold", torch.tensor(threshold))
        self.slope = slope
        self.rec = nn.Linear(n, n, bias=False) if recurrent else None
        # Gradients are not passed back through the recurrent spikes (they still flow through the
        # membrane leak). Without this, BPTT over 96 sub-steps exploded (grad norm ~1e8) in tests.
        self.detach_rec = detach_rec
        if self.rec is not None:
            nn.init.orthogonal_(self.rec.weight, gain=0.5)

    def forward(self, cur, mem, spk_prev):
        thr = self.threshold
        reset = (mem - thr > 0).to(mem.dtype).detach()            # snnTorch reset_delay=True
        if self.rec is not None:
            inp = cur + self.rec(spk_prev.detach() if self.detach_rec else spk_prev)
        else:
            inp = cur
        mem = self.beta.clamp(0, 1) * mem + inp - reset * thr      # reset by subtraction
        spk = spike(mem - thr, self.slope, self.training)
        return spk, mem


class SNN1(nn.Module):
    def __init__(self, n_in: int = config.N_FEATURES, hidden: int = 64, n_sub: int = config.N_SUB,
                 readout: str = "rate"):
        super().__init__()
        self.hidden, self.n_sub, self.readout = hidden, n_sub, readout
        self.norm = Standardize(n_in)
        self.fc1 = nn.Linear(n_in, hidden)
        self.lif1 = LIF(hidden)
        self.fc2 = nn.Linear(hidden, hidden)
        self.lif2 = LIF(hidden, recurrent=True)
        self.fc3 = nn.Linear(hidden, 1)
        self.beta_out = nn.Parameter(torch.tensor(0.8))
        self.last_spikes: dict | None = None

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        """x: [B, T, F] -> kW per kWp [B, T]."""
        B, T, _ = x.shape
        cur1_all = self.fc1(self.norm(x))                          # input current, held over sub-steps
        z = x.new_zeros(B, self.hidden)
        m1, s1, m2, s2 = z, z, z, z
        mo = x.new_zeros(B)
        outs, n1, n2 = [], x.new_zeros(()), x.new_zeros(())
        for t in range(T):
            cur1 = cur1_all[:, t]
            cnt = x.new_zeros(B, self.hidden)
            for _ in range(self.n_sub):
                s1, m1 = self.lif1(cur1, m1, s1)
                s2, m2 = self.lif2(self.fc2(s1), m2, s2)
                if self.readout == "membrane":
                    mo = self.beta_out.clamp(0, 1) * mo + self.fc3(s2).squeeze(-1)
                cnt = cnt + s2
                n1 = n1 + s1.sum()
                n2 = n2 + s2.sum()
            # "rate": the hour's output is a linear read of layer-2 spike counts in that hour
            outs.append(self.fc3(cnt / self.n_sub).squeeze(-1) if self.readout == "rate" else mo)
        self.last_spikes = {"l1": n1, "l2": n2, "B": B, "T": T}
        return torch.stack(outs, 1)

    def synops_per_day(self) -> dict:
        """Operation counts for one 24-hour forecast, from the spikes of the last forward pass.

        Spiking synapses cost accumulates (AC) only when a spike arrives; the input layer and the
        readout's leak are multiply-accumulates (MAC). Divide by batch to get per-sample counts.
        """
        s = self.last_spikes
        B, T, H, F = s["B"], s["T"], self.hidden, self.fc1.in_features
        ac = (s["l1"] * H + s["l2"] * H + s["l2"] * 1) / B           # fc2, recurrent, readout accumulate
        mac = T * (F * H + 2 * F) + T * self.n_sub * 2 * H + T * H   # fc1 + scaling per hour; leaks; readout
        rate1 = s["l1"] / (B * T * self.n_sub * H)
        rate2 = s["l2"] / (B * T * self.n_sub * H)
        return {"AC": float(ac), "MAC": float(mac), "rate_l1": float(rate1), "rate_l2": float(rate2)}


class GRUBaseline(nn.Module):
    """Non-spiking recurrent network of the same width, for an accuracy and energy comparison."""

    def __init__(self, n_in: int = config.N_FEATURES, hidden: int = 64):
        super().__init__()
        self.norm = Standardize(n_in)
        self.gru = nn.GRU(n_in, hidden, batch_first=True)
        self.out = nn.Linear(hidden, 1)
        self.hidden = hidden

    def forward(self, x):
        h, _ = self.gru(self.norm(x))
        return self.out(h).squeeze(-1)

    def macs_per_day(self) -> float:
        F, H = self.gru.input_size, self.hidden
        return float(config.SEQ_LEN * (3 * (F * H + H * H) + H))


class MLPBaseline(nn.Module):
    """Hour-by-hour feed-forward network (no memory across hours)."""

    def __init__(self, n_in: int = config.N_FEATURES, hidden: int = 64):
        super().__init__()
        self.net = nn.Sequential(Standardize(n_in), nn.Linear(n_in, hidden), nn.GELU(),
                                 nn.Linear(hidden, hidden), nn.GELU(), nn.Linear(hidden, 1))
        self.hidden = hidden

    def forward(self, x):
        return self.net(x).squeeze(-1)

    def macs_per_day(self) -> float:
        F, H = self.net[1].in_features, self.hidden
        return float(config.SEQ_LEN * (F * H + H * H + H))


def physics_proxy(X: torch.Tensor, pr: float) -> torch.Tensor:
    """PVWatts-style reference: performance ratio x weather POA x temperature derate.

    Uses API GHI/DNI/DHI transposed isotropically, close in spirit to ARIEN's Real-World-GHI pathway
    but NOT ARIEN's own implementation (that comparison is a follow-up, see the spec).
    """
    f = config.FEATURES
    poa = X[..., f.index("poa_wx")]                       # kW/m2
    t_air = X[..., f.index("temp")] * 40.0
    t_cell = t_air + poa * 1000.0 / 800.0 * 20.0          # NOCT 45 C
    return pr * poa * (1.0 - 0.004 * (t_cell - 25.0))


def build(name: str, hidden: int = 64, **kw) -> nn.Module:
    return {"snn": SNN1, "gru": GRUBaseline, "mlp": MLPBaseline}[name](hidden=hidden, **kw)
