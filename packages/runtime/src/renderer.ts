import { packColor, parseColor } from './math.js';

/**
 * WebGL2 sprite batcher. Every sprite and box becomes one textured quad in a
 * single vertex buffer; quads sharing a texture are drawn in one call. A scene
 * of thousands of sprites from a few sheets costs a handful of draw calls.
 *
 * Pixel-art mode draws the game at its logical resolution into an offscreen
 * framebuffer, then scales that up by a whole number with nearest-neighbour
 * sampling, so pixels stay square and crisp at any window size.
 */

const MAX_QUADS = 16_000; // 64k vertices: the most a Uint16 index buffer can address
const FLOATS_PER_VERTEX = 5; // x, y, u, v, packed colour
const BYTES_PER_VERTEX = FLOATS_PER_VERTEX * 4;

const VERT = `#version 300 es
in vec2 aPos;
in vec2 aUv;
in vec4 aColor;
uniform vec4 uView; // scale.xy, offset.zw: world → clip space
out vec2 vUv;
out vec4 vColor;
void main() {
  gl_Position = vec4(aPos * uView.xy + uView.zw, 0.0, 1.0);
  vUv = aUv;
  vColor = aColor;
}`;

const FRAG = `#version 300 es
precision mediump float;
in vec2 vUv;
in vec4 vColor;
uniform sampler2D uTex;
out vec4 outColor;
void main() {
  outColor = texture(uTex, vUv) * vColor;
}`;

export class Texture {
  constructor(
    readonly gl: WebGL2RenderingContext,
    readonly handle: WebGLTexture,
    readonly width: number,
    readonly height: number,
  ) {}
  dispose() {
    this.gl.deleteTexture(this.handle);
  }
}

export interface Viewport {
  /** Region of the canvas (device pixels) the game occupies. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Device pixels per game pixel. */
  scale: number;
}

export interface RenderStats {
  quads: number;
  drawCalls: number;
}

export class Renderer {
  readonly gl: WebGL2RenderingContext;
  readonly white: Texture;
  readonly stats: RenderStats = { quads: 0, drawCalls: 0 };
  viewport: Viewport = { x: 0, y: 0, width: 1, height: 1, scale: 1 };

  private program: WebGLProgram;
  private uView: WebGLUniformLocation;
  private vao: WebGLVertexArrayObject;
  private vbo: WebGLBuffer;
  private data = new ArrayBuffer(MAX_QUADS * 4 * BYTES_PER_VERTEX);
  private f32 = new Float32Array(this.data);
  private u32 = new Uint32Array(this.data);
  private count = 0;
  private texture: Texture | null = null;
  private pixelArt: boolean;
  private fbo: WebGLFramebuffer | null = null;
  private fboTex: Texture | null = null;
  private filter: number;

  /** Logical size of the view in world units (the game's resolution, or the editor's visible area). */
  resolution: { width: number; height: number };

