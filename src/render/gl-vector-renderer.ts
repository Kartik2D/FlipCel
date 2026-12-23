/**
 * WebGL2 MSAA Vector Renderer — renders crack-free DCEL triangle meshes into
 * a hardware multisampled renderbuffer (4x/8x MSAA) and resolves to an
 * offscreen canvas for exact 1:1 blitting onto Canvas2D.
 *
 * Because every sub-pixel sample belongs to at most one triangle, adjacent
 * faces share exact boundaries with zero conflation seams and zero outer bloat.
 */
import type { Affine, VectorLayer } from "../vector/kernel";
import { cssToHex, type Palette } from "../vector/palette";

const VERT_SRC = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_pos;
layout(location = 1) in uint a_fillId;

uniform vec4 u_mat;     // (a, b, c, d) of world -> device affine
uniform vec2 u_offset;  // (e - x0, f - y0)
uniform vec2 u_size;    // (w, h) of bbox in device pixels

flat out uint v_fillId;

void main() {
  float lx = u_mat.x * a_pos.x + u_mat.z * a_pos.y + u_offset.x;
  float ly = u_mat.y * a_pos.x + u_mat.w * a_pos.y + u_offset.y;
  float nx = (lx / u_size.x) * 2.0 - 1.0;
  float ny = 1.0 - (ly / u_size.y) * 2.0;
  gl_Position = vec4(nx, ny, 0.0, 1.0);
  v_fillId = a_fillId;
}
`;

const FRAG_SRC = `#version 300 es
precision highp float;

uniform sampler2D u_palette;
uniform int u_paletteSize;
uniform vec4 u_tint;

flat in uint v_fillId;
out vec4 outColor;

