#!/usr/bin/env python3
"""Fit the low-rank screen of the MTP draft head (LLAMA_MTP_SCREEN).

make_mtp_screen.py H.f32 MODEL.gguf VOCAB.bin OUT.bin [RANK]

H.f32 holds the inputs of the draft head (float32, n_embd per draft step). With C the second moment of those inputs and W the
output rows of the vocabulary, the rank-r map that minimises the expected squared error of the centred logits is
W0 L V (V^T L^-1 h), with C = L L^T and V the top eigenvectors of L^T W0^T W0 L.
"""
import os
import sys

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "../src/gguf-py"))
import gguf  # noqa: E402

path_h, path_model, path_vocab, path_out = sys.argv[1:5]
rank = int(sys.argv[5]) if len(sys.argv) > 5 else 512
t = next(t for t in gguf.GGUFReader(path_model).tensors if t.name == "output.weight")
W = gguf.quants.dequantize(t.data[np.unique(np.fromfile(path_vocab, np.int32))], t.tensor_type).astype(np.float32)
W -= W.mean(0)
n = W.shape[1]
H = np.fromfile(path_h, np.float32).reshape(-1, n)
C = (H.T @ H).astype(np.float64)/len(H)
C += np.eye(n)*np.trace(C)/n*1e-3
L = np.linalg.cholesky(C)
_, V = np.linalg.eigh(L.T @ (W.T @ W).astype(np.float64) @ L)
V = V[:, ::-1][:, :rank]
E = V.T @ np.linalg.inv(L)
F = (L @ V).T
# balance the magnitudes so that both fit F16
s = np.sqrt(np.abs(F).max()/np.abs(E).max())
with open(path_out, "wb") as f:
    f.write(b"MTPS")
    np.array([n, rank], np.int32).tofile(f)
    (E*s).astype(np.float16).tofile(f)
    (F/s).astype(np.float16).tofile(f)
print(f"{path_out}: rank {rank}, {len(H)} samples, max |E| {np.abs(E*s).max():.3g}, median |E| {np.median(np.abs(E*s)):.3g}, median |F| {np.median(np.abs(F/s)):.3g}")
