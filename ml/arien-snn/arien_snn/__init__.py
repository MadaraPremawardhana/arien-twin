"""ARIEN SNN-1: a spiking neural network that maps hourly weather + sun geometry to PV output.

Trained on Open Climate Fix's `uk_pv` dataset (CC BY 4.0) with Open-Meteo historical weather.
Needs no generation history at inference: inputs are location, panel tilt/orientation, kWp
and the hourly weather forecast, the same inputs the ARIEN physics pathways use.
"""
__version__ = "0.1.0"
