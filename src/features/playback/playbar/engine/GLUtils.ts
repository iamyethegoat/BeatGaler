/* eslint-disable @typescript-eslint/no-explicit-any */
// 基础类型定义
type GL = WebGL2RenderingContext;

interface ShaderSource {
  vertex: string;
  fragment: string;
}

interface AttributeInfo {
  location: number;
  size: number;
  type: number;
}

interface UniformInfo {
  location: WebGLUniformLocation;
  type: number;
  value: any;
  isArray: false | {
    size: number;
  };
}

interface RenderPassConfig {
  name: string;
  shader: ShaderSource;
  inputs?: { [uniformName: string]: string };
  outputToScreen?: boolean;
  // Optional intermediate texture scale; output optics remain full size.
  resolutionScale?: number;
}

// Compiling and linking only queue work for the GPU process: what holds the page is the first read of a result (a compile or
// link status, the active uniforms). So every program is started first and read only once the driver has finished it.
interface PendingProgram { program: WebGLProgram; shaders: WebGLShader[] }

function startProgram(gl: GL, source: ShaderSource): PendingProgram {
  const program = gl.createProgram();
  if (!program) throw new Error("Failed to create program");
  const pending: PendingProgram = { program, shaders: [] };
  for (const [type, text] of [[gl.VERTEX_SHADER, source.vertex], [gl.FRAGMENT_SHADER, source.fragment]] as const) {
    const shader = gl.createShader(type);
    if (!shader) { discardProgram(gl, pending); throw new Error("Failed to create shader"); }
    pending.shaders.push(shader);
    gl.shaderSource(shader, text);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  return pending;
}

function finishProgram(gl: GL, pending: PendingProgram): WebGLProgram {
  const { program, shaders } = pending;
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const failed = shaders.find((shader) => !gl.getShaderParameter(shader, gl.COMPILE_STATUS));
    const info = failed ? `Shader compile error: ${gl.getShaderInfoLog(failed)}` : `Program link error: ${gl.getProgramInfoLog(program)}`;
    discardProgram(gl, pending);
    throw new Error(info);
  }
  shaders.forEach((shader) => gl.deleteShader(shader));
  return program;
}

function discardProgram(gl: GL, { program, shaders }: PendingProgram): void {
  shaders.forEach((shader) => gl.deleteShader(shader));
  gl.deleteProgram(program);
}

// 着色器程序类
export class ShaderProgram {
  private gl: GL;
  private program: WebGLProgram;
  private uniforms: Map<string, UniformInfo> = new Map();
  private attributes: Map<string, AttributeInfo> = new Map();

  /** `program` is already linked (finishProgram). */
  constructor(gl: GL, program: WebGLProgram) {
    this.gl = gl;
    this.program = program;
    this.detectAttributes();
    this.detectUniforms();
  }

  private detectAttributes(): void {
    const gl = this.gl;
    const numAttributes = gl.getProgramParameter(
      this.program,
      gl.ACTIVE_ATTRIBUTES
    );

    for (let i = 0; i < numAttributes; i++) {
      const info = gl.getActiveAttrib(this.program, i);
      if (!info) continue;



      const location = gl.getAttribLocation(this.program, info.name);
      this.attributes.set(info.name, {
        location,
        size: info.size,
        type: info.type,
      });
    }
  }

  private detectUniforms(): void {
    const gl = this.gl;
    const numUniforms = gl.getProgramParameter(
      this.program,
      gl.ACTIVE_UNIFORMS
    );

    for (let i = 0; i < numUniforms; i++) {
      const info = gl.getActiveUniform(this.program, i);
      if (!info) continue;

      const location = gl.getUniformLocation(this.program, info.name);
      if (!location) continue;

      const originalName = info.name;
      const arrayRegex = /\[\d+\]$/;

      if (arrayRegex.test(originalName)) {
        const baseName = originalName.replace(arrayRegex, '');
        this.uniforms.set(baseName, {
          location,
          type: info.type,
          value: null,
          isArray: {
            size: info.size
          }
        })
      } else {
        this.uniforms.set(info.name, {
          location,
          type: info.type,
          value: null,
          isArray: false
        });
      }
    }
  }

  public use(): void {
    this.gl.useProgram(this.program);
  }

