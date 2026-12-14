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
}

export interface FxRenderContext {
  time: number;
  frame: number;
  view: Affine;
  stageWidth: number;
  stageHeight: number;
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
 * WebGL texture UV has (0,0) at bottom-left and (1,1) at top-right (matching
 * UNPACK_FLIP_Y_WEBGL = true). Stage UV has (0,0) at stage top-left and (1,1)
 * at stage bottom-right.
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

  // uv -> canvas device px: px = u * w, py = (1 - v) * h
  // canvas device px -> world: wx = ia*px + ic*py + ie, wy = ib*px + id*py + if_
  // world -> stage uv: sx = wx / sw, sy = wy / sh
  const m00 = (ia * w) / sw;
  const m01 = (-ic * h) / sw;
  const m02 = (ic * h + ie) / sw;
  const m10 = (ib * w) / sh;
  const m11 = (-id * h) / sh;
  const m12 = (id * h + if_) / sh;

  // stage uv -> world -> canvas device px -> uv
  const n00 = (a * sw) / w;
  const n01 = (c * sh) / w;
  const n02 = e / w;
  const n10 = (-b * sw) / h;
  const n11 = (-d * sh) / h;
  const n12 = 1 - f / h;

  // WebGL mat3 is column-major.
  return {
    uvToStage: new Float32Array([m00, m10, 0, m01, m11, 0, m02, m12, 1]),
    stageToUv: new Float32Array([n00, n10, 0, n01, n11, 0, n02, n12, 1]),
  };
}

const VERTEX_SHADER_SRC = `#version 300 es
precision highp float;
out vec2 v_uv;
void main() {
  // Fullscreen triangle covering [-1, 1]^2 with zero vertex buffer setup.
  vec2 pos = vec2(
    (gl_VertexID == 1) ? 3.0 : -1.0,
    (gl_VertexID == 2) ? 3.0 : -1.0
  );
  v_uv = pos * 0.5 + 0.5;
  gl_Position = vec4(pos, 0.0, 1.0);
}`;

const FRAGMENT_HEADER = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;
uniform sampler2D u_tex;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_frame;
uniform vec2 u_stage_size;
uniform mat3 u_uv_to_stage;
uniform mat3 u_stage_to_uv;

vec2 stageUV(vec2 uv) {
  return (u_uv_to_stage * vec3(uv, 1.0)).xy;
}

