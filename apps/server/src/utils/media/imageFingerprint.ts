// 旧回执只有 22 位全图指纹。新回执附加 32×32 网格上相邻像素的亮度差。
export const imageFingerprintPattern = /^[a-f0-9]{22}(?:[a-f0-9]{1024})?$/;

async function samplePixels(data: Uint8Array, width: number, height: number) {
  const png = await new Bun.Image(data, { maxPixels: 48_000_000 }).resize(width, height, { fit: "fill" }).png().bytes();
  const { PhotonImage } = await import("@silvia-odwyer/photon-node");
  const image = PhotonImage.new_from_byteslice(png);
  try {
    return image.get_raw_pixels();
  } finally {
    image.free();
  }
}

// 仅用于提示透明背景未生效，不改变原件，也不把采样结果当作生成失败。
export async function hasVisibleTransparency(data: Uint8Array) {
  const pixels = await samplePixels(data, 64, 64);
  for (let i = 3; i < pixels.length; i += 4) {
    if (pixels[i]! < 255) return true;
  }
  return false;
}

export async function imageFingerprint(data: Uint8Array) {
  const pixels = await samplePixels(data, 9, 8);
  const sum = [0, 0, 0];
  let previous = 0, hash = 0n;
  for (let i = 0; i < 72; i++) {
    for (let c = 0; c < 3; c++) sum[c] += pixels[i * 4 + c];
    const light = pixels[i * 4] * 3 + pixels[i * 4 + 1] * 6 + pixels[i * 4 + 2];
    if (i % 9) hash = (hash << 1n) | BigInt(previous > light);
    previous = light;
  }
  const coarse = hash.toString(16).padStart(16, "0") + Buffer.from(sum.map(value => Math.round(value / 72))).toString("hex");
  const grid = await samplePixels(data, 32, 32);
  const lightAt = (i: number) => Math.round((3 * grid[i] + 6 * grid[i + 1] + grid[i + 2]) / 10);
  const detail = Buffer.alloc(512);
  for (let i = 0; i < detail.length; i++) detail[i] = Math.round((lightAt(8 * i) - lightAt(8 * i + 4) + 255) / 2);
  return coarse + detail.toString("hex");
}

function sameDetails(left: string, right: string) {
  if (left.length === 22 || right.length === 22) return undefined;
  const a = Buffer.from(left.slice(22), "hex");
  const b = Buffer.from(right.slice(22), "hex");
  // 允许压缩引入的轻微噪声，但不能用全图均值掩盖一处明显的局部编辑。
  let total = 0;
  for (let i = 0; i < a.length; i++) {
    const change = Math.abs(a[i] - b[i]);
    if (change > 9) return false;
    total += change;
  }
  return total <= 2 * a.length;
}

function matchesReference(left: string, right: string, bitLimit: number, colorLimit: number) {
  const colors = Buffer.from(right.slice(16, 22), "hex");
  if (Buffer.from(left.slice(16, 22), "hex").some((value, i) => Math.abs(value - colors[i]) > colorLimit)) return false;
  const details = sameDetails(left, right);
  if (details === false) return false;
  const difference = BigInt(`0x${left.slice(0, 16)}`) ^ BigInt(`0x${right.slice(0, 16)}`);
  return difference.toString(2).replaceAll("0", "").length <= (details ? 10 : bitLimit);
}

export function similarImage(left: string, right: string) {
  return matchesReference(left, right, 4, 5);
}

export function nearlySameImage(left: string, right: string) {
  return matchesReference(left, right, 1, 2);
}