  public setUniform(name: string, value: any): void {
    const gl = this.gl;
    const uniformInfo = this.uniforms.get(name);
    if (!uniformInfo) return;

    const location = uniformInfo.location;

    if (uniformInfo.isArray && Array.isArray(value)) {
      switch (uniformInfo.type) {
        case gl.FLOAT:
          gl.uniform1fv(uniformInfo.location, value);
          break;
        case gl.FLOAT_VEC2:
          gl.uniform2fv(uniformInfo.location, value);
          break;
        case gl.FLOAT_VEC3:
          gl.uniform3fv(uniformInfo.location, value);
          break;
        case gl.FLOAT_VEC4:
          gl.uniform4fv(uniformInfo.location, value);
          break;
        // 添加其他类型的处理...
      }
    } else {
      switch (uniformInfo.type) {
        case gl.FLOAT:
          gl.uniform1f(location, value);
          break;
        case gl.FLOAT_VEC2:
          gl.uniform2fv(location, value);
          break;
        case gl.FLOAT_VEC3:
          gl.uniform3fv(location, value);
          break;
        case gl.FLOAT_VEC4:
          gl.uniform4fv(location, value);
          break;
        case gl.INT:
          gl.uniform1i(location, value);
          break;
        case gl.SAMPLER_2D:
          gl.uniform1i(location, value);
          break;
        case gl.FLOAT_MAT3:
          gl.uniformMatrix3fv(location, false, value);
          break;
        case gl.FLOAT_MAT4:
          gl.uniformMatrix4fv(location, false, value);
          break;
        // case gl.ARRAY
      }
    }
  }

  public getAttributeLocation(name: string): number {
    const attribute = this.attributes.get(name);
    return attribute ? attribute.location : -1;
  }

  public dispose(): void {
    const gl = this.gl;

    // 删除着色器程序
    if (this.program) {
      // 获取附加的着色器
      const shaders = gl.getAttachedShaders(this.program);

      // 删除每个着色器
      if (shaders) {
        shaders.forEach(shader => {
          gl.deleteShader(shader);
        });
      }

      // 删除程序
      gl.deleteProgram(this.program);
    }

    // 清理映射
    this.uniforms.clear();
    this.attributes.clear();
  }
}

// 帧缓冲区类
export class FrameBuffer {
  private gl: GL;
  private fbo: WebGLFramebuffer;
  private texture: WebGLTexture;
  private depthTexture: WebGLTexture;
  private width: number;
  private height: number;

  constructor(gl: GL, width: number, height: number) {
    this.gl = gl;
    this.width = width;
    this.height = height;

    // 创建FBO和附件
    const { fbo, texture, depthTexture } = this.createFramebuffer();
    this.fbo = fbo;
    this.texture = texture;
    this.depthTexture = depthTexture;
  }

  private createFramebuffer() {
    const gl = this.gl;

    // 创建并绑定FBO
    const fbo = gl.createFramebuffer();
    if (!fbo) throw new Error("Failed to create framebuffer");
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);

    // 创建颜色附件
    const texture = gl.createTexture();
    if (!texture) throw new Error("Failed to create texture");
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA16F,
      this.width,
      this.height,
      0,
      gl.RGBA,
      gl.FLOAT,
      null
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_2D,
      texture,
      0
    );

    // 创建深度附件
    const depthTexture = gl.createTexture();
    if (!depthTexture) throw new Error("Failed to create depth texture");
    gl.bindTexture(gl.TEXTURE_2D, depthTexture);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.DEPTH_COMPONENT24,
      this.width,
      this.height,
      0,
      gl.DEPTH_COMPONENT,
      gl.UNSIGNED_INT,
      null
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.DEPTH_ATTACHMENT,
      gl.TEXTURE_2D,
      depthTexture,
      0
    );

    // 检查FBO状态
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error(`Framebuffer is incomplete: ${status}`);
    }

    // 解绑
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);

    return { fbo, texture, depthTexture };
  }

  public bind(): void {
    this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, this.fbo);
  }

  public unbind(): void {
    this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, null);
  }

  public getTexture(): WebGLTexture {
    return this.texture;
  }

  public getDepthTexture(): WebGLTexture {
    return this.depthTexture;
  }

  public resize(width: number, height: number): void {
    this.width = width;
    this.height = height;

    // 重新创建纹理附件
    this.gl.bindTexture(this.gl.TEXTURE_2D, this.texture);
    this.gl.texImage2D(
      this.gl.TEXTURE_2D,
      0,
      this.gl.RGBA16F,
      width,
      height,
      0,
      this.gl.RGBA,
      this.gl.FLOAT,
      null
    );

    this.gl.bindTexture(this.gl.TEXTURE_2D, this.depthTexture);
    this.gl.texImage2D(
      this.gl.TEXTURE_2D,
      0,
      this.gl.DEPTH_COMPONENT24,
      width,
      height,
      0,
      this.gl.DEPTH_COMPONENT,
      this.gl.UNSIGNED_INT,
      null
    );

    this.gl.bindTexture(this.gl.TEXTURE_2D, null);
  }

  public dispose(): void {
    const gl = this.gl;
    gl.deleteFramebuffer(this.fbo);
    gl.deleteTexture(this.texture);
    gl.deleteTexture(this.depthTexture);
  }
}

