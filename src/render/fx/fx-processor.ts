/**
 * Shared offscreen WebGL2 post-processing pipeline for per-layer shader FX.
 *
 * Renders an ordered chain of fragment shader passes over a layer's rasterized
 * Canvas2D scratch buffer using ping-pong FBOs and returns the WebGL canvas
 * ready to composite back onto a 2D context via `ctx.drawImage()`.
 */
import type { Affine } from "../../vector/kernel";
import type { LayerFxParamValue, ShaderParamSpec } from "./types";
import { parseShaderParams, resolveParams } from "./params";

export interface FxPassInput {
  code: string;
  params: Record<string, LayerFxParamValue>;
  /** Bind `u_src` to the texture the previous pass sampled. */
  samplePrevInput?: boolean;
  /** Bind `u_src` to the image saved by the latest `holdSource` pass. */
  sampleSource?: boolean;
  /** Remember this pass's input so a later pass can sample it via `sampleSource`. */
  holdSource?: boolean;
}

export interface FxRenderContext {
  time: number;
  frame: number;
  view: Affine;
  stageWidth: number;
  stageHeight: number;
  /** Optional canvas of already-composited layers beneath this layer for `u_backdrop`. */
  backdrop?: HTMLCanvasElement | null;
}

export interface StageUvMatrices {
  /** Column-major 3x3 mapping WebGL texture UV [0..1] -> stage UV [0..1]. */
  uvToStage: Float32Array;
  /** Column-major 3x3 mapping stage UV [0..1] -> WebGL texture UV [0..1]. */
  stageToUv: Float32Array;
}

/**
 * Pure affine math for camera-invariant shader coordinates.
 *
 * Textures are uploaded with `UNPACK_FLIP_Y_WEBGL = 0` so UV (0,0) is top-left
 * and (1,1) is bottom-right, matching Canvas2D and stage UV ((0,0) stage
 * top-left, (1,1) stage bottom-right). The final pass flips `gl_Position.y` so
 * WebGL canvas readback via `ctx.drawImage()` lands right-side up.
 */
export function computeStageUvMatrices(
  view: Affine,
  surfaceWidth: number,
  surfaceHeight: number,
  stageWidth: number,
  stageHeight: number,
): StageUvMatrices {
  const [a, b, c, d, e, f] = view;
  const w = Math.max(1, surfaceWidth);
  const h = Math.max(1, surfaceHeight);
  const sw = Math.max(1, stageWidth);
  const sh = Math.max(1, stageHeight);

  const det = a * d - b * c;
  let ia = 1;
  let ib = 0;
  let ic = 0;
  let id = 1;
  let ie = 0;
  let if_ = 0;
  if (Math.abs(det) > 1e-12) {
    ia = d / det;
    ib = -b / det;
    ic = -c / det;
    id = a / det;
    ie = -(ia * e + ic * f);
    if_ = -(ib * e + id * f);
  }

  // uv -> canvas device px: px = u * w, py = v * h
  // canvas device px -> world: wx = ia*px + ic*py + ie, wy = ib*px + id*py + if_
  // world -> stage uv: sx = wx / sw, sy = wy / sh
  const m00 = (ia * w) / sw;
  const m01 = (ic * h) / sw;
  const m02 = ie / sw;
  const m10 = (ib * w) / sh;
  const m11 = (id * h) / sh;
  const m12 = if_ / sh;

  // stage uv -> world -> canvas device px -> uv
  const n00 = (a * sw) / w;
  const n01 = (c * sh) / w;
  const n02 = e / w;
  const n10 = (b * sw) / h;
  const n11 = (d * sh) / h;
  const n12 = f / h;

  // WebGL mat3 is column-major.
  return {
    uvToStage: new Float32Array([m00, m10, 0, m01, m11, 0, m02, m12, 1]),
    stageToUv: new Float32Array([n00, n10, 0, n01, n11, 0, n02, n12, 1]),
  };
}

/** Detect whether a GLSL snippet references timeline uniforms outside comments. */
export function shaderTimeDependencies(code: string): { usesTime: boolean; usesFrame: boolean } {
  const stripped = code
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");
  return {
    usesTime: /\bu_time\b/.test(stripped),
    usesFrame: /\bu_frame\b/.test(stripped),
  };
}

/** Detect whether a GLSL snippet samples the already-composited backdrop beneath the layer. */
export function shaderUsesBackdrop(code: string): boolean {
  const stripped = code
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");
  return /\bu_backdrop\b|\bsampleBackdrop\b/.test(stripped);
}

