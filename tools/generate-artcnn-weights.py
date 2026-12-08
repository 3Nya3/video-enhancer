"""Pack ArtCNN C4F16 weights from the upstream mpv GLSL hook. No network.

Input:  third_party/artcnn/ArtCNN_C4F16.glsl (Artoriuz/ArtCNN, MIT)
Output: third_party/artcnn/artcnn-c4f16.bin, little-endian float32 vec4s.

Layout, shared by the WGSL and WebGL2 ports. For each of the 7 convolutions,
for each output group o (4 channels; 4 groups, 1 for the last layer): one
bias vec4, then for each input group g (1 for the luma layer, 4 otherwise)
and tap t = ty*3+tx: four vec4 columns, column c holding the weights from
input channel 4g+c to the 4 outputs (GLSL mat4 column order). The luma layer
stores its single input channel in column 0 and zeros in columns 1-3.
"""
from pathlib import Path
import argparse, hashlib, re, struct, sys
ROOT = Path(__file__).resolve().parents[1]
LAYERS = [(1, 4), (4, 4), (4, 4), (4, 4), (4, 4), (4, 4), (4, 1)]  # (input groups, output groups)
NUMBER = r'[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?'


def numbers(text):
    return [float(v) for v in re.findall(NUMBER, text)]


def parse(source):
    passes = [p for p in source.split('//!DESC ')[1:] if 'Depth-To-Space' not in p.split('\n', 1)[0]]
    if len(passes) != len(LAYERS): raise ValueError('expected %d convolution passes, found %d' % (len(LAYERS), len(passes)))
    out = []
    for (ig, og), body in zip(LAYERS, passes):
        bias = {int(k): numbers(v) for k, v in re.findall(r'V4 result(\d) = V4\(([^)]*)\);', body)}
        taps = {}
        for k, kind, values, g, x, y in re.findall(r'result(\d) \+= (M4|V4)\(([^)]*)\) \* inp_(\d)_(\d)_(\d);', body):
            v = numbers(values)
            if (kind == 'M4') != (ig == 4) or len(v) != (16 if kind == 'M4' else 4): raise ValueError('unexpected weight shape')
            taps[(int(k), int(g), int(y) * 3 + int(x))] = v if kind == 'M4' else v + [0.0] * 12
        if sorted(bias) != list(range(og)) or len(taps) != og * ig * 9: raise ValueError('incomplete layer')
        for o in range(og):
            out += bias[o]
            for g in range(ig):
                for t in range(9): out += taps[(o, g, t)]
    return out


if __name__ == '__main__':
    ap = argparse.ArgumentParser(description=__doc__); ap.add_argument('--check', action='store_true'); args = ap.parse_args()
    folder = ROOT / 'third_party' / 'artcnn'
    values = parse((folder / 'ArtCNN_C4F16.glsl').read_text(encoding='utf8'))
    data = struct.pack('<%df' % len(values), *values)
    target = folder / 'artcnn-c4f16.bin'
    if args.check:
        if target.read_bytes() != data: sys.exit('artcnn-c4f16.bin is stale')
    else: target.write_bytes(data)
    print('%d vec4, %d bytes, sha256 %s' % (len(values) // 4, len(data), hashlib.sha256(data).hexdigest()))