// 渲染通道类
export class RenderPass {
  private gl: GL;
  private program: ShaderProgram;
  private frameBuffer: FrameBuffer | null;
  private vao: WebGLVertexArrayObject;
  private targetWidth: number;
  private targetHeight: number;
  public config: RenderPassConfig;

  constructor(
    gl: GL,
    program: ShaderProgram,
    config: RenderPassConfig
  ) {
    this.gl = gl;
    this.config = config;
    this.targetWidth = gl.canvas.width;
    this.targetHeight = gl.canvas.height;
    this.program = program;
    const outputToScreen = config.outputToScreen ?? false;
    this.frameBuffer = !outputToScreen
      ? new FrameBuffer(gl, gl.canvas.width, gl.canvas.height)
      : null;
    this.vao = this.createVAO();
    if (config.resolutionScale !== undefined) this.resize(gl.canvas.width, gl.canvas.height);
  }

  private createVAO(): WebGLVertexArrayObject {
    const gl = this.gl;

    // 创建并绑定VAO
    const vao = gl.createVertexArray();
    if (!vao) throw new Error("Failed to create VAO");
    gl.bindVertexArray(vao);

    // 创建并设置顶点缓冲区
    const buffer = gl.createBuffer();
    if (!buffer) throw new Error("Failed to create buffer");

    const vertices = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]);

    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);

    // 设置顶点属性
    const positionLoc = this.program.getAttributeLocation("a_position");
    gl.enableVertexAttribArray(positionLoc);
    gl.vertexAttribPointer(positionLoc, 2, gl.FLOAT, false, 0, 0);

    // 解绑
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);

    return vao;
  }

  public render(uniforms?: Record<string, any>): void {
    const gl = this.gl;

    // 绑定FBO
    if (this.frameBuffer) {
      this.frameBuffer.bind();
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }

    // Each pass renders at its own target size, never at the previous pass's viewport.
    gl.viewport(0, 0, this.targetWidth, this.targetHeight);
    if (this.config.resolutionScale !== undefined && uniforms) {
      uniforms = { ...uniforms, u_resolution: [this.targetWidth, this.targetHeight] };
    }

    // 使用着色器程序
    this.program.use();

    // 设置uniforms
    if (uniforms) {
      let textureCount = 0;
      Object.entries(uniforms).forEach(([name, value]) => {
        if (value instanceof WebGLTexture) {
          gl.activeTexture(gl.TEXTURE0 + textureCount);
          gl.bindTexture(gl.TEXTURE_2D, value);
          this.program.setUniform(name, textureCount); // 绑定为纹理单元编号
          textureCount += 1;
        } else {
          this.program.setUniform(name, value);
        }
      });
    }

    // 绑定VAO并绘制
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);

    // 解绑FBO
    if (this.frameBuffer) {
      this.frameBuffer.unbind();
    }
  }

  public getOutputTexture(): WebGLTexture | null {
    return this.frameBuffer ? this.frameBuffer.getTexture() : null;
  }

  public resize(width: number, height: number): void {
    const scale = this.frameBuffer ? (this.config.resolutionScale ?? 1) : 1;
    const w = Math.max(1, Math.ceil(width * scale)), h = Math.max(1, Math.ceil(height * scale));
    if (w === this.targetWidth && h === this.targetHeight) return;
    this.targetWidth = w;
    this.targetHeight = h;
    this.frameBuffer?.resize(w, h);
  }

  public dispose(): void {
    if (this.frameBuffer) {
      this.frameBuffer.dispose();
    }
    this.program.dispose();

    // 获取并删除顶点缓冲区
    const gl = this.gl;
    gl.bindVertexArray(this.vao);
    const buffer = gl.getVertexAttrib(0, gl.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.deleteBuffer(buffer);

    gl.deleteVertexArray(this.vao);
  }
}

