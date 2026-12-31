// 每个顶点对应一个固定网点。两次正弦扭曲让高光沿不规则的弧线汇聚、展开。
const vertexSource = `#version 300 es
uniform vec2 resolution;
uniform float pitch;
uniform float time;
uniform vec3 ink;
out vec4 tint;
out float diameter;
void main() {
  float columns = ceil(resolution.x / pitch);
  vec2 index = vec2(mod(float(gl_VertexID), columns), floor(float(gl_VertexID) / columns));
  vec2 position = (index + 0.5) * pitch;
  vec2 p = (position - 0.5 * resolution) / min(resolution.x, resolution.y);
  float u = p.x + 0.14 * sin(4.2 * p.y + 0.55 * time);
  float v = p.y + 0.15 * sin(4.6 * u - 0.72 * time) + 0.085 * cos(7.0 * u + 2.5 * p.y + 0.45 * time);
  float fold = 12.0 * v + 3.8 * u - 1.1 * time + 1.5 * sin(3.5 * u + 3.0 * v + time * 0.38);
  float sheen = 0.5 + 0.5 * cos(fold);
  float wave = 0.5 + 0.5 * sin(5.5 * u - 4.0 * v + 0.87 * time);
  float light = clamp(0.08 + 0.4 * sheen + 0.34 * pow(sheen, 5.0) + 0.22 * wave, 0.0, 1.0);
  vec3 shift = vec3(0.04, 0.0, -0.04) * sin(fold) * wave;
  tint = vec4(clamp(ink * (0.82 + 0.23 * light) + shift, 0.0, 1.0), 0.14 + 0.8 * light);
  diameter = pitch * (0.12 + 0.78 * light);
  gl_Position = vec4(position / resolution * 2.0 - 1.0, 0.0, 1.0);
  gl_PointSize = pitch + 1.0;
}`;

const fragmentSource = `#version 300 es
precision highp float;
uniform float pitch;
in vec4 tint;
in float diameter;
out vec4 color;
void main() {
  float distanceToEdge = length(gl_PointCoord - 0.5) * (pitch + 1.0) - 0.5 * diameter;
  float alpha = tint.a * (1.0 - smoothstep(-0.65, 0.65, distanceToEdge));
  color = vec4(tint.rgb * alpha, alpha);
}`;

function createShader() {
  const surface = document.createElement("canvas");
  const gl = surface.getContext("webgl2", { depth: false, antialias: false, powerPreference: "low-power" });
  const program = gl?.createProgram();
  if (!gl || !program) return;
  for (const [type, source] of [[gl.VERTEX_SHADER, vertexSource], [gl.FRAGMENT_SHADER, fragmentSource]] as const) {
    const shader = gl.createShader(type);
    if (!shader) return;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return;
  }
  gl.useProgram(program);
  // 相邻点精灵的抗锯齿边缘有重叠，透明像素不能抹掉前一个圆点。
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  const resolution = gl.getUniformLocation(program, "resolution");
  const spacing = gl.getUniformLocation(program, "pitch");
  const clock = gl.getUniformLocation(program, "time");
  const color = gl.getUniformLocation(program, "ink");
  return {
    draw(context: CanvasRenderingContext2D, pitch: number, time: number, ink: number[]) {
      if (gl.isContextLost()) return false;
      const { width, height } = context.canvas;
      // 只扩大共享缓冲，尺寸不同的节点交替绘制时不反复分配。
      if (surface.width < width) surface.width = width;
      if (surface.height < height) surface.height = height;
      gl.viewport(0, 0, width, height);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform2f(resolution, width, height);
      gl.uniform1f(spacing, pitch);
      gl.uniform1f(clock, time);
      gl.uniform3fv(color, ink);
      gl.drawArrays(gl.POINTS, 0, Math.ceil(width / pitch) * Math.ceil(height / pitch));
      context.drawImage(surface, 0, surface.height - height, width, height, 0, 0, width, height);
      return true;
    },
    dispose() {
      gl.deleteProgram(program);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    },
  };
}

// 各节点插件是独立 UMD，共用一个按需创建的上下文，避免批量生成耗尽浏览器的 WebGL 配额。
const rendererKey = Symbol.for("superAgentTv.halftoneRenderer");
type Renderer = { users: number; shader: ReturnType<typeof createShader> };
const host = globalThis as typeof globalThis & { [rendererKey]?: Renderer };

export function acquireHalftone() {
  const renderer = host[rendererKey] ??= { users: 0, shader: createShader() };
  renderer.users++;
  return {
    draw: renderer.shader?.draw ?? drawFallback,
    release() {
      if (--renderer.users) return;
      renderer.shader?.dispose();
      delete host[rendererKey];
    },
  };
}

// 无 WebGL2 时仍按规则网格绘制，按明暗分组减少填充次数。
export function drawFallback(context: CanvasRenderingContext2D, pitch: number, time: number, ink: number[]) {
  const { width, height } = context.canvas;
  const size = Math.min(width, height);
  const paths = Array.from({ length: 12 }, () => new Path2D());
  for (let y = pitch / 2; y < height + pitch / 2; y += pitch) {
    const py = (height / 2 - y) / size;
    const offset = 0.14 * Math.sin(4.2 * py + 0.55 * time);
    for (let x = pitch / 2; x < width + pitch / 2; x += pitch) {
      const u = (x - width / 2) / size + offset;
      const v = py + 0.15 * Math.sin(4.6 * u - 0.72 * time) + 0.085 * Math.cos(7 * u + 2.5 * py + 0.45 * time);
      const fold = 12 * v + 3.8 * u - 1.1 * time + 1.5 * Math.sin(3.5 * u + 3 * v + time * 0.38);
      const sheen = 0.5 + 0.5 * Math.cos(fold);
      const light = 0.19 + 0.4 * sheen + 0.34 * sheen ** 5 + 0.11 * Math.sin(5.5 * u - 4 * v + 0.87 * time);
      const radius = pitch * (0.06 + 0.39 * light);
      const path = paths[Math.min(11, Math.floor(light * 12))]!;
      path.moveTo(x + radius, y);
      path.arc(x, y, radius, 0, Math.PI * 2);
    }
  }
  paths.forEach((path, index) => {
    const level = index / 11;
    const rgb = ink.map((channel, i) => Math.round(255 * (channel * (0.82 + 0.23 * level) + (1 - i) * 0.024 * Math.sin(level * 6))));
    context.fillStyle = `rgba(${rgb.join(",")},${0.14 + level * 0.8})`;
    context.fill(path);
  });
  return true;
}
