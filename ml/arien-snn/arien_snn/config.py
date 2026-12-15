"""Shared constants. Everything that defines the model's inputs lives here, so training,
export and the service cannot drift apart."""

# Hourly weather variables requested from Open-Meteo (historical-forecast API for training,
# forecast API at inference). Radiation values are means over the preceding hour.
WEATHER_VARS = [
    "temperature_2m",
    "relative_humidity_2m",
    "cloud_cover_low",
    "cloud_cover_mid",
    "cloud_cover_high",
    "shortwave_radiation",
    "direct_normal_irradiance",
    "diffuse_radiation",
    "wind_speed_10m",
    "precipitation",
]

# Feature vector per hour, in order. Built by features.build_features().
FEATURES = [
    # sun geometry at the middle of the hour
    "cos_zenith", "sin_az", "cos_az", "cos_aoi",
    # clear-sky reference (pvlib Ineichen, Linke turbidity climatology), kW/m2
    "cs_ghi", "cs_poa",
    # weather
    "ghi", "dni", "dhi", "poa_wx",          # kW/m2; poa_wx = weather GHI transposed (isotropic)
    "kt",                                   # weather GHI / clear-sky GHI (clipped 0..1.5)
    "cc_low", "cc_mid", "cc_high",          # 0..1
    "temp", "rh", "wind", "precip",         # scaled
    # system and season
    "tilt", "sin_orient", "cos_orient", "lat",
    "sin_doy", "cos_doy",
]
N_FEATURES = len(FEATURES)

SEQ_LEN = 24          # one UTC day per sample; a 7-day forecast is a batch of 7 days
N_SUB = 4             # SNN sub-steps per hour (each hour's input current is held for N_SUB steps)

# Data selection
KWP_RANGE = (0.5, 10.0)
MAX_YIELD = 1.1       # kW per kWp; hourly values above this are treated as bad data
MIN_COVERAGE = 0.8    # fraction of daylight hours with data, per system-day

# Open-Meteo request grid: systems are grouped to 0.1 degree cells to share requests
WX_GRID_DEG = 0.1