const VERTEX_SHADER_SRC = `#version 300 es
precision highp float;
uniform float u_flip_out;
out vec2 v_uv;
void main() {
  // Fullscreen triangle covering [-1, 1]^2 with zero vertex buffer setup.
  vec2 pos = vec2(
    (gl_VertexID == 1) ? 3.0 : -1.0,
    (gl_VertexID == 2) ? 3.0 : -1.0
  );
  v_uv = pos * 0.5 + 0.5;
  gl_Position = vec4(pos.x, pos.y * u_flip_out, 0.0, 1.0);
}`;

const FRAGMENT_HEADER = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;
uniform sampler2D u_tex;
uniform sampler2D u_backdrop;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_frame;
uniform vec2 u_stage_size;
uniform mat3 u_uv_to_stage;
uniform mat3 u_stage_to_uv;

vec2 stageUV(vec2 uv) {
  return (u_uv_to_stage * vec3(uv, 1.0)).xy;
}

vec2 worldPxToUv(vec2 worldPx) {
  return (u_stage_to_uv * vec3(worldPx / max(u_stage_size, vec2(1.0)), 0.0)).xy;
}

vec4 sampleTex(sampler2D tex, vec2 uv) {
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return vec4(0.0);
  return texture(tex, uv);
}

vec4 sampleBackdrop(vec2 uv) {
  return sampleTex(u_backdrop, uv);
}