// 多通道渲染器类
export class MultiPassRenderer {
  private gl: GL;
  private passes: Map<string, RenderPass> = new Map();
  private passesArray: RenderPass[] = [];
  private globalUniforms: Record<string, any> = {};

  private constructor(gl: GL, configs: RenderPassConfig[], programs: WebGLProgram[]) {
    this.gl = gl;
    configs.forEach((cfg, index) => {
      const pass = new RenderPass(gl, new ShaderProgram(gl, programs[index]), cfg);
      this.passes.set(cfg.name, pass);
      this.passesArray[index] = pass;
    });
  }

  /**
   * Builds the passes on the canvas's WebGL2 context without holding the page while the driver compiles them (seconds on a modest
   * GPU): every shader is queued at once and nothing reads a result before the driver reports it done. With
   * KHR_parallel_shader_compile that is asked between `wait`s; without it the results are read after one `wait`, and that read
   * blocks. A `wait` that throws abandons the build and frees what it queued.
   */
  static async create(canvas: HTMLCanvasElement, configs: RenderPassConfig[], wait: () => Promise<void>): Promise<MultiPassRenderer> {
    const gl = canvas.getContext("webgl2");
    if (!gl) throw new Error("WebGL 2 not supported");

    // 检查浮点纹理扩展
    const ext = gl.getExtension("EXT_color_buffer_float");
    if (!ext) throw new Error("EXT_color_buffer_float not supported");

    const parallel = gl.getExtension("KHR_parallel_shader_compile");
    const pending: PendingProgram[] = [];
    try {
      for (const cfg of configs) pending.push(startProgram(gl, cfg.shader));
      do await wait();
      while (parallel && !pending.every(({ program }) => gl.getProgramParameter(program, parallel.COMPLETION_STATUS_KHR)));
      return new MultiPassRenderer(gl, configs, pending.map((p) => finishProgram(gl, p)));
    } catch (error) {
      pending.forEach((p) => discardProgram(gl, p));
      throw error;
    }
  }

  public resize(width: number, height: number): void {
    this.passesArray.forEach((pass) => {
      pass.resize(width, height);
    });
  }

  /**
   * 设置全局uniform，将应用于所有渲染通道
   * @param name uniform名称
   * @param value uniform值
   */
  public setUniform(name: string, value: any): void {
    this.globalUniforms[name] = value;
  }

  /**
   * 批量设置全局uniforms
   * @param uniforms uniform对象
   */
  public setUniforms(uniforms: Record<string, any>): void {
    Object.assign(this.globalUniforms, uniforms);
  }

  /**
   * 清除特定的全局uniform
   * @param name uniform名称
   */
  public clearUniform(name: string): void {
    delete this.globalUniforms[name];
  }

  /**
   * 清除所有全局uniforms
   */
  public clearAllUniforms(): void {
    this.globalUniforms = {};
  }

  public render(passUniforms?: Record<string, any>[] | Record<string, Record<string, any>>): void {
    // const gl = this.gl;

    this.passesArray.forEach((pass, index) => {
      // 合并全局uniforms和通道特定uniforms
      const uniforms: Record<string, any> = { ...this.globalUniforms };

      // 添加通道特定的uniforms（如果有）
      if (passUniforms) {
        if (Array.isArray(passUniforms)) {
          Object.assign(uniforms, passUniforms[index]);
        } else {
          Object.assign(uniforms, passUniforms[pass.config.name] ?? null);
        }
      }

      // 添加输入纹理
      if (pass.config.inputs) {
        Object.entries(pass.config.inputs).forEach(([uniformName, fromPassName]) => {
          const fromPass = this.passes.get(fromPassName);
          uniforms[uniformName] = fromPass?.getOutputTexture();
        })
      }

      pass.render(uniforms);

      // 渲染后解绑纹理
      // if (index > 0) {
      //   gl.bindTexture(gl.TEXTURE_2D, null);
      // }
    });
  }

  /**
     * 清理所有渲染资源
     */
  public dispose(): void {
    const gl = this.gl;

    // 清理所有渲染通道
    this.passes.forEach(pass => {
      pass.dispose();
    });
    this.passes.clear();
    this.clearAllUniforms();

    // 解绑当前绑定的任何缓冲区
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }
}
