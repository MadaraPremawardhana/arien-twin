"""Write pvlib's NREL SPA tables as JavaScript for src/snn.js (run once per pvlib version; prints the block)."""
import numpy as np
import pvlib.spa as s

def arr(name, a):
    a = np.asarray(a, dtype=float)
    return f"  const {name} = [" + ",".join("[" + ",".join(repr(float(v)) for v in row) + "]" for row in a) + "];"

names = ['L0', 'L1', 'L2', 'L3', 'L4', 'L5', 'B0', 'B1', 'R0', 'R1', 'R2', 'R3', 'R4']
print(f"  // NREL SPA tables from pvlib {__import__('pvlib').__version__} (tools/snn/spa_tables.py)")
for n in names:
    print(arr('SPA_' + n, getattr(s, n)))
print(arr('SPA_NUT_ABCD', s.NUTATION_ABCD_ARRAY))
print(arr('SPA_NUT_Y', s.NUTATION_YTERM_ARRAY))