vec4 sampleStage(vec2 stUv) {
  vec2 uv = (u_stage_to_uv * vec3(stUv, 1.0)).xy;
  return sampleTex(u_tex, uv);
}
`;

const HEADER_LINE_COUNT = FRAGMENT_HEADER.split("\n").length - 1;

const MAIN_FOOTER = `\nvoid main() {\n  outColor = effect(v_uv);\n}\n`;

const HAS_MAIN_RE = /\bvoid\s+main\s*\(/;

function buildFragmentSource(userCode: string): string {
  const body = HAS_MAIN_RE.test(userCode) ? userCode : `${userCode}\n${MAIN_FOOTER}`;
  return `${FRAGMENT_HEADER}${body}`;
}

function adjustErrorLineNumbers(log: string): string {
  return log.replace(/(ERROR:\s*\d+:)\s*(\d+)/g, (_m, prefix: string, lineStr: string) => {
    const line = Math.max(1, Number(lineStr) - HEADER_LINE_COUNT);
    return `${prefix}${line}`;
  });
}

interface CompiledProgram {
  program: WebGLProgram | null;
  error: string | null;
  specs: ShaderParamSpec[];
  uniforms: Map<string, WebGLUniformLocation | null>;
}

interface FxSizeSlot {
  w: number;
  h: number;
  sourceTex: WebGLTexture;
  fbos: [WebGLFramebuffer, WebGLFramebuffer] | null;
  fboTex: [WebGLTexture, WebGLTexture] | null;
  /** Copy of a ping-pong target when a later pass must both read and replace it. */
  holdTex: WebGLTexture | null;
  /** Uploaded snapshot of already-composited layers beneath this layer. */
  backdropTex: WebGLTexture | null;
}

const MAX_PROGRAM_CACHE = 64;
const MAX_ERROR_CACHE = 16;
const MAX_SIZE_SLOTS = 6;

export class LayerFxProcessor {
  private canvas: HTMLCanvasElement | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private vertexShader: WebGLShader | null = null;
  private slots = new Map<string, FxSizeSlot>();
  private canvasW = 0;
  private canvasH = 0;
  private programs = new Map<string, CompiledProgram>();
  private failedPrograms = new Map<string, CompiledProgram>();
  private unavailable = false;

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

    this.gl = gl;
    this.vao = gl.createVertexArray();
    this.vertexShader = this.compileStage(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SRC).shader;
    this.slots.clear();
    this.canvasW = 0;
    this.canvasH = 0;

    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 1);
    return gl;
  }

  private dropGpuHandles(): void {
    this.gl = null;
    this.vao = null;
    this.vertexShader = null;
    this.slots.clear();
    this.canvasW = 0;
    this.canvasH = 0;
    this.programs.clear();
    this.failedPrograms.clear();
  }

  private createImmutableTexture(
    gl: WebGL2RenderingContext,
    w: number,
    h: number,
  ): WebGLTexture | null {
    const tex = gl.createTexture();
    if (!tex) return null;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, h);
    return tex;
  }

  private deleteSlot(gl: WebGL2RenderingContext, slot: FxSizeSlot): void {
    gl.deleteTexture(slot.sourceTex);
    if (slot.fboTex) {
      gl.deleteTexture(slot.fboTex[0]);
      gl.deleteTexture(slot.fboTex[1]);
    }
    if (slot.fbos) {
      gl.deleteFramebuffer(slot.fbos[0]);
      gl.deleteFramebuffer(slot.fbos[1]);
    }
    if (slot.holdTex) gl.deleteTexture(slot.holdTex);
    if (slot.backdropTex) gl.deleteTexture(slot.backdropTex);
  }

  private acquireSlot(
    gl: WebGL2RenderingContext,
    w: number,
    h: number,
    needFbo: boolean,
  ): FxSizeSlot | null {
    const key = `${w}x${h}`;
    let slot = this.slots.get(key);
    if (slot) {
      // Refresh LRU position.
      this.slots.delete(key);
      this.slots.set(key, slot);
    } else {
      if (this.slots.size >= MAX_SIZE_SLOTS) {
        const oldestKey = this.slots.keys().next().value;
        if (oldestKey !== undefined) {
          const old = this.slots.get(oldestKey);
          if (old) this.deleteSlot(gl, old);
          this.slots.delete(oldestKey);
        }
      }
      const sourceTex = this.createImmutableTexture(gl, w, h);
      if (!sourceTex) return null;
      slot = { w, h, sourceTex, fbos: null, fboTex: null, holdTex: null, backdropTex: null };
      this.slots.set(key, slot);
    }

    if (needFbo && !slot.fbos) {
      const t0 = this.createImmutableTexture(gl, w, h);
      const t1 = this.createImmutableTexture(gl, w, h);
      const f0 = gl.createFramebuffer();
      const f1 = gl.createFramebuffer();
      if (!t0 || !t1 || !f0 || !f1) {
        if (t0) gl.deleteTexture(t0);
        if (t1) gl.deleteTexture(t1);
        if (f0) gl.deleteFramebuffer(f0);
        if (f1) gl.deleteFramebuffer(f1);
        return null;
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, f0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t0, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, f1);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t1, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      slot.fboTex = [t0, t1];
      slot.fbos = [f0, f1];
    }

    return slot;
  }

  private ensureCanvasCapacity(w: number, h: number): void {
    if (!this.canvas) return;
    if (w <= this.canvasW && h <= this.canvasH) return;
    this.canvasW = Math.max(this.canvasW, w);
    this.canvasH = Math.max(this.canvasH, h);
    this.canvas.width = this.canvasW;
    this.canvas.height = this.canvasH;
  }

  private compileStage(
    gl: WebGL2RenderingContext,
    type: number,
    src: string,
  ): { shader: WebGLShader | null; error: string | null } {
    const shader = gl.createShader(type);
    if (!shader) return { shader: null, error: "Could not allocate shader" };
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader) || "Shader compilation failed";
      gl.deleteShader(shader);
      return { shader: null, error: adjustErrorLineNumbers(log.trim()) };
    }
    return { shader, error: null };
  }

  private cacheFailedProgram(userCode: string, entry: CompiledProgram): CompiledProgram {
    if (this.failedPrograms.size >= MAX_ERROR_CACHE) {
      const oldestKey = this.failedPrograms.keys().next().value;
      if (oldestKey !== undefined) this.failedPrograms.delete(oldestKey);
    }
    this.failedPrograms.set(userCode, entry);
    return entry;
  }

  private getProgram(gl: WebGL2RenderingContext, userCode: string): CompiledProgram {
    const cached = this.programs.get(userCode);
    if (cached) {
      // Refresh LRU position on hit.
      this.programs.delete(userCode);
      this.programs.set(userCode, cached);
      return cached;
    }

    const failed = this.failedPrograms.get(userCode);
    if (failed) {
      this.failedPrograms.delete(userCode);
      this.failedPrograms.set(userCode, failed);
      return failed;
    }

    const specs = parseShaderParams(userCode);
    const fullSrc = buildFragmentSource(userCode);
    const frag = this.compileStage(gl, gl.FRAGMENT_SHADER, fullSrc);
    if (!frag.shader || !this.vertexShader) {
      return this.cacheFailedProgram(userCode, {
        program: null,
        error: frag.error ?? "Vertex shader unavailable",
        specs,
        uniforms: new Map(),
      });
    }

    const program = gl.createProgram();
    if (!program) {
      gl.deleteShader(frag.shader);
      return this.cacheFailedProgram(userCode, {
        program: null,
        error: "Could not create WebGL program",
        specs,
        uniforms: new Map(),
      });
    }

    gl.attachShader(program, this.vertexShader);
    gl.attachShader(program, frag.shader);
    gl.linkProgram(program);
    gl.deleteShader(frag.shader);

    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(program) || "Program link failed";
      gl.deleteProgram(program);
      return this.cacheFailedProgram(userCode, {
        program: null,
        error: adjustErrorLineNumbers(log.trim()),
        specs,
        uniforms: new Map(),
      });
    }

    if (this.programs.size >= MAX_PROGRAM_CACHE) {
      const oldestKey = this.programs.keys().next().value;
      if (oldestKey !== undefined) {
        const old = this.programs.get(oldestKey);
        if (old?.program) gl.deleteProgram(old.program);
        this.programs.delete(oldestKey);
      }
    }

    const uniforms = new Map<string, WebGLUniformLocation | null>();
    const names = [
      "u_flip_out",
      "u_tex",
      "u_src",
      "u_backdrop",
      "u_resolution",
      "u_time",
      "u_frame",
      "u_stage_size",
      "u_uv_to_stage",
      "u_stage_to_uv",
      ...specs.map((s) => s.name),
    ];
    for (const name of names) {
      uniforms.set(name, gl.getUniformLocation(program, name));
    }

    const entry: CompiledProgram = { program, error: null, specs, uniforms };
    this.programs.set(userCode, entry);
    return entry;
  }

  /** Compile and validate a shader without drawing. Returns null if valid, or the error string. */
  validateShader(userCode: string): string | null {
    const gl = this.ensureContext();
    if (!gl) return "WebGL2 is unavailable in this browser";
    return this.getProgram(gl, userCode).error;
  }

  /**
   * Run all valid passes over `sourceCanvas` and return the processed WebGL
   * canvas, or null if WebGL2 is unavailable or no pass compiled cleanly.
   *
   * Note: the returned canvas may be larger than `sourceCanvas` (high-water-mark
   * sizing); callers must sample the `(0, 0, sourceCanvas.width, sourceCanvas.height)`
   * sub-rect synchronously before the next `apply()` call.
   */
  apply(
    sourceCanvas: HTMLCanvasElement,
    passes: readonly FxPassInput[],
    ctx: FxRenderContext,
  ): HTMLCanvasElement | null {
    if (passes.length === 0 || sourceCanvas.width < 1 || sourceCanvas.height < 1) {
      return null;
    }
    const gl = this.ensureContext();
    if (!gl || !this.canvas || !this.vao) return null;

    const compiled: Array<{ entry: CompiledProgram; pass: FxPassInput }> = [];
    for (const pass of passes) {
      const entry = this.getProgram(gl, pass.code);
      if (entry.program) compiled.push({ entry, pass });
    }
    if (compiled.length === 0) return null;

    const w = sourceCanvas.width;
    const h = sourceCanvas.height;
    const slot = this.acquireSlot(gl, w, h, compiled.length > 1);
    if (!slot) return null;
    this.ensureCanvasCapacity(w, h);

    // Zero-flip GPU-to-GPU upload into reusable immutable RGBA8 storage.
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, slot.sourceTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, sourceCanvas);

    let hasBackdrop = false;
    if (
      ctx.backdrop &&
      ctx.backdrop.width === w &&
      ctx.backdrop.height === h &&
      compiled.some(({ entry }) => entry.uniforms.get("u_backdrop") != null)
    ) {
      if (!slot.backdropTex) slot.backdropTex = this.createImmutableTexture(gl, w, h);
      if (slot.backdropTex) {
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, slot.backdropTex);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, ctx.backdrop);
        gl.activeTexture(gl.TEXTURE0);
        hasBackdrop = true;
      }
    }

    const { uvToStage, stageToUv } = computeStageUvMatrices(
      ctx.view,
      w,
      h,
      ctx.stageWidth,
      ctx.stageHeight,
    );

    gl.bindVertexArray(this.vao);

    let inputTex: WebGLTexture = slot.sourceTex;
    let inputFbo: WebGLFramebuffer | null = null;
    let prevInput: WebGLTexture = slot.sourceTex;
    let prevFbo: WebGLFramebuffer | null = null;
    let baseTex: WebGLTexture = slot.sourceTex;

    for (let i = 0; i < compiled.length; i++) {
      const { entry, pass } = compiled[i]!;
      const isLast = i === compiled.length - 1;

      if (isLast) {
        const vy = this.canvasH - h;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, vy, w, h);
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(0, vy, w, h);
      } else {
        gl.disable(gl.SCISSOR_TEST);
        gl.bindFramebuffer(gl.FRAMEBUFFER, slot.fbos![i % 2]);
        gl.viewport(0, 0, w, h);
      }

      gl.useProgram(entry.program);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, inputTex);

      const u = entry.uniforms;
      const flipLoc = u.get("u_flip_out");
      if (flipLoc) gl.uniform1f(flipLoc, isLast ? -1.0 : 1.0);
      const texLoc = u.get("u_tex");
      if (texLoc) gl.uniform1i(texLoc, 0);
      const backdropLoc = u.get("u_backdrop");
      if (backdropLoc) {
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, hasBackdrop && slot.backdropTex ? slot.backdropTex : slot.sourceTex);
        gl.uniform1i(backdropLoc, 2);
        gl.activeTexture(gl.TEXTURE0);
      }
      if (pass.holdSource && inputFbo) {
        if (!slot.holdTex) slot.holdTex = this.createImmutableTexture(gl, w, h);
        if (slot.holdTex) {
          const drawFbo = isLast ? null : slot.fbos![i % 2]!;
          gl.bindFramebuffer(gl.READ_FRAMEBUFFER, inputFbo);
          gl.activeTexture(gl.TEXTURE1);
          gl.bindTexture(gl.TEXTURE_2D, slot.holdTex);
          gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, w, h);
          gl.bindFramebuffer(gl.READ_FRAMEBUFFER, drawFbo);
          gl.activeTexture(gl.TEXTURE0);
          baseTex = slot.holdTex;
        }
      } else if (pass.holdSource) {
        baseTex = slot.sourceTex;
      }
      if (pass.sampleSource || pass.samplePrevInput) {
        const srcLoc = u.get("u_src");
        if (srcLoc) {
          const drawFbo = isLast ? null : slot.fbos![i % 2]!;
          let srcTex = pass.sampleSource ? baseTex : prevInput;
          // The sharp snapshot lives in the FBO this pass is about to overwrite.
          if (!pass.sampleSource && prevFbo && drawFbo === prevFbo) {
            if (!slot.holdTex) slot.holdTex = this.createImmutableTexture(gl, w, h);
            if (slot.holdTex) {
              gl.bindFramebuffer(gl.READ_FRAMEBUFFER, prevFbo);
              gl.activeTexture(gl.TEXTURE1);
              gl.bindTexture(gl.TEXTURE_2D, slot.holdTex);
              gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, w, h);
              gl.bindFramebuffer(gl.READ_FRAMEBUFFER, drawFbo);
              srcTex = slot.holdTex;
            }
          }
          gl.activeTexture(gl.TEXTURE1);
          gl.bindTexture(gl.TEXTURE_2D, srcTex);
          gl.uniform1i(srcLoc, 1);
          gl.activeTexture(gl.TEXTURE0);
        }
      }
      const resLoc = u.get("u_resolution");
      if (resLoc) gl.uniform2f(resLoc, w, h);
      const timeLoc = u.get("u_time");
      if (timeLoc) gl.uniform1f(timeLoc, ctx.time);
      const frameLoc = u.get("u_frame");
      if (frameLoc) gl.uniform1f(frameLoc, ctx.frame);
      const stageSizeLoc = u.get("u_stage_size");
      if (stageSizeLoc) gl.uniform2f(stageSizeLoc, ctx.stageWidth, ctx.stageHeight);
      const uv2stLoc = u.get("u_uv_to_stage");
      if (uv2stLoc) gl.uniformMatrix3fv(uv2stLoc, false, uvToStage);
      const st2uvLoc = u.get("u_stage_to_uv");
      if (st2uvLoc) gl.uniformMatrix3fv(st2uvLoc, false, stageToUv);

      const resolved = resolveParams(entry.specs, pass.params);
      for (const spec of entry.specs) {
        const loc = u.get(spec.name);
        if (!loc) continue;
        const val = resolved[spec.name];
        if (spec.type === "bool") {
          gl.uniform1i(loc, val ? 1 : 0);
        } else if (spec.type === "float") {
          gl.uniform1f(loc, typeof val === "number" ? val : 0);
        } else if (spec.type === "vec2" && Array.isArray(val)) {
          gl.uniform2f(loc, val[0] ?? 0, val[1] ?? 0);
        } else if ((spec.type === "vec3" || spec.type === "color") && Array.isArray(val)) {
          gl.uniform3f(loc, val[0] ?? 0, val[1] ?? 0, val[2] ?? 0);
        }
      }

      gl.drawArrays(gl.TRIANGLES, 0, 3);

      if (!isLast) {
        prevInput = inputTex;
        prevFbo = inputFbo;
        inputTex = slot.fboTex![i % 2]!;
        inputFbo = slot.fbos![i % 2]!;
      }
    }

    gl.disable(gl.SCISSOR_TEST);
    gl.bindVertexArray(null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return this.canvas;
  }
}
