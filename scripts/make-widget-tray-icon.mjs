#!/usr/bin/env node
/**
 * 生成桌宠托盘图标（透明底、细线圆环 + 朱砂点）。
 *
 * 为什么用代码生成而不是塞一个二进制文件进仓库：
 * - 项目视觉规范是「细线 SVG、无 emoji、朱砂只做记号」，图标需要按这条规范画；
 * - 二进制文件在 diff 里看不见，改一次就说不清"为什么长这样"；
 * - 32×32 的托盘图标用代码画只有几十行，重生成成本远低于维护一个来源不明的 png。
 *
 * 设计口径（Editorial Ink 2.5）：高对比「护底圆片」——暖纸圆片 #fbfaf7 打底、
 * 1.5px 墨线描边、中心一枚朱砂点 #a63d2e。Windows 任务栏/托盘在浅色与深色主题下
 * 底色分别是 #f3f3f3 与 #1c1c1c，圆片的亮底 + 墨环在两种底色上都能立住
 * （旧版是单一 #3a3a3a 细环，深色托盘上只有 1.6:1，等于糊掉）。
 *
 * 用法：
 *   node scripts/make-widget-tray-icon.mjs             # 默认（浅/深托盘通用的护底圆片）
 *   node scripts/make-widget-tray-icon.mjs --variant dark   # 深色托盘变体（备用，尚未接线）
 *
 * 产物：packages/desktop/assets/widget-tray.png        32×32
 *       packages/desktop/assets/widget-tray@2x.png     64×64
 *       （--variant dark 时为 widget-tray-dark.png / widget-tray-dark@2x.png）
 * 默认变体被 packages/desktop/main.js 的 defaultTrayIconPath 直接引用。
 */
import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** 基准画布：32px（@2x 即 64）。 */
const BASE = 32;
/** 护底圆片半径：留 1px 余量，抗锯齿后边缘仍干净。 */
const PLATE_RATIO = 1 / BASE;
/** 描边线宽：1.5px @32。 */
const RING_RATIO = 1.5 / BASE;
/** 中心朱砂点半径：4px @32。 */
const DOT_RATIO = 4 / BASE;

/** 浅色主题托盘：暖纸圆片 + 墨环 + 朱砂点。 */
const LIGHT = { plate: [251, 250, 247], ring: [26, 26, 26], dot: [166, 61, 46] };
/** 深色主题托盘（备用变体）：墨圆片 + 浅环 + 亮朱砂点。 */
const DARK = { plate: [22, 23, 26], ring: [242, 244, 247], dot: [224, 120, 95] };

const variant = process.argv.includes("--variant")
  ? process.argv[process.argv.indexOf("--variant") + 1] || "light"
  : "light";
if (variant !== "light" && variant !== "dark") {
  console.error(`[widget-tray] 未知 variant: ${variant}（只支持 light / dark）`);
  process.exit(1);
}
const palette = variant === "dark" ? DARK : LIGHT;
const prefix = variant === "dark" ? "widget-tray-dark" : "widget-tray";

/** 覆盖半径内的面积占比（1px 抗锯齿带）。 */
function coverage(dist, radius) {
  if (dist <= radius - 0.5) return 1;
  if (dist >= radius + 0.5) return 0;
  return radius + 0.5 - dist;
}

/** source-over 叠加一个不透明色层。 */
function over(dst, color, alpha) {
  if (alpha <= 0) return dst;
  const outA = alpha + dst[3] * (1 - alpha);
  if (outA <= 0) return [0, 0, 0, 0];
  const mix = (i) => (color[i] * alpha + dst[i] * dst[3] * (1 - alpha)) / outA;
  return [mix(0), mix(1), mix(2), outA];
}

function buildPixels(size) {
  const rows = [];
  const center = (size - 1) / 2;
  const plateR = size / 2 - size * PLATE_RATIO;
  const ring = size * RING_RATIO;
  const dotR = size * DOT_RATIO;

  for (let y = 0; y < size; y++) {
    const row = Buffer.alloc(1 + size * 4);
    row[0] = 0; // PNG 滤波类型：None
    for (let x = 0; x < size; x++) {
      const dist = Math.hypot(x - center, y - center);

      // 三层：护底圆片 → 边缘墨环 → 中心朱砂点
      let px = [0, 0, 0, 0];
      const plateCov = coverage(dist, plateR);
      px = over(px, palette.plate, plateCov);

      // 圆环 = 半径 [plateR - ring, plateR] 的环带
      const outer = coverage(dist, plateR);
      const inner = coverage(dist, plateR - ring);
      const ringCov = Math.max(0, outer - inner);
      px = over(px, palette.ring, ringCov);

      px = over(px, palette.dot, coverage(dist, dotR));

      const offset = 1 + x * 4;
      row[offset] = Math.round(px[0]);
      row[offset + 1] = Math.round(px[1]);
      row[offset + 2] = Math.round(px[2]);
      row[offset + 3] = Math.round(Math.min(1, px[3]) * 255);
    }
    rows.push(row);
  }
  return Buffer.concat(rows);
}

/* ───────────────────────────── PNG 编码 ───────────────────────────── */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const body = Buffer.concat([typeBuf, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePng(size, raw) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "..", "packages", "desktop", "assets");
mkdirSync(outDir, { recursive: true });

for (const [suffix, size] of [["", BASE], ["@2x", BASE * 2]]) {
  const file = join(outDir, `${prefix}${suffix}.png`);
  const png = encodePng(size, buildPixels(size));
  writeFileSync(file, png);
  console.log(`[widget-tray] ${file} (${size}×${size}, ${png.length} bytes, ${variant})`);
}