  constructor(
    readonly canvas: HTMLCanvasElement | OffscreenCanvas,
    resolution: { width: number; height: number },
    opts: {
      pixelArt: boolean;
      /** Render at `resolution` into an offscreen buffer, then scale up. Defaults to `pixelArt`. */
      offscreen?: boolean;
    },
  ) {
    this.resolution = { ...resolution };
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      premultipliedAlpha: true,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    }) as WebGL2RenderingContext | null;
    if (!gl) throw new Error('WebGL2 is not available on this device.');
    this.gl = gl;
    this.pixelArt = opts.pixelArt;
    this.filter = opts.pixelArt ? gl.NEAREST : gl.LINEAR;

    this.program = link(gl, VERT, FRAG);
    this.uView = gl.getUniformLocation(this.program, 'uView')!;
    gl.useProgram(this.program);
    gl.uniform1i(gl.getUniformLocation(this.program, 'uTex'), 0);

    this.vao = gl.createVertexArray()!;
    gl.bindVertexArray(this.vao);
    this.vbo = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.data.byteLength, gl.DYNAMIC_DRAW);
    const loc = (n: string) => gl.getAttribLocation(this.program, n);
    gl.enableVertexAttribArray(loc('aPos'));
    gl.vertexAttribPointer(loc('aPos'), 2, gl.FLOAT, false, BYTES_PER_VERTEX, 0);
    gl.enableVertexAttribArray(loc('aUv'));
    gl.vertexAttribPointer(loc('aUv'), 2, gl.FLOAT, false, BYTES_PER_VERTEX, 8);
    gl.enableVertexAttribArray(loc('aColor'));
    gl.vertexAttribPointer(loc('aColor'), 4, gl.UNSIGNED_BYTE, true, BYTES_PER_VERTEX, 16);

    const indices = new Uint16Array(MAX_QUADS * 6);
    for (let q = 0, v = 0; q < indices.length; q += 6, v += 4) {
      indices.set([v, v + 1, v + 2, v + 2, v + 1, v + 3], q);
    }
    const ibo = gl.createBuffer()!;
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); // premultiplied alpha
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);

    this.white = this.createTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    if (opts.offscreen ?? this.pixelArt) this.createFramebuffer();
  }

  /** Upload an image (or raw RGBA pixels) as a texture. */
  createTexture(source: TexImageSource | Uint8Array, width?: number, height?: number): Texture {
    const gl = this.gl;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, this.filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, this.filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    let w: number;
    let h: number;
    if (source instanceof Uint8Array) {
      w = width!;
      h = height!;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, source);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      const s = source as { width: number; height: number; naturalWidth?: number; naturalHeight?: number };
      w = s.naturalWidth || s.width;
      h = s.naturalHeight || s.height;
    }
    this.texture = null; // binding changed
    return new Texture(gl, tex, w, h);
  }

  /** Change the logical view size (the editor does this when its panel resizes or zooms). */
  setResolution(width: number, height: number) {
    width = Math.max(1, Math.round(width));
    height = Math.max(1, Math.round(height));
    if (width === this.resolution.width && height === this.resolution.height) return;
    this.resolution = { width, height };
    if (this.fbo) {
      this.gl.deleteFramebuffer(this.fbo);
      this.fboTex?.dispose();
      this.createFramebuffer();
    }
  }

  private createFramebuffer() {
    const gl = this.gl;
    const { width, height } = this.resolution;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.fbo = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.fboTex = new Texture(gl, tex, width, height);
  }

  /**
   * Fit the game into a canvas of the given device-pixel size, letterboxed and
   * centred. Pixel art gets whole-number scaling when the canvas is big enough.
   */
  resize(canvasWidth: number, canvasHeight: number) {
    const { width, height } = this.resolution;
    this.canvas.width = Math.max(1, Math.floor(canvasWidth));
    this.canvas.height = Math.max(1, Math.floor(canvasHeight));
    let scale = Math.min(this.canvas.width / width, this.canvas.height / height);
    if (this.pixelArt && scale >= 1) scale = Math.floor(scale);
    const w = Math.round(width * scale);
    const h = Math.round(height * scale);
    this.viewport = {
      x: Math.floor((this.canvas.width - w) / 2),
      y: Math.floor((this.canvas.height - h) / 2),
      width: w,
      height: h,
      scale,
    };
  }

  /** Start a frame: clear letterbox and scene background, set the camera. */
  begin(letterbox: string, background: string, cameraX = 0, cameraY = 0, zoom = 1) {
    const gl = this.gl;
    this.stats.quads = 0;
    this.stats.drawCalls = 0;
    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    const [lr, lg, lb] = parseColor(letterbox);
    gl.clearColor(lr, lg, lb, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    const { width, height } = this.resolution;
    const [br, bg, bb] = parseColor(background);
    if (this.fbo) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
      gl.viewport(0, 0, width, height);
    } else {
      const v = this.viewport;
      gl.viewport(v.x, this.canvas.height - v.y - v.height, v.width, v.height);
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(v.x, this.canvas.height - v.y - v.height, v.width, v.height);
    }
    gl.clearColor(br, bg, bb, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.disable(gl.SCISSOR_TEST);

    this.setCamera(cameraX, cameraY, zoom);
  }

  /**
   * Change the camera mid-frame (e.g. per layer for parallax). Flushes queued sprites first.
   * `zoom` > 1 magnifies: the view then shows resolution / zoom world units.
   */
  setCamera(cameraX: number, cameraY: number, zoom = 1) {
    this.flush();
    const { width, height } = this.resolution;
    // World (y down, origin top-left of the camera) → clip space (y up, -1..1).
    const sx = (2 * zoom) / width;
    const sy = (-2 * zoom) / height;
    this.gl.uniform4f(this.uView, sx, sy, -1 - cameraX * sx, 1 - cameraY * sy);
  }

  /**
   * Queue one quad. (x, y) is the pivot; ox/oy is the pivot inside the quad
   * as a fraction of its size; angle in radians; colour is packed premultiplied.
   */
  quad(
    tex: Texture,
    x: number,
    y: number,
    w: number,
    h: number,
    ox: number,
    oy: number,
    angle: number,
    u0: number,
    v0: number,
    u1: number,
    v1: number,
    color: number,
  ) {
    if (this.texture !== tex) {
      this.flush();
      this.texture = tex;
    } else if (this.count >= MAX_QUADS) {
      this.flush();
    }
    const x0 = -ox * w;
    const y0 = -oy * h;
    const x1 = x0 + w;
    const y1 = y0 + h;
    const f = this.f32;
    const u = this.u32;
    let i = this.count * 4 * FLOATS_PER_VERTEX;
    if (angle === 0) {
      const ax = x + x0, bx = x + x1, ay = y + y0, by = y + y1;
      f[i] = ax; f[i + 1] = ay; f[i + 2] = u0; f[i + 3] = v0; u[i + 4] = color; i += 5;
      f[i] = bx; f[i + 1] = ay; f[i + 2] = u1; f[i + 3] = v0; u[i + 4] = color; i += 5;
      f[i] = ax; f[i + 1] = by; f[i + 2] = u0; f[i + 3] = v1; u[i + 4] = color; i += 5;
      f[i] = bx; f[i + 1] = by; f[i + 2] = u1; f[i + 3] = v1; u[i + 4] = color;
    } else {
      const c = Math.cos(angle);
      const s = Math.sin(angle);
      f[i] = x + x0 * c - y0 * s; f[i + 1] = y + x0 * s + y0 * c; f[i + 2] = u0; f[i + 3] = v0; u[i + 4] = color; i += 5;
      f[i] = x + x1 * c - y0 * s; f[i + 1] = y + x1 * s + y0 * c; f[i + 2] = u1; f[i + 3] = v0; u[i + 4] = color; i += 5;
      f[i] = x + x0 * c - y1 * s; f[i + 1] = y + x0 * s + y1 * c; f[i + 2] = u0; f[i + 3] = v1; u[i + 4] = color; i += 5;
      f[i] = x + x1 * c - y1 * s; f[i + 1] = y + x1 * s + y1 * c; f[i + 2] = u1; f[i + 3] = v1; u[i + 4] = color;
    }
    this.count++;
    this.stats.quads++;
  }

  /** Draw whatever is queued. */
  flush() {
    if (this.count === 0 || !this.texture) return;
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.f32, 0, this.count * 4 * FLOATS_PER_VERTEX);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texture.handle);
    gl.drawElements(gl.TRIANGLES, this.count * 6, gl.UNSIGNED_SHORT, 0);
    this.stats.drawCalls++;
    this.count = 0;
  }

  /** Finish the frame; in pixel-art mode, scale the offscreen image onto the canvas. */
  end() {
    this.flush();
    if (!this.fbo || !this.fboTex) return;
    const gl = this.gl;
    const { width, height } = this.resolution;
    const v = this.viewport;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(v.x, this.canvas.height - v.y - v.height, v.width, v.height);
    gl.uniform4f(this.uView, 2 / width, -2 / height, -1, 1);
    // Framebuffer textures are stored bottom-up, so flip v.
    this.quad(this.fboTex, 0, 0, width, height, 0, 0, 0, 0, 1, 1, 0, packColor(1, 1, 1, 1));
    this.flush();
    this.stats.quads--; // the blit isn't a game sprite
    this.stats.drawCalls--;
    this.texture = null;
  }

  dispose() {
    const gl = this.gl;
    gl.deleteBuffer(this.vbo);
    gl.deleteVertexArray(this.vao);
    gl.deleteProgram(this.program);
    this.white.dispose();
    this.fboTex?.dispose();
    if (this.fbo) gl.deleteFramebuffer(this.fbo);
  }
}

function link(gl: WebGL2RenderingContext, vs: string, fs: string): WebGLProgram {
  const compile = (type: number, src: string) => {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`Shader error: ${gl.getShaderInfoLog(s)}`);
    return s;
  };
  const p = gl.createProgram()!;
  gl.attachShader(p, compile(gl.VERTEX_SHADER, vs));
  gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`Shader link error: ${gl.getProgramInfoLog(p)}`);
  return p;
}
