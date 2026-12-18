import { dlopen, ptr } from "bun:ffi";
import { existsSync, readFileSync } from "@super-agent-tv/file";
import { join, resolve } from "node:path";

function createLogoBitmapPlayer(logoPath: string, width: number, height: number, pixels: Uint8Array) {
  const raw = readFileSync(logoPath);
  if (raw.byteLength < 8) throw new Error("启动图标数据无效");
  const header = new DataView(raw.buffer, raw.byteOffset, 8);
  const srcWidth = header.getUint32(0, true);
  const srcHeight = header.getUint32(4, true);
  if (!srcWidth || !srcHeight || raw.byteLength !== 8 + srcWidth * srcHeight * 4) throw new Error("启动图标尺寸不匹配");
  const source = new Uint8Array(raw.buffer, raw.byteOffset + 8, srcWidth * srcHeight * 4);
  let readyAt = Infinity;
  let isClosed = false;
  const readyDuration = 320;
  const baseSize = Math.round(Math.min(width, height) * 0.78);

  function draw(elapsedMs: number) {
    if (isClosed) throw new Error("启动动画已关闭");
    pixels.fill(0);
    const readyElapsed = elapsedMs - readyAt;
    let scaleFactor: number;
    let opacity: number;
    if (readyElapsed < 0) {
      const phase = (elapsedMs % 1600) / 1600;
      const wave = 0.5 - 0.5 * Math.cos(phase * Math.PI * 2);
      scaleFactor = 0.94 + 0.06 * wave;
      opacity = 0.84 + 0.16 * wave;
    } else {
      const progress = Math.min(1, readyElapsed / readyDuration);
      scaleFactor = 1 + 0.06 * progress;
      opacity = 1 - progress;
    }
    if (opacity > 0.002) {
      const drawSize = Math.max(1, Math.round(baseSize * scaleFactor));
      const offsetX = Math.round((width - drawSize) / 2);
      const offsetY = Math.round((height - drawSize) / 2);
      const minX = Math.max(0, offsetX);
      const maxX = Math.min(width, offsetX + drawSize);
      const minY = Math.max(0, offsetY);
      const maxY = Math.min(height, offsetY + drawSize);
      const scaleX = (srcWidth - 1) / Math.max(1, drawSize - 1);
      const scaleY = (srcHeight - 1) / Math.max(1, drawSize - 1);
      for (let y = minY; y < maxY; y++) {
        const sy = (y - offsetY) * scaleY;
        const y0 = Math.floor(sy);
        const y1 = Math.min(srcHeight - 1, y0 + 1);
        const fy = sy - y0;
        const row0 = y0 * srcWidth;
        const row1 = y1 * srcWidth;
        const dstRow = y * width;
        for (let x = minX; x < maxX; x++) {
          const sx = (x - offsetX) * scaleX;
          const x0 = Math.floor(sx);
          const x1 = Math.min(srcWidth - 1, x0 + 1);
          const fx = sx - x0;
          const w00 = (1 - fx) * (1 - fy);
          const w10 = fx * (1 - fy);
          const w01 = (1 - fx) * fy;
          const w11 = fx * fy;
          const i00 = (row0 + x0) * 4;
          const i10 = (row0 + x1) * 4;
          const i01 = (row1 + x0) * 4;
          const i11 = (row1 + x1) * 4;
          const dst = (dstRow + x) * 4;
          pixels[dst + 0] = Math.round((source[i00 + 0]! * w00 + source[i10 + 0]! * w10 + source[i01 + 0]! * w01 + source[i11 + 0]! * w11) * opacity);
          pixels[dst + 1] = Math.round((source[i00 + 1]! * w00 + source[i10 + 1]! * w10 + source[i01 + 1]! * w01 + source[i11 + 1]! * w11) * opacity);
          pixels[dst + 2] = Math.round((source[i00 + 2]! * w00 + source[i10 + 2]! * w10 + source[i01 + 2]! * w01 + source[i11 + 2]! * w11) * opacity);
          pixels[dst + 3] = Math.round((source[i00 + 3]! * w00 + source[i10 + 3]! * w10 + source[i01 + 3]! * w01 + source[i11 + 3]! * w11) * opacity);
        }
      }
    }
    return readyElapsed >= readyDuration;
  }

  return {
    pixels,
    draw,
    finish(elapsedMs: number) {
      if (!isClosed && readyAt === Infinity) readyAt = elapsedMs;
    },
    close() {
      isClosed = true;
    },
  };
}