vec4 sampleStage(vec2 stUv) {
  vec2 uv = (u_stage_to_uv * vec3(stUv, 1.0)).xy;
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return vec4(0.0);
  return texture(u_tex, uv);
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

const MAX_PROGRAM_CACHE = 64;

export class LayerFxProcessor {
  private canvas: HTMLCanvasElement | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private vertexShader: WebGLShader | null = null;
  private sourceTex: WebGLTexture | null = null;
  private fbos: [WebGLFramebuffer | null, WebGLFramebuffer | null] = [null, null];
  private fboTex: [WebGLTexture | null, WebGLTexture | null] = [null, null];
  private width = 0;
  private height = 0;
  private programs = new Map<string, CompiledProgram>();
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
      preserveDrawingBuffer: true,
    });
    if (!gl) {
      this.unavailable = true;
      return null;
    }

    this.gl = gl;
    this.vao = gl.createVertexArray();
    this.vertexShader = this.compileStage(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SRC).shader;
    this.sourceTex = this.createTexture(gl);
    this.fboTex = [this.createTexture(gl), this.createTexture(gl)];
    this.fbos = [gl.createFramebuffer(), gl.createFramebuffer()];
    this.width = 0;
    this.height = 0;

    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    return gl;
  }

  private dropGpuHandles(): void {
    this.gl = null;
    this.vao = null;
    this.vertexShader = null;
    this.sourceTex = null;
    this.fbos = [null, null];
    this.fboTex = [null, null];
    this.width = 0;
    this.height = 0;
    this.programs.clear();
  }

  private createTexture(gl: WebGL2RenderingContext): WebGLTexture | null {
    const tex = gl.createTexture();
    if (!tex) return null;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  private ensureSize(gl: WebGL2RenderingContext, width: number, height: number): void {
    if (this.width === width && this.height === height) return;
    this.width = width;
    this.height = height;
    if (this.canvas) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    for (let i = 0; i < 2; i++) {
      const tex = this.fboTex[i];
      const fbo = this.fbos[i];
      if (!tex || !fbo) continue;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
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

  private getProgram(gl: WebGL2RenderingContext, userCode: string): CompiledProgram {
    const cached = this.programs.get(userCode);
    if (cached) return cached;

    if (this.programs.size >= MAX_PROGRAM_CACHE) {
      const oldestKey = this.programs.keys().next().value;
      if (oldestKey !== undefined) {
        const old = this.programs.get(oldestKey);
        if (old?.program) gl.deleteProgram(old.program);
        this.programs.delete(oldestKey);
      }
    }

    const specs = parseShaderParams(userCode);
    const fullSrc = buildFragmentSource(userCode);
    const frag = this.compileStage(gl, gl.FRAGMENT_SHADER, fullSrc);
    if (!frag.shader || !this.vertexShader) {
      const entry: CompiledProgram = {
        program: null,
        error: frag.error ?? "Vertex shader unavailable",
        specs,
        uniforms: new Map(),
      };
      this.programs.set(userCode, entry);
      return entry;
    }

    const program = gl.createProgram();
    if (!program) {
      gl.deleteShader(frag.shader);
      const entry: CompiledProgram = {
        program: null,
        error: "Could not create WebGL program",
        specs,
        uniforms: new Map(),
      };
      this.programs.set(userCode, entry);
      return entry;
    }

    gl.attachShader(program, this.vertexShader);
    gl.attachShader(program, frag.shader);
    gl.linkProgram(program);
    gl.deleteShader(frag.shader);

    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(program) || "Program link failed";
      gl.deleteProgram(program);
      const entry: CompiledProgram = {
        program: null,
        error: adjustErrorLineNumbers(log.trim()),
        specs,
        uniforms: new Map(),
      };
      this.programs.set(userCode, entry);
      return entry;
    }

    const uniforms = new Map<string, WebGLUniformLocation | null>();
    const names = [
      "u_tex",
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
    if (!gl || !this.canvas || !this.sourceTex || !this.vao) return null;

    const compiled: Array<{ entry: CompiledProgram; pass: FxPassInput }> = [];
    for (const pass of passes) {
      const entry = this.getProgram(gl, pass.code);
      if (entry.program) compiled.push({ entry, pass });
    }
    if (compiled.length === 0) return null;

    const w = sourceCanvas.width;
    const h = sourceCanvas.height;
    this.ensureSize(gl, w, h);

    // Upload Canvas2D scratch buffer as premultiplied RGBA with top-row at t=1.
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.sourceTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 1);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, sourceCanvas);

    const { uvToStage, stageToUv } = computeStageUvMatrices(
      ctx.view,
      w,
      h,
      ctx.stageWidth,
      ctx.stageHeight,
    );

    gl.bindVertexArray(this.vao);
    gl.viewport(0, 0, w, h);

    let inputTex: WebGLTexture | null = this.sourceTex;

    for (let i = 0; i < compiled.length; i++) {
      const { entry, pass } = compiled[i]!;
      const isLast = i === compiled.length - 1;
      const targetFbo = isLast ? null : this.fbos[i % 2];

      gl.bindFramebuffer(gl.FRAMEBUFFER, targetFbo);
      gl.useProgram(entry.program);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, inputTex);

      const u = entry.uniforms;
      const texLoc = u.get("u_tex");
      if (texLoc) gl.uniform1i(texLoc, 0);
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
        inputTex = this.fboTex[i % 2];
      }
    }

    gl.bindVertexArray(null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return this.canvas;
  }
}
