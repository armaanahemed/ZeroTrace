import type { BlurStyle } from '../types/pipeline';

export interface NormalizedBox { xmin: number; ymin: number; xmax: number; ymax: number; }
interface Prog { p: WebGLProgram; u: Record<string, WebGLUniformLocation | null>; }

const VERT_SRC = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() { vUv = aPos * 0.5 + 0.5; gl_Position = vec4(aPos, 0.0, 1.0); }`;

const ROI_VERT_SRC = `#version 300 es
in vec2 aPos;
uniform vec4 uRectNdc, uRectUv;
out vec2 vSrcUv, vLocalUv;
void main() {
  vec2 t = aPos * 0.5 + 0.5;
  vSrcUv = mix(uRectUv.xy, uRectUv.zw, t);
  vLocalUv = t;
  gl_Position = vec4(mix(uRectNdc.xy, uRectNdc.zw, t), 0.0, 1.0);
}`;

const COPY_FRAG = `#version 300 es
precision mediump float;
in vec2 vUv;
uniform sampler2D uTex;
out vec4 outColor;
void main() { outColor = texture(uTex, vUv); }`;

const PROXY_FRAG = `#version 300 es
precision mediump float;
in vec2 vUv;
uniform sampler2D uTex;
uniform int uRotation, uFlip;
out vec4 outColor;
void main() {
  float ux = uFlip == 1 ? (1.0 - vUv.x) : vUv.x, uy = vUv.y, cx = ux, cy = uy;
  if (uRotation == 90) { cx = uy; cy = 1.0 - ux; }
  else if (uRotation == 180) { cx = 1.0 - ux; cy = 1.0 - uy; }
  else if (uRotation == 270) { cx = 1.0 - uy; cy = ux; }
  outColor = texture(uTex, vec2(cx, 1.0 - cy));
}`;

const ROI_SAMPLE_FRAG = `#version 300 es
precision mediump float;
in vec2 vSrcUv;
uniform sampler2D uTex;
out vec4 outColor;
void main() { outColor = texture(uTex, vSrcUv); }`;

const BLUR_FRAG = `#version 300 es
precision mediump float;
in vec2 vSrcUv;
uniform sampler2D uTex;
uniform vec2 uStep, uUvMax;
out vec4 outColor;
vec4 tex(vec2 uv) { vec2 hp = vec2(0.5 / 96.0); return texture(uTex, clamp(uv, hp, max(hp, uUvMax - hp))); }
void main() {
  vec4 acc = tex(vSrcUv) * 0.2270270270;
  acc += (tex(vSrcUv + uStep * 1.3846153846) + tex(vSrcUv - uStep * 1.3846153846)) * 0.3162162162;
  acc += (tex(vSrcUv + uStep * 3.2307692308) + tex(vSrcUv - uStep * 3.2307692308)) * 0.0702702703;
  outColor = acc;
}`;

const COMPOSITE_FRAG = `#version 300 es
precision mediump float;
in vec2 vLocalUv;
uniform sampler2D uTex;
uniform vec2 uUvMax;
out vec4 outColor;
void main() {
  vec2 p = (vLocalUv - 0.5) * 2.0;
  float inner = 0.862069, radius = 0.16;
  vec2 d = abs(p) - vec2(inner - radius);
  float sd = length(max(d, 0.0)) + min(max(d.x, d.y), 0.0) - radius;
  float mask = 1.0 - smoothstep(0.0, 1.0 - inner, sd);
  if (mask <= 0.001) discard;
  vec4 b = texture(uTex, clamp(vLocalUv * uUvMax, vec2(0.0), uUvMax));
  b.rgb = mix(b.rgb, vec3(dot(b.rgb, vec3(0.299, 0.587, 0.114))), 0.18);
  outColor = vec4(b.rgb, mask);
}`;

const BLACK_FRAG = `#version 300 es
precision mediump float;
out vec4 outColor;
void main() { outColor = vec4(0.0, 0.0, 0.0, 1.0); }`;

const FBO_DIM = 96;

function makeShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const s = gl.createShader(type)!;
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || 'Shader compile error');
  return s;
}

function makeProg(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string, names: string[]): Prog {
  const vs = makeShader(gl, gl.VERTEX_SHADER, vsSrc), fs = makeShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const p = gl.createProgram()!;
  gl.attachShader(p, vs); gl.attachShader(p, fs); gl.linkProgram(p);
  gl.deleteShader(vs); gl.deleteShader(fs);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) || 'Program link error');
  const u: Record<string, WebGLUniformLocation | null> = {};
  for (const n of names) u[n] = gl.getUniformLocation(p, n);
  return { p, u };
}

function makeTex(gl: WebGL2RenderingContext, w: number, h: number): WebGLTexture {
  const t = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  if (w > 0 && h > 0) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  return t;
}

export class WebGLBlurRenderer {
  private canvas: OffscreenCanvas;
  private gl: WebGL2RenderingContext;
  private vao!: WebGLVertexArrayObject;
  private vbo!: WebGLBuffer;
  private copyP!: Prog;
  private proxyP!: Prog;
  private sampleP!: Prog;
  private blurP!: Prog;
  private compP!: Prog;
  private blackP!: Prog;
  private srcTex!: WebGLTexture;
  private pingTex!: WebGLTexture;
  private pongTex!: WebGLTexture;
  private proxyTex!: WebGLTexture;
  private pingFbo!: WebGLFramebuffer;
  private pongFbo!: WebGLFramebuffer;
  private proxyFbo!: WebGLFramebuffer;
  private proxyPixels: Uint8ClampedArray<ArrayBuffer>;
  private lost = false;

  constructor(private codedW: number, private codedH: number, private proxyW: number, private proxyH: number) {
    this.canvas = new OffscreenCanvas(codedW, codedH);
    this.proxyPixels = new Uint8ClampedArray(new ArrayBuffer(proxyW * proxyH * 4));
    this.canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); this.lost = true; });
    this.canvas.addEventListener('webglcontextrestored', () => { this.lost = false; this.initGl(); });
    const gl = this.canvas.getContext('webgl2', {
      alpha: false, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false, powerPreference: 'high-performance',
    });
    if (!gl) throw new Error('WebGL2 unavailable on OffscreenCanvas.');
    this.gl = gl;
    this.initGl();
  }

  private initGl(): void {
    const gl = this.gl;
    this.copyP = makeProg(gl, VERT_SRC, COPY_FRAG, ['uTex']);
    this.proxyP = makeProg(gl, VERT_SRC, PROXY_FRAG, ['uTex', 'uRotation', 'uFlip']);
    this.sampleP = makeProg(gl, ROI_VERT_SRC, ROI_SAMPLE_FRAG, ['uTex', 'uRectNdc', 'uRectUv']);
    this.blurP = makeProg(gl, ROI_VERT_SRC, BLUR_FRAG, ['uTex', 'uStep', 'uUvMax', 'uRectNdc', 'uRectUv']);
    this.compP = makeProg(gl, ROI_VERT_SRC, COMPOSITE_FRAG, ['uTex', 'uUvMax', 'uRectNdc', 'uRectUv']);
    this.blackP = makeProg(gl, ROI_VERT_SRC, BLACK_FRAG, ['uRectNdc', 'uRectUv']);

    this.vao = gl.createVertexArray()!;
    this.vbo = gl.createBuffer()!;
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    this.srcTex = makeTex(gl, 0, 0);
    this.pingTex = makeTex(gl, FBO_DIM, FBO_DIM);
    this.pongTex = makeTex(gl, FBO_DIM, FBO_DIM);
    this.proxyTex = makeTex(gl, this.proxyW, this.proxyH);
    const fbo = (t: WebGLTexture) => {
      const f = gl.createFramebuffer()!;
      gl.bindFramebuffer(gl.FRAMEBUFFER, f);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
      return f;
    };
    this.pingFbo = fbo(this.pingTex);
    this.pongFbo = fbo(this.pongTex);
    this.proxyFbo = fbo(this.proxyTex);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  public uploadFrame(frame: VideoFrame): void {
    if (this.lost) throw new Error('WebGL2 context lost.');
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
  }

  public extractUprightProxy(rotation: 0 | 90 | 180 | 270, flip: boolean): ImageData {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.proxyFbo);
    gl.viewport(0, 0, this.proxyW, this.proxyH);
    gl.disable(gl.BLEND);
    gl.useProgram(this.proxyP.p);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    gl.uniform1i(this.proxyP.u.uTex, 0);
    gl.uniform1i(this.proxyP.u.uRotation, rotation);
    gl.uniform1i(this.proxyP.u.uFlip, flip ? 1 : 0);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.readPixels(0, 0, this.proxyW, this.proxyH, gl.RGBA, gl.UNSIGNED_BYTE, this.proxyPixels);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return new ImageData(this.proxyPixels, this.proxyW, this.proxyH);
  }

  public renderFrame(boxes: NormalizedBox[], style: BlurStyle, blurStrength: number): OffscreenCanvas {
    const gl = this.gl, W = this.codedW, H = this.codedH;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, W, H);
    gl.disable(gl.BLEND);
    gl.useProgram(this.copyP.p);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    gl.uniform1i(this.copyP.u.uTex, 0);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    if (boxes.length === 0) return this.canvas;

    if (style === 'black') {
      gl.useProgram(this.blackP.p);
      for (const b of boxes) {
        gl.uniform4f(this.blackP.u.uRectNdc, b.xmin * 2 - 1, 1 - b.ymax * 2, b.xmax * 2 - 1, 1 - b.ymin * 2);
        gl.uniform4f(this.blackP.u.uRectUv, 0, 0, 1, 1);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }
      return this.canvas;
    }

    const targetDim = Math.round(42 - blurStrength * 24), halo = 0.08;
    for (const b of boxes) {
      const bw = Math.max(0.004, b.xmax - b.xmin), bh = Math.max(0.004, b.ymax - b.ymin);
      const qX0 = b.xmin - bw * halo, qX1 = b.xmax + bw * halo, qY0 = b.ymin - bh * halo, qY1 = b.ymax + bh * halo;
      const roiW = Math.max(8, (qX1 - qX0) * W), roiH = Math.max(8, (qY1 - qY0) * H);
      const scale = Math.min(0.35, targetDim / Math.max(roiW, roiH));
      const fboW = Math.max(12, Math.min(FBO_DIM, Math.round(roiW * scale)));
      const fboH = Math.max(12, Math.min(FBO_DIM, Math.round(roiH * scale)));
      const ndcR = (fboW / FBO_DIM) * 2 - 1, ndcT = (fboH / FBO_DIM) * 2 - 1;
      const uvMaxX = fboW / FBO_DIM, uvMaxY = fboH / FBO_DIM;

      gl.bindFramebuffer(gl.FRAMEBUFFER, this.pingFbo);
      gl.viewport(0, 0, FBO_DIM, FBO_DIM);
      gl.disable(gl.BLEND);
      gl.useProgram(this.sampleP.p);
      gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
      gl.uniform1i(this.sampleP.u.uTex, 0);
      gl.uniform4f(this.sampleP.u.uRectNdc, -1, -1, ndcR, ndcT);
      gl.uniform4f(this.sampleP.u.uRectUv, qX0, 1 - qY1, qX1, 1 - qY0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      gl.useProgram(this.blurP.p);
      gl.uniform1i(this.blurP.u.uTex, 0);
      gl.uniform2f(this.blurP.u.uUvMax, uvMaxX, uvMaxY);
      gl.uniform4f(this.blurP.u.uRectNdc, -1, -1, ndcR, ndcT);
      gl.uniform4f(this.blurP.u.uRectUv, 0, 0, uvMaxX, uvMaxY);

      const baseStep = 1.2 + blurStrength * 1.5;
      for (let i = 0; i < 3; i++) {
        const mult = baseStep * (1 + i * 0.5);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.pongFbo);
        gl.bindTexture(gl.TEXTURE_2D, this.pingTex);
        gl.uniform2f(this.blurP.u.uStep, mult / FBO_DIM, 0);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

        gl.bindFramebuffer(gl.FRAMEBUFFER, this.pingFbo);
        gl.bindTexture(gl.TEXTURE_2D, this.pongTex);
        gl.uniform2f(this.blurP.u.uStep, 0, mult / FBO_DIM);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, W, H);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.useProgram(this.compP.p);
      gl.bindTexture(gl.TEXTURE_2D, this.pingTex);
      gl.uniform1i(this.compP.u.uTex, 0);
      gl.uniform2f(this.compP.u.uUvMax, uvMaxX, uvMaxY);
      gl.uniform4f(this.compP.u.uRectNdc, qX0 * 2 - 1, 1 - qY1 * 2, qX1 * 2 - 1, 1 - qY0 * 2);
      gl.uniform4f(this.compP.u.uRectUv, 0, 0, 1, 1);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    gl.disable(gl.BLEND);
    return this.canvas;
  }

  public captureUprightPreviewBitmap(rot: 0 | 90 | 180 | 270, flip: boolean, dw: number, dh: number): ImageBitmap {
    const scale = Math.min(1, 960 / Math.max(dw, dh));
    const outW = Math.max(2, Math.round(dw * scale)), outH = Math.max(2, Math.round(dh * scale));
    const c = new OffscreenCanvas(outW, outH), ctx = c.getContext('2d');
    if (!ctx) throw new Error('Preview canvas context unavailable.');
    ctx.translate(outW / 2, outH / 2);
    if (flip) ctx.scale(-1, 1);
    ctx.rotate((rot * Math.PI) / 180);
    const swap = rot === 90 || rot === 270;
    ctx.drawImage(this.canvas, -(swap ? outH : outW) / 2, -(swap ? outW : outH) / 2, swap ? outH : outW, swap ? outW : outH);
    return c.transferToImageBitmap();
  }

  public dispose(): void {
    const gl = this.gl;
    [this.srcTex, this.pingTex, this.pongTex, this.proxyTex].forEach((t) => gl.deleteTexture(t));
    [this.pingFbo, this.pongFbo, this.proxyFbo].forEach((f) => gl.deleteFramebuffer(f));
    [this.copyP, this.proxyP, this.sampleP, this.blurP, this.compP, this.blackP].forEach((x) => gl.deleteProgram(x.p));
    gl.deleteBuffer(this.vbo);
    gl.deleteVertexArray(this.vao);
  }
}