export function createSplashPlayer(assetDir: string, width: number, height: number, pixels: Uint8Array) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 4096 || height > 4096) throw new Error("启动画面尺寸无效");
  if (pixels.byteLength !== width * height * 4) throw new Error("启动画布尺寸不匹配");
  // ACT: 优先渲染预解码的 Super-Agent-TV 全彩透明图标，不依赖纯矢量 Lottie 显示旧品牌图案。
  const logoBitmapPath = join(assetDir, "startupLogo.bgra");
  if (existsSync(logoBitmapPath)) return createLogoBitmapPlayer(logoBitmapPath, width, height, pixels);
  const libraryPath = process.platform === "win32" && process.arch === "x64" ? "windowsX64/thorvg.dll"
    : process.platform === "darwin" && process.arch === "x64" ? "macX64/libthorvg.dylib"
    : process.platform === "darwin" && process.arch === "arm64" ? "macArm64/libthorvg.dylib" : undefined;
  if (!libraryPath) throw new Error(`当前平台不支持原生启动动画：${process.platform}/${process.arch}`);
  const library = dlopen(resolve(assetDir, libraryPath), {
    tvg_engine_init: { args: ["u32"], returns: "i32" },
    tvg_engine_term: { args: [], returns: "i32" },
    tvg_animation_new: { args: [], returns: "ptr" },
    tvg_animation_get_picture: { args: ["ptr"], returns: "ptr" },
    tvg_animation_get_total_frame: { args: ["ptr", "ptr"], returns: "i32" },
    tvg_animation_get_duration: { args: ["ptr", "ptr"], returns: "i32" },
    tvg_animation_set_frame: { args: ["ptr", "f32"], returns: "i32" },
    tvg_animation_del: { args: ["ptr"], returns: "i32" },
    tvg_picture_load_data: { args: ["ptr", "ptr", "u32", "ptr", "ptr", "bool"], returns: "i32" },
    tvg_picture_set_size: { args: ["ptr", "f32", "f32"], returns: "i32" },
    tvg_swcanvas_create: { args: ["i32"], returns: "ptr" },
    tvg_swcanvas_set_target: { args: ["ptr", "ptr", "u32", "u32", "u32", "i32"], returns: "i32" },
    tvg_canvas_add: { args: ["ptr", "ptr"], returns: "i32" },
    tvg_canvas_update: { args: ["ptr"], returns: "i32" },
    tvg_canvas_draw: { args: ["ptr", "bool"], returns: "i32" },
    tvg_canvas_sync: { args: ["ptr"], returns: "i32" },
    tvg_canvas_destroy: { args: ["ptr"], returns: "i32" },
  });
  const tvg = library.symbols;
  const disposals: (() => void)[] = [() => library.close()];
  let isClosed = false;

  function check(status: number) {
    if (status) throw new Error(`Lottie 启动动画播放失败：${status}`);
  }
  function close() {
    if (isClosed) return;
    isClosed = true;
    for (const dispose of disposals.reverse()) dispose();
  }

  try {
    check(tvg.tvg_engine_init(0));
    disposals.push(() => { tvg.tvg_engine_term(); });
    const animation = tvg.tvg_animation_new();
    if (!animation) throw new Error("无法创建 Lottie 动画");
    disposals.push(() => { tvg.tvg_animation_del(animation); });
    const picture = tvg.tvg_animation_get_picture(animation);
    const data = readFileSync(join(assetDir, "startup.json"));
    if (!data.length) throw new Error("启动动画文件为空");
    check(tvg.tvg_picture_load_data(picture, ptr(data), data.length, ptr(Buffer.from("lot\0")), null, true));
    check(tvg.tvg_picture_set_size(picture, width, height));
    const total = new Float32Array(1), duration = new Float32Array(1);
    check(tvg.tvg_animation_get_total_frame(animation, ptr(total)));
    check(tvg.tvg_animation_get_duration(animation, ptr(duration)));
    if (!Number.isFinite(total[0]) || total[0]! <= 0 || !Number.isFinite(duration[0]) || duration[0]! <= 0) throw new Error("启动动画帧数或时长无效");
    const definition = JSON.parse(data.toString()) as { fr: number; markers?: { cm: string; tm: number; dr: number }[] };
    if (!Number.isFinite(definition.fr) || definition.fr <= 0) throw new Error("启动动画帧率无效");
    function getSegment(name: string) {
      const segment = definition.markers?.find((marker) => marker.cm === name);
      if (!segment || !Number.isFinite(segment.tm) || !Number.isFinite(segment.dr) || segment.tm < 0 || segment.dr <= 0 || segment.tm + segment.dr > total[0]!) throw new Error(`启动动画缺少有效的 ${name} 阶段`);
      return segment;
    }
    const loading = getSegment("loading"), ready = getSegment("ready");
    const frameDelay = 1000 / definition.fr;
    const loopDuration = loading.dr * frameDelay;
    // ACT: 页面已就绪时保留完整收尾帧，但最多播放 600ms，避免额外等待原动画的 2.2 秒。
    const readyDuration = Math.min(ready.dr * frameDelay, 600);
    const readyFrameDelay = readyDuration / ready.dr;
    let readyAt = Infinity;
    const canvas = tvg.tvg_swcanvas_create(1);
    if (!canvas) throw new Error("无法创建 Lottie 画布");
    disposals.push(() => { tvg.tvg_canvas_destroy(canvas); });
    // ARGB8888 在小端平台内存中为预乘 BGRA；stride 单位是像素。
    check(tvg.tvg_swcanvas_set_target(canvas, ptr(pixels), width, width, height, 1));
    check(tvg.tvg_canvas_add(canvas, picture));

    // ACT: 播放时间仅由平台层的 performance.now() 差值传入。
    function draw(elapsedMs: number) {
      if (isClosed) throw new Error("启动动画已关闭");
      const readyElapsed = elapsedMs - readyAt;
      const frameIndex = readyElapsed < 0
        ? loading.tm + elapsedMs % loopDuration / frameDelay
        : Math.min(ready.tm + readyElapsed / readyFrameDelay, ready.tm + ready.dr - 1);
      const status = tvg.tvg_animation_set_frame(animation, frameIndex);
      if (status !== 2) check(status); // 同帧或差值不足 0.001 时返回 InsufficientCondition。
      check(tvg.tvg_canvas_update(canvas));
      check(tvg.tvg_canvas_draw(canvas, true));
      check(tvg.tvg_canvas_sync(canvas));
      return readyElapsed >= readyDuration;
    }
    return {
      pixels, // 保持调用方画布的引用，直到播放器释放原生画布。
      draw,
      finish(elapsedMs: number) {
        if (isClosed) return;
        // 与原 loading 页一致：就绪后立即停止描边并填充，重复通知不重播。
        if (readyAt === Infinity) readyAt = elapsedMs;
      },
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