void main() {
  if (u_tint.a > 0.5) {
    outColor = vec4(u_tint.rgb, 1.0);
  } else {
    int idx = clamp(int(v_fillId) - 1, 0, max(0, u_paletteSize - 1));
    vec4 c = texelFetch(u_palette, ivec2(idx, 0), 0);
    outColor = vec4(c.rgb, 1.0);
  }
}
`;

interface GpuMesh {
  digest: bigint;
  tolPx: number;
  vao: WebGLVertexArrayObject;
  posBuf: WebGLBuffer;
  fillBuf: WebGLBuffer;
  idxBuf: WebGLBuffer;
  indexCount: number;
}

const MAX_MESH_CACHE = 128;

function parseHexRgb(hex: string): [number, number, number] {
  const h = hex.startsWith("#") ? hex.slice(1) : hex;
  if (h.length < 6) return [0, 0, 0];
  const n = parseInt(h.slice(0, 6), 16);
  if (Number.isNaN(n)) return [0, 0, 0];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export class GlVectorRenderer {
  private canvas: HTMLCanvasElement | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private program: WebGLProgram | null = null;
  private uMat: WebGLUniformLocation | null = null;
  private uOffset: WebGLUniformLocation | null = null;
  private uSize: WebGLUniformLocation | null = null;
  private uPalette: WebGLUniformLocation | null = null;
  private uPaletteSize: WebGLUniformLocation | null = null;
  private uTint: WebGLUniformLocation | null = null;

  private msaaFbo: WebGLFramebuffer | null = null;
  private msaaRb: WebGLRenderbuffer | null = null;
  private msaaSamples = 4;
  private maxDim = 4096;
  private bufW = 0;
  private bufH = 0;

  private paletteTex: WebGLTexture | null = null;
  private paletteVersion = -1;
  private paletteSize = 0;

  private meshes = new Map<VectorLayer, GpuMesh>();
  private unavailable = false;

  /**
   * Render `art` under world→device affine `m` into the `[x0, x0+w) × [y0, y0+h)`
   * device-pixel box. Returns the resolved `<canvas>` whose top-left `w × h`
   * pixels contain premultiplied RGBA ready for `ctx.drawImage`, or `null` on
   * fallback.
   */
  render(
    art: VectorLayer,
    palette: Palette,
    m: Affine,
    x0: number,
    y0: number,
    w: number,
    h: number,
    tolPx: number,
    tint: string | null = null,
  ): HTMLCanvasElement | null {
    if (w <= 0 || h <= 0) return null;
    const gl = this.ensureContext();
    if (!gl || !this.canvas || !this.program || !this.msaaFbo) return null;
    if (w > this.maxDim || h > this.maxDim) return null;

    const gpuMesh = this.ensureMesh(gl, art, tolPx);
    if (!gpuMesh || gpuMesh.indexCount === 0) return null;

    if (!this.ensureSurface(gl, w, h)) return null;
    if (!tint) this.syncPalette(gl, palette);

    // WebGL2 requires identical src and dst rectangles when blitting from a
    // multisampled FBO. Render directly into the top-left [0..w, (bufH-h)..bufH]
    // region of the MSAA FBO so src === dst matches Canvas2D drawImage(0, 0, w, h).
    const dstY0 = this.bufH - h;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.msaaFbo);
    gl.viewport(0, dstY0, w, h);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(0, dstY0, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.useProgram(this.program);
    gl.uniform4f(this.uMat, m[0], m[1], m[2], m[3]);
    gl.uniform2f(this.uOffset, m[4] - x0, m[5] - y0);
    gl.uniform2f(this.uSize, w, h);
    gl.uniform1i(this.uPalette, 0);
    gl.uniform1i(this.uPaletteSize, this.paletteSize);
    if (tint) {
      const [r, g, b] = parseHexRgb(cssToHex(tint));
      gl.uniform4f(this.uTint, r / 255, g / 255, b / 255, 1);
    } else {
      gl.uniform4f(this.uTint, 0, 0, 0, 0);
    }

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.paletteTex);

    gl.bindVertexArray(gpuMesh.vao);
    gl.drawElements(gl.TRIANGLES, gpuMesh.indexCount, gl.UNSIGNED_INT, 0);
    gl.bindVertexArray(null);

    gl.disable(gl.SCISSOR_TEST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.msaaFbo);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    gl.blitFramebuffer(
      0,
      dstY0,
      w,
      this.bufH,
      0,
      dstY0,
      w,
      this.bufH,
      gl.COLOR_BUFFER_BIT,
      gl.NEAREST,
    );
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);

    return this.canvas;
  }

  private ensureContext(): WebGL2RenderingContext | null {
    if (this.unavailable) return null;
    if (this.gl && !this.gl.isContextLost()) return this.gl;
    if (typeof document === "undefined") {
      this.unavailable = true;
      return null;
    }

    if (!this.canvas) {
      this.canvas = document.createElement("canvas");
      this.canvas.addEventListener("webglcontextlost", (e) => {
        e.preventDefault();
        this.dropGpuHandles();
      });
      this.canvas.addEventListener("webglcontextrestored", () => {
        this.dropGpuHandles();
      });
    }

    const gl = this.canvas.getContext("webgl2", {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
    });
    if (!gl) {
      this.unavailable = true;
      return null;
    }

    const prog = this.buildProgram(gl);
    if (!prog) {
      this.unavailable = true;
      return null;
    }

    const msaaFbo = gl.createFramebuffer();
    const msaaRb = gl.createRenderbuffer();
    const paletteTex = gl.createTexture();
    if (!msaaFbo || !msaaRb || !paletteTex) {
      this.unavailable = true;
      return null;
    }

    const supported = gl.getInternalformatParameter(
      gl.RENDERBUFFER,
      gl.RGBA8,
      gl.SAMPLES,
    ) as Int32Array | null;
    let samples = 4;
    if (supported && supported.length > 0) {
      samples = 1;
      for (let i = 0; i < supported.length; i++) {
        const s = supported[i]!;
        if (s <= 8 && s > samples) samples = s;
      }
    } else {
      const maxSamples = Number(gl.getParameter(gl.MAX_SAMPLES)) || 4;
      samples = Math.max(1, Math.min(8, maxSamples));
    }
    this.msaaSamples = samples;
    this.maxDim = Math.min(
      Number(gl.getParameter(gl.MAX_RENDERBUFFER_SIZE)) || 4096,
      Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 4096,
    );

    this.gl = gl;
    this.program = prog;
    this.uMat = gl.getUniformLocation(prog, "u_mat");
    this.uOffset = gl.getUniformLocation(prog, "u_offset");
    this.uSize = gl.getUniformLocation(prog, "u_size");
    this.uPalette = gl.getUniformLocation(prog, "u_palette");
    this.uPaletteSize = gl.getUniformLocation(prog, "u_paletteSize");
    this.uTint = gl.getUniformLocation(prog, "u_tint");
    this.msaaFbo = msaaFbo;
    this.msaaRb = msaaRb;
    this.paletteTex = paletteTex;
    this.paletteVersion = -1;
    this.bufW = 0;
    this.bufH = 0;

    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);

    gl.bindTexture(gl.TEXTURE_2D, paletteTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    return gl;
  }

  private buildProgram(gl: WebGL2RenderingContext): WebGLProgram | null {
    const compile = (type: number, src: string): WebGLShader | null => {
      const sh = gl.createShader(type);
      if (!sh) return null;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        gl.deleteShader(sh);
        return null;
      }
      return sh;
    };
    const vs = compile(gl.VERTEX_SHADER, VERT_SRC);
    const fs = compile(gl.FRAGMENT_SHADER, FRAG_SRC);
    if (!vs || !fs) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      return null;
    }
    const prog = gl.createProgram();
    if (!prog) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      return null;
    }
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      return null;
    }
    return prog;
  }

  private ensureSurface(gl: WebGL2RenderingContext, w: number, h: number): boolean {
    if (
      this.bufW >= w &&
      this.bufH >= h &&
      this.bufW <= w * 2 &&
      this.bufH <= h * 2
    ) {
      return true;
    }
    if (!this.canvas || !this.msaaFbo || !this.msaaRb) return false;
    this.canvas.width = w;
    this.canvas.height = h;
    const actualW = gl.drawingBufferWidth;
    const actualH = gl.drawingBufferHeight;
    if (actualW < w || actualH < h) {
      this.bufW = 0;
      this.bufH = 0;
      return false;
    }
    this.bufW = actualW;
    this.bufH = actualH;

    gl.bindRenderbuffer(gl.RENDERBUFFER, this.msaaRb);
    gl.renderbufferStorageMultisample(
      gl.RENDERBUFFER,
      this.msaaSamples,
      gl.RGBA8,
      actualW,
      actualH,
    );
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.msaaFbo);
    gl.framebufferRenderbuffer(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.RENDERBUFFER,
      this.msaaRb,
    );
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      this.bufW = 0;
      this.bufH = 0;
      return false;
    }
    return true;
  }

  private syncPalette(gl: WebGL2RenderingContext, palette: Palette): void {
    const version = palette.getVersion();
    if (this.paletteVersion === version) return;
    const count = Math.max(1, palette.size());
    const data = new Uint8Array(count * 4);
    for (let i = 0; i < count; i++) {
      const hex = palette.colorOf(i + 1) ?? "#000000";
      const [r, g, b] = parseHexRgb(hex);
      data[i * 4] = r;
      data[i * 4 + 1] = g;
      data[i * 4 + 2] = b;
      data[i * 4 + 3] = 255;
    }
    gl.bindTexture(gl.TEXTURE_2D, this.paletteTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, count, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
    this.paletteVersion = version;
    this.paletteSize = count;
  }

  private ensureMesh(
    gl: WebGL2RenderingContext,
    art: VectorLayer,
    tolPx: number,
  ): GpuMesh | null {
    const digest = art.digest();
    let entry = this.meshes.get(art);
    if (entry) {
      // Touch LRU order.
      this.meshes.delete(art);
      this.meshes.set(art, entry);
      if (entry.digest === digest && entry.tolPx === tolPx) {
        return entry;
      }
    }

    const mesh = art.mesh(tolPx);
    if (!entry) {
      const vao = gl.createVertexArray();
      const posBuf = gl.createBuffer();
      const fillBuf = gl.createBuffer();
      const idxBuf = gl.createBuffer();
      if (!vao || !posBuf || !fillBuf || !idxBuf) return null;

      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, fillBuf);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribIPointer(1, 1, gl.UNSIGNED_INT, 0, 0);

      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);
      gl.bindVertexArray(null);

      entry = { digest, tolPx, vao, posBuf, fillBuf, idxBuf, indexCount: 0 };
      if (this.meshes.size >= MAX_MESH_CACHE) {
        const oldestKey = this.meshes.keys().next().value;
        if (oldestKey !== undefined) {
          const old = this.meshes.get(oldestKey);
          if (old) this.deleteMesh(gl, old);
          this.meshes.delete(oldestKey);
        }
      }
      this.meshes.set(art, entry);
    }

    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, entry.posBuf);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.positions, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, entry.fillBuf);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.fills, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, entry.idxBuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);

    entry.digest = digest;
    entry.tolPx = tolPx;
    entry.indexCount = mesh.indices.length;
    return entry;
  }

  private deleteMesh(gl: WebGL2RenderingContext, entry: GpuMesh): void {
    gl.deleteVertexArray(entry.vao);
    gl.deleteBuffer(entry.posBuf);
    gl.deleteBuffer(entry.fillBuf);
    gl.deleteBuffer(entry.idxBuf);
  }

  private dropGpuHandles(): void {
    this.gl = null;
    this.program = null;
    this.uMat = null;
    this.uOffset = null;
    this.uSize = null;
    this.uPalette = null;
    this.uPaletteSize = null;
    this.uTint = null;
    this.msaaFbo = null;
    this.msaaRb = null;
    this.paletteTex = null;
    this.paletteVersion = -1;
    this.paletteSize = 0;
    this.bufW = 0;
    this.bufH = 0;
    this.meshes.clear();
  }
}
