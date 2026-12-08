"""Independent float64 NumPy reference for ArtCNN C4F16 (luma 2x).

Reads third_party/artcnn/artcnn-c4f16.bin in the layout documented by
tools/generate-artcnn-weights.py. Every layer pads by edge replication,
matching the clamped texel fetches of the WGSL/WebGL2 ports.

Usage: python test/artcnn-reference.py in.f32 width height out.f32
in.f32 holds width*height luma values; out.f32 receives (2h, 2w) luma.
"""
from pathlib import Path
import sys
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
LAYERS = [(1, 4), (4, 4), (4, 4), (4, 4), (4, 4), (4, 4), (4, 1)]


def load(path=ROOT / 'third_party' / 'artcnn' / 'artcnn-c4f16.bin'):
    raw = np.fromfile(path, dtype='<f4').astype(np.float64).reshape(-1, 4)
    layers, at = [], 0
    for ig, og in LAYERS:
        weight = np.zeros((og * 4, ig * 4, 9)); bias = np.zeros(og * 4)
        for o in range(og):
            bias[o * 4:o * 4 + 4] = raw[at]; at += 1
            for g in range(ig):
                for t in range(9):
                    # Column c maps input channel 4g+c to outputs 4o..4o+3.
                    weight[o * 4:o * 4 + 4, g * 4:g * 4 + 4, t] = raw[at:at + 4].T; at += 4
        layers.append((weight[:, :1 if ig == 1 else None], bias))
    assert at == len(raw), 'weight file length mismatch'
    return layers


def conv(x, layer, pad='edge'):
    weight, bias = layer
    c, h, w = x.shape
    p = np.pad(x, ((0, 0), (1, 1), (1, 1)), mode=pad)
    out = np.repeat(bias[:, None, None], h, 1).repeat(w, 2)
    for t in range(9):
        ty, tx = divmod(t, 3)
        out += np.tensordot(weight[:, :, t], p[:, ty:ty + h, tx:tx + w], axes=(1, 0))
    return out


def artcnn(luma, layers=None, pad='edge'):
    layers = layers or load()
    x = np.asarray(luma, dtype=np.float64)[None]
    skip = conv(x, layers[0], pad)
    y = skip
    for i in range(1, 5): y = np.maximum(conv(y, layers[i], pad), 0.0)
    y = conv(y, layers[5], pad) + skip
    y = conv(y, layers[6], pad)  # channel py*2+px, as in the upstream depth-to-space
    h, w = luma.shape
    out = y.reshape(2, 2, h, w).transpose(2, 0, 3, 1).reshape(2 * h, 2 * w)
    return np.clip(out, 0.0, 1.0)


if __name__ == '__main__':
    source, width, height, target = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
    luma = np.fromfile(source, dtype='<f4').reshape(height, width)
    artcnn(luma).astype('<f4').tofile(target)
