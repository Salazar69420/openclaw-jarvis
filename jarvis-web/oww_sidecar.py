# "Hey Jarvis" detector for Jarvis's laptop: openWakeWord's pretrained hey_jarvis model (github.com/dscripka/openWakeWord).
# Reads 16 kHz 16-bit mono audio on stdin (the same mic stream the wake listener already has) and prints "HIT <score>" lines.
# Nothing is saved; audio only lives in memory.
import os, sys
import numpy as np
import openwakeword
from openwakeword.model import Model

thr = float(sys.argv[1]) if len(sys.argv) > 1 else 0.5
model = Model(wakeword_model_paths=[os.path.join(os.path.dirname(openwakeword.__file__), "resources/models/hey_jarvis_v0.1.onnx")])
print("READY", flush=True)
inp = sys.stdin.buffer
n, last = 0, -99
while True:
    d = inp.read(2560)  # 1280 samples, 80 ms
    if not d or len(d) < 2560:
        break
    s = max(model.predict(np.frombuffer(d, dtype=np.int16)).values())
    n += 1
    if s >= thr and n - last > 15:  # at most one hit every 1.2 s
        last = n
        print(f"HIT {s:.2f}", flush=True)
