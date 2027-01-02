// 画幅、时长与分辨率的默认值与智能跟随规则。
// 参考图存在时按参考图比例选择最接近的模型比例；没有参考图时统一使用 16:9。

export const defaultMediaRatio = "16:9";
export const defaultVideoDuration = 5;
export const defaultVideoResolution = "720P";
export const defaultImageSize = "1K";

export type AspectSource = { url: string; mimeType: string };

/** 读取图片或视频的宽高比；失败时返回 undefined，调用方保持当前设置。 */
export function readMediaAspect(source: AspectSource, signal?: AbortSignal): Promise<number | undefined> {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve(undefined);
    const url = source.url;
    if (!url) return resolve(undefined);
    const finish = (aspect?: number) => {
      signal?.removeEventListener("abort", abort);
      element.remove();
      resolve(aspect && Number.isFinite(aspect) && aspect > 0 ? aspect : undefined);
    };
    const abort = () => finish();
    signal?.addEventListener("abort", abort, { once: true });
    const isVideo = source.mimeType.startsWith("video/");
    const element = document.createElement(isVideo ? "video" : "img");
    if (isVideo) (element as HTMLVideoElement).preload = "metadata";
    element.crossOrigin = "anonymous";
    element.addEventListener(isVideo ? "loadedmetadata" : "load", () => {
      const width = isVideo ? (element as HTMLVideoElement).videoWidth : (element as HTMLImageElement).naturalWidth;
      const height = isVideo ? (element as HTMLVideoElement).videoHeight : (element as HTMLImageElement).naturalHeight;
      finish(width && height ? width / height : undefined);
    }, { once: true });
    element.addEventListener("error", () => finish(), { once: true });
    (element as HTMLImageElement).src = url;
  });
}

/** 在模型支持的比例里挑选与目标宽高比最接近的一项。 */
export function closestRatio(aspect: number | undefined, ratios: readonly string[]) {
  if (!aspect || !Number.isFinite(aspect) || aspect <= 0 || !ratios.length) return undefined;
  const distance = (ratio: string) => {
    const [width, height] = ratio.split(":").map(Number);
    if (!width || !height) return Infinity;
    return Math.abs(Math.log(width / height / aspect));
  };
  return ratios.filter(ratio => Number.isFinite(distance(ratio))).sort((left, right) => distance(left) - distance(right))[0];
}

/** 参考图优先，其次模型支持的 16:9，最后取第一个可用比例。 */
export function pickRatio(aspect: number | undefined, ratios: readonly string[], current?: string) {
  const matched = closestRatio(aspect, ratios);
  if (matched) return matched;
  if (current && ratios.includes(current)) return current;
  return ratios.includes(defaultMediaRatio) ? defaultMediaRatio : ratios[0] ?? defaultMediaRatio;
}

/** 在可选时长里取不小于 5 秒的最小值，没有 5 秒档时取最接近 5 秒的一项。 */
export function pickDuration(durations: readonly number[]) {
  if (!durations.length) return defaultVideoDuration;
  if (durations.includes(defaultVideoDuration)) return defaultVideoDuration;
  const longer = durations.filter(duration => duration >= defaultVideoDuration).sort((left, right) => left - right)[0];
  if (longer !== undefined) return longer;
  return [...durations].sort((left, right) => Math.abs(left - defaultVideoDuration) - Math.abs(right - defaultVideoDuration))[0]!;
}

/** 分辨率优先 720P，其次同档位的 720p/HD；百万像素档位（0.1MP–1MP）优先取最接近 720P 的 0.9MP，最后取最小的可用档位。 */
export function pickResolution(resolutions: readonly string[]) {
  if (!resolutions.length) return defaultVideoResolution;
  const exact = resolutions.find(item => item.toUpperCase() === defaultVideoResolution);
  if (exact) return exact;
  const numeric = resolutions
    .map(item => ({ item, value: Number.parseFloat(item) }))
    .filter(entry => Number.isFinite(entry.value))
    .sort((left, right) => left.value - right.value);
  if (numeric[0] && /mp$/i.test(numeric[0].item)) {
    // 百万像素档位：默认 0.9MP（≈ 720P），没有则取最接近的一项。
    const target = numeric.find(entry => entry.value === 0.9);
    if (target) return target.item;
    return [...numeric].sort((left, right) => Math.abs(left.value - 0.9) - Math.abs(right.value - 0.9))[0]!.item;
  }
  return (numeric.find(entry => entry.value >= 720) ?? numeric[0])?.item ?? resolutions[0]!;
}

/** 图片分辨率优先 1K，其次最接近 1K 的档位。 */
export function pickImageSize(sizes: readonly string[]) {
  if (!sizes.length) return defaultImageSize;
  const exact = sizes.find(item => item.toUpperCase() === defaultImageSize);
  if (exact) return exact;
  const numeric = sizes
    .map(item => ({ item, value: Number.parseFloat(item) }))
    .filter(entry => Number.isFinite(entry.value))
    .sort((left, right) => left.value - right.value);
  return numeric[0]?.item ?? sizes[0]!;
}
