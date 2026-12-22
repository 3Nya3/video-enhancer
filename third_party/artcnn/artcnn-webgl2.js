"use strict";
/*
 * ArtCNN C4F16 WebGL2 port (luma 2x).
 * Network and weights: Artoriuz/ArtCNN, MIT; see third_party/artcnn/LICENSE.
 * Generated per layer from artcnn-c4f16.bin (tools/generate-artcnn-weights.py)
 * with the weights unrolled as literals, like the upstream mpv hook. Each pass
 * renders one source-sized fragment per pixel; the 16 feature channels go to
 * four RGBA16F colour attachments. The last pass writes RAVU's flipped packed
 * layout so the existing RAVU compose shader (and RCAS) can be reused.
 */
globalThis.__fvArtcnn = Object.freeze({
  commit: "0837e5326e710f49e2ab0a8d995da0708047442e",
  layers: Object.freeze([[1, 4], [4, 4], [4, 4], [4, 4], [4, 4], [4, 4], [4, 1]]),
  vec4Count: 3193,
  fragment(layer, weights) {
    const layers = this.layers;
    if (!(weights instanceof Float32Array) && Object.prototype.toString.call(weights) !== "[object Float32Array]") throw new Error("ArtCNN weights must be a Float32Array");
    if (weights.length !== this.vec4Count * 4) throw new Error("ArtCNN weights have an unexpected length");
    const [ig, og] = layers[layer], first = layer === 0, skip = layer === 5, last = layer === 6, stride = 1 + ig * 36;
    let offset = 0;
    for (let i = 0; i < layer; i++) offset += layers[i][1] * (1 + layers[i][0] * 36);
    const n = v => { const s = String(Math.fround(v)); return /[.e]/.test(s) ? s : s + ".0"; };
    const vec = i => `vec4(${n(weights[i * 4])}, ${n(weights[i * 4 + 1])}, ${n(weights[i * 4 + 2])}, ${n(weights[i * 4 + 3])})`;
    const tap = t => `ivec2(${t % 3 - 1}, ${Math.floor(t / 3) - 1})`;
    let body = "";
    for (let o = 0; o < og; o++) body += `vec4 r${o} = ${vec(offset + o * stride)};\n`;
    for (let t = 0; t < 9; t++) {
      for (let g = 0; g < ig; g++) {
        body += first ? `{ float v = loadLuma(p + ${tap(t)});` : `{ vec4 v = loadFeature(u_feature${g}, p + ${tap(t)});`;
        for (let o = 0; o < og; o++) {
          const i = offset + o * stride + 1 + (g * 9 + t) * 4;
          body += first ? ` r${o} += ${vec(i)} * v;` : ` r${o} += mat4(${vec(i)}, ${vec(i + 1)}, ${vec(i + 2)}, ${vec(i + 3)}) * v;`;
        }
        body += " }\n";
      }
    }
    if (skip) {
      // Long skip: recompute the first convolution instead of keeping a third feature set.
      for (let t = 0; t < 9; t++) {
        body += `{ float l = loadLuma(p + ${tap(t)});`;
        for (let o = 0; o < 4; o++) body += ` r${o} += ${vec(o * 37 + 1 + t * 4)} * l;`;
        body += " }\n";
      }
      for (let o = 0; o < 4; o++) body += `r${o} += ${vec(o * 37)};\n`;
    }
    const relu = layer >= 1 && layer <= 4;
    const outputs = last ? "out vec4 outColor;\n"
      : Array.from({ length: og }, (_, o) => `layout(location = ${o}) out vec4 outFeature${o};\n`).join("");
    const store = last
      // Upstream RAVU res[px*2+py] of row h-1-y (compose reads
      // parity.x*2+1-parity.y); ArtCNN channels are py*2+px.
      ? "vec4 c = clamp(r0, 0.0, 1.0);\noutColor = vec4(c.x, c.z, c.y, c.w);\n"
      : Array.from({ length: og }, (_, o) => `outFeature${o} = ${relu ? `max(r${o}, vec4(0.0))` : `r${o}`};\n`).join("");
    return `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D u_source;
uniform sampler2D u_feature0;
uniform sampler2D u_feature1;
uniform sampler2D u_feature2;
uniform sampler2D u_feature3;
${outputs}
float loadLuma(ivec2 p) {
  ivec2 size = textureSize(u_source, 0);
  vec3 rgb = texelFetch(u_source, clamp(p, ivec2(0), size - 1), 0).rgb;
  return dot(rgb, vec3(0.2126, 0.7152, 0.0722));
}

vec4 loadFeature(sampler2D features, ivec2 p) {
  return texelFetch(features, clamp(p, ivec2(0), textureSize(features, 0) - 1), 0);
}

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  ${last ? "p.y = textureSize(u_feature0, 0).y - 1 - p.y;" : ""}
${body}${store}}`;
  },
});
