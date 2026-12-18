import { deflateSync } from 'node:zlib';
import type { UsagePoint } from '../store/sqlite.js';
import {
  buildEstimateSegments,
  buildSeriesPoints,
  estimateAtTime,
  estimateCyclesMatch,
  estimateHeaderSuffix,
  formatEstimateSubLabel,
  formatSeriesLegendLabel,
  formatTs,
  SERIES_PALETTE,
  seriesFor,
  snapChartHeight,
  type EstimateCycle,
  type EstimateMode,
  type EstimateSubLabel,
} from './usage-chart.js';

export type ImageProtocol = 'kitty' | 'iterm2' | 'none';

/**
 * Detect whether the current stdout TTY supports a terminal inline image protocol.
 * Returns 'none' for pipes, dumb terminals, or unsupported terminals (e.g. Apple Terminal.app).
 */
export function detectImageProtocol(
  stream: { readonly isTTY?: boolean } = process.stdout,
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: { ignoreTty?: boolean } = {},
): ImageProtocol {
  if (!options.ignoreTty && !stream.isTTY) return 'none';
  if (!options.ignoreTty && (env.TMUX || env.STY)) return 'none';
  const term = (env.TERM ?? '').toLowerCase();
  if (term === 'dumb') return 'none';

  // Prioritize TERM_PROGRAM when set so stale inherited env vars (e.g. launching
  // Apple Terminal or VS Code from Ghostty/Kitty) do not misdetect graphics support.
  const tp = (env.TERM_PROGRAM ?? '').toLowerCase();
  if (tp) {
    if (tp === 'ghostty' || tp === 'kitty' || tp === 'wezterm' || tp === 'warpterminal') return 'kitty';
    if (tp === 'iterm.app') return 'iterm2';
    return 'none';
  }

  if (
    env.KITTY_WINDOW_ID ||
    env.GHOSTTY_RESOURCES_DIR ||
    env.WEZTERM_EXECUTABLE ||
    term.includes('kitty') ||
    term.includes('ghostty')
  ) {
    return 'kitty';
  }
  if (env.ITERM_SESSION_ID || (env.LC_TERMINAL ?? '').toLowerCase() === 'iterm2') {
    return 'iterm2';
  }
  return 'none';
}

// --- Minimal 5x7 crisp bitmap font (ASCII 32..126 + extra UI glyphs) ---
// Each glyph is 7 rows of 5-bit bitmasks (MSB = leftmost pixel).
const FONT_5X7: Record<string, readonly number[]> = {
  ' ': [0, 0, 0, 0, 0, 0, 0],
  '!': [4, 4, 4, 4, 4, 0, 4],
  '"': [10, 10, 0, 0, 0, 0, 0],
  '#': [10, 31, 10, 10, 31, 10, 0],
  '$': [4, 15, 20, 14, 5, 30, 4],
  '%': [25, 26, 4, 4, 11, 19, 0],
  '&': [12, 18, 20, 8, 21, 18, 13],
  "'": [4, 4, 0, 0, 0, 0, 0],
  '(': [2, 4, 8, 8, 8, 4, 2],
  ')': [8, 4, 2, 2, 2, 4, 8],
  '*': [0, 10, 4, 31, 4, 10, 0],
  '+': [0, 4, 4, 31, 4, 4, 0],
  ',': [0, 0, 0, 0, 4, 4, 8],
  '-': [0, 0, 0, 14, 0, 0, 0],
  '.': [0, 0, 0, 0, 0, 12, 12],
  '/': [1, 2, 2, 4, 8, 8, 16],
  '0': [14, 17, 19, 21, 25, 17, 14],
  '1': [4, 12, 4, 4, 4, 4, 14],
  '2': [14, 17, 1, 6, 8, 16, 31],
  '3': [14, 17, 1, 6, 1, 17, 14],
  '4': [2, 6, 10, 18, 31, 2, 2],
  '5': [31, 16, 30, 1, 1, 17, 14],
  '6': [6, 8, 16, 30, 17, 17, 14],
  '7': [31, 1, 2, 4, 8, 8, 8],
  '8': [14, 17, 17, 14, 17, 17, 14],
  '9': [14, 17, 17, 15, 1, 2, 12],
  ':': [0, 12, 12, 0, 12, 12, 0],
  ';': [0, 4, 4, 0, 4, 4, 8],
  '<': [2, 4, 8, 16, 8, 4, 2],
  '=': [0, 0, 31, 0, 31, 0, 0],
  '>': [8, 4, 2, 1, 2, 4, 8],
  '?': [14, 17, 1, 2, 4, 0, 4],
  '@': [14, 17, 23, 21, 23, 16, 14],
  'A': [14, 17, 17, 31, 17, 17, 17],
  'B': [30, 17, 17, 30, 17, 17, 30],
  'C': [14, 17, 16, 16, 16, 17, 14],
  'D': [28, 18, 17, 17, 17, 18, 28],
  'E': [31, 16, 16, 30, 16, 16, 31],
  'F': [31, 16, 16, 30, 16, 16, 16],
  'G': [14, 17, 16, 23, 17, 17, 15],
  'H': [17, 17, 17, 31, 17, 17, 17],
  'I': [14, 4, 4, 4, 4, 4, 14],
  'J': [7, 2, 2, 2, 18, 18, 12],
  'K': [17, 18, 20, 24, 20, 18, 17],
  'L': [16, 16, 16, 16, 16, 16, 31],
  'M': [17, 27, 21, 21, 17, 17, 17],
  'N': [17, 25, 21, 19, 17, 17, 17],
  'O': [14, 17, 17, 17, 17, 17, 14],
  'P': [30, 17, 17, 30, 16, 16, 16],
  'Q': [14, 17, 17, 17, 21, 18, 13],
  'R': [30, 17, 17, 30, 20, 18, 17],
  'S': [15, 16, 16, 14, 1, 1, 30],
  'T': [31, 4, 4, 4, 4, 4, 4],
  'U': [17, 17, 17, 17, 17, 17, 14],
  'V': [17, 17, 17, 17, 17, 10, 4],
  'W': [17, 17, 17, 21, 21, 27, 17],
  'X': [17, 17, 10, 4, 10, 17, 17],
  'Y': [17, 17, 10, 4, 4, 4, 4],
  'Z': [31, 1, 2, 4, 8, 16, 31],
  '[': [14, 8, 8, 8, 8, 8, 14],
  '\\': [16, 8, 8, 4, 2, 2, 1],
  ']': [14, 2, 2, 2, 2, 2, 14],
  '^': [4, 10, 17, 0, 0, 0, 0],
  '_': [0, 0, 0, 0, 0, 0, 31],
  '`': [8, 4, 0, 0, 0, 0, 0],
  'a': [0, 0, 14, 1, 15, 17, 15],
  'b': [16, 16, 30, 17, 17, 17, 30],
  'c': [0, 0, 14, 16, 16, 17, 14],
  'd': [1, 1, 15, 17, 17, 17, 15],
  'e': [0, 0, 14, 17, 31, 16, 14],
  'f': [6, 8, 28, 8, 8, 8, 8],
  'g': [0, 15, 17, 17, 15, 1, 14],
  'h': [16, 16, 30, 17, 17, 17, 17],
  'i': [4, 0, 12, 4, 4, 4, 14],
  'j': [2, 0, 6, 2, 2, 18, 12],
  'k': [16, 16, 18, 20, 24, 20, 18],
  'l': [12, 4, 4, 4, 4, 4, 14],
  'm': [0, 0, 26, 21, 21, 21, 17],
  'n': [0, 0, 30, 17, 17, 17, 17],
  'o': [0, 0, 14, 17, 17, 17, 14],
  'p': [0, 30, 17, 17, 30, 16, 16],
  'q': [0, 15, 17, 17, 15, 1, 1],
  'r': [0, 0, 22, 24, 16, 16, 16],
  's': [0, 0, 15, 16, 14, 1, 30],
  't': [8, 8, 28, 8, 8, 9, 6],
  'u': [0, 0, 17, 17, 17, 17, 15],
  'v': [0, 0, 17, 17, 17, 10, 4],
  'w': [0, 0, 17, 17, 21, 21, 10],
  'x': [0, 0, 17, 10, 4, 10, 17],
  'y': [0, 17, 17, 17, 15, 1, 14],
  'z': [0, 0, 31, 2, 4, 8, 31],
  '{': [6, 8, 8, 16, 8, 8, 6],
  '|': [4, 4, 4, 4, 4, 4, 4],
  '}': [12, 2, 2, 1, 2, 2, 12],
  '~': [0, 0, 8, 21, 2, 0, 0],
  '→': [0, 4, 2, 31, 2, 4, 0],
  '—': [0, 0, 0, 31, 0, 0, 0],
  '·': [0, 0, 0, 4, 0, 0, 0],
  '■': [0, 31, 31, 31, 31, 31, 0],
  '…': [0, 0, 0, 0, 0, 0, 21],
};

interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

function parseHex(hex: string, a = 255): Rgba {
  const h = hex.replace('#', '');
  return {
    r: Number.parseInt(h.slice(0, 2), 16),
    g: Number.parseInt(h.slice(2, 4), 16),
    b: Number.parseInt(h.slice(4, 6), 16),
    a,
  };
}

class PixelCanvas {
  readonly data: Uint8Array;

  constructor(readonly width: number, readonly height: number) {
    this.data = new Uint8Array(width * height * 4);
  }

  fill(c: Rgba): void {
    const d = this.data;
    for (let i = 0; i < d.length; i += 4) {
      d[i] = c.r;
      d[i + 1] = c.g;
      d[i + 2] = c.b;
      d[i + 3] = c.a;
    }
  }

  blendPixel(x: number, y: number, c: Rgba, coverage = 1): void {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height || coverage <= 0) return;
    const sa = (c.a / 255) * Math.min(1, coverage);
    if (sa <= 0) return;
    const idx = (y * this.width + x) * 4;
    const d = this.data;
    const da = d[idx + 3]! / 255;
    const outA = sa + da * (1 - sa);
    if (outA <= 0) return;
    d[idx] = Math.round((c.r * sa + d[idx]! * da * (1 - sa)) / outA);
    d[idx + 1] = Math.round((c.g * sa + d[idx + 1]! * da * (1 - sa)) / outA);
    d[idx + 2] = Math.round((c.b * sa + d[idx + 2]! * da * (1 - sa)) / outA);
    d[idx + 3] = Math.round(outA * 255);
  }

  fillRect(x: number, y: number, w: number, h: number, c: Rgba): void {
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.width, Math.ceil(x + w));
    const y1 = Math.min(this.height, Math.ceil(y + h));
    for (let py = y0; py < y1; py++) {
      for (let px = x0; px < x1; px++) this.blendPixel(px, py, c);
    }
  }

  fillRoundedRect(x: number, y: number, w: number, h: number, radius: number, fill: Rgba, border?: Rgba): void {
    const r = Math.min(radius, w / 2, h / 2);
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.width, Math.ceil(x + w));
    const y1 = Math.min(this.height, Math.ceil(y + h));
    const inX0 = x + r;
    const inX1 = x + w - r;
    const inY0 = y + r;
    const inY1 = y + h - r;
    const bMargin = border ? 2 : 0;
    for (let py = y0; py < y1; py++) {
      const cy = py + 0.5;
      const inInnerY = cy >= y + bMargin && cy <= y + h - bMargin;
      for (let px = x0; px < x1; px++) {
        const cx = px + 0.5;
        if (inInnerY && cx >= inX0 && cx <= inX1 && cy >= inY0 && cy <= inY1) {
          this.blendPixel(px, py, fill, 1);
          continue;
        }
        const dx = Math.max(inX0 - cx, 0, cx - inX1);
        const dy = Math.max(inY0 - cy, 0, cy - inY1);
        const dist = Math.hypot(dx, dy) - r;
        if (dist <= 0.75) {
          const cov = Math.max(0, Math.min(1, 0.75 - dist));
          this.blendPixel(px, py, fill, cov);
          if (border && dist >= -1.25) {
            const bCov = Math.max(0, Math.min(1, 1.25 - Math.abs(dist + 0.25)));
            this.blendPixel(px, py, border, bCov);
          }
        }
      }
    }
  }

  drawHLineDashed(x0: number, x1: number, y: number, c: Rgba, dash = 4, gap = 4): void {
    const py = Math.round(y);
    const period = dash + gap;
    for (let px = Math.floor(x0); px <= Math.ceil(x1); px++) {
      if (((px - Math.floor(x0)) % period) < dash) {
        this.blendPixel(px, py, c);
      }
    }
  }

  drawVLineDashed(x: number, y0: number, y1: number, c: Rgba, dash = 3, gap = 5): void {
    const px = Math.round(x);
    const period = dash + gap;
    for (let py = Math.floor(y0); py <= Math.ceil(y1); py++) {
      if (((py - Math.floor(y0)) % period) < dash) {
        this.blendPixel(px, py, c);
      }
    }
  }

  /** Distance-field anti-aliased line segment with rounded caps. */
  drawSegment(x0: number, y0: number, x1: number, y1: number, strokeWidth: number, c: Rgba): void {
    const half = strokeWidth / 2;
    const pad = Math.ceil(half + 1.5);
    const minX = Math.max(0, Math.floor(Math.min(x0, x1)) - pad);
    const maxX = Math.min(this.width - 1, Math.ceil(Math.max(x0, x1)) + pad);
    const minY = Math.max(0, Math.floor(Math.min(y0, y1)) - pad);
    const maxY = Math.min(this.height - 1, Math.ceil(Math.max(y0, y1)) + pad);
    const dx = x1 - x0;
    const dy = y1 - y0;
    const lenSq = dx * dx + dy * dy;

    for (let py = minY; py <= maxY; py++) {
      const cy = py + 0.5;
      for (let px = minX; px <= maxX; px++) {
        const cx = px + 0.5;
        let t = 0;
        if (lenSq > 0) {
          t = Math.max(0, Math.min(1, ((cx - x0) * dx + (cy - y0) * dy) / lenSq));
        }
        const dist = Math.hypot(cx - (x0 + t * dx), cy - (y0 + t * dy));
        if (dist < half + 0.85) {
          const cov = Math.max(0, Math.min(1, half + 0.85 - dist));
          this.blendPixel(px, py, c, cov);
        }
      }
    }
  }

  /** Distance-field anti-aliased dashed segment (used for faint reset drop lines). */
  drawDashedSegment(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    strokeWidth: number,
    c: Rgba,
    dash = 6,
    gap = 6,
  ): void {
    const total = Math.hypot(x1 - x0, y1 - y0);
    if (total <= 0) return;
    const ux = (x1 - x0) / total;
    const uy = (y1 - y0) / total;
    const step = dash + gap;
    for (let d = 0; d < total; d += step) {
      const end = Math.min(total, d + dash);
      this.drawSegment(x0 + ux * d, y0 + uy * d, x0 + ux * end, y0 + uy * end, strokeWidth, c);
    }
  }

  drawCircle(cx: number, cy: number, radius: number, c: Rgba): void {
    const pad = Math.ceil(radius + 1.5);
    const minX = Math.max(0, Math.floor(cx) - pad);
    const maxX = Math.min(this.width - 1, Math.ceil(cx) + pad);
    const minY = Math.max(0, Math.floor(cy) - pad);
    const maxY = Math.min(this.height - 1, Math.ceil(cy) + pad);
    for (let py = minY; py <= maxY; py++) {
      for (let px = minX; px <= maxX; px++) {
        const dist = Math.hypot(px + 0.5 - cx, py + 0.5 - cy);
        if (dist < radius + 0.85) {
          this.blendPixel(px, py, c, Math.max(0, Math.min(1, radius + 0.85 - dist)));
        }
      }
    }
  }

  drawText(x: number, y: number, text: string, scale: number, c: Rgba): void {
    const stepX = 6 * scale;
    let cursorX = Math.round(x);
    const baseY = Math.round(y);
    for (const ch of text) {
      const glyph = FONT_5X7[ch] ?? FONT_5X7['?']!;
      const descender = ch === 'g' || ch === 'p' || ch === 'q' || ch === 'y' ? scale : 0;
      for (let row = 0; row < 7; row++) {
        const bits = glyph[row]!;
        if (!bits) continue;
        for (let col = 0; col < 5; col++) {
          if (bits & (1 << (4 - col))) {
            this.fillRect(cursorX + col * scale, baseY + row * scale + descender, scale, scale, c);
          }
        }
      }
      cursorX += stepX;
    }
  }
}

// --- Zero-dependency PNG encoder (RGBA 8-bit) ---
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  out.set(data, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

export function encodePng(width: number, height: number, rgba: Uint8Array): Buffer {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || width > 0x7fffffff || height > 0x7fffffff) {
    throw new RangeError(`Invalid PNG dimensions: ${width}x${height}`);
  }
  const expected = width * height * 4;
  if (rgba.length < expected) {
    throw new RangeError(`RGBA buffer too small: got ${rgba.length}, need ${expected}`);
  }
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.allocUnsafe((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const dst = y * (stride + 1);
    raw[dst] = 0; // filter None
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), dst + 1);
  }
  const compressed = deflateSync(raw, { level: 6 });

  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', new Uint8Array(0)),
  ]);
}

function wrapTmuxPassthrough(seq: string): string {
  return `\x1bPtmux;${seq.replaceAll('\x1b', '\x1b\x1b')}\x1b\\`;
}

/** Encode a PNG buffer as a Kitty Graphics Protocol escape sequence (chunked <= 4096 B, q=2 silent). */
export function encodeKittyPng(
  png: Buffer,
  cols: number,
  rows: number,
  inTmux = Boolean(process.env.TMUX),
  placement?: { id: number; placementId?: number; noCursorMove?: boolean },
): string {
  const b64 = png.toString('base64');
  const CHUNK = 4096;
  const extra = placement
    ? `,i=${placement.id}${placement.placementId != null ? `,p=${placement.placementId}` : ''}${placement.noCursorMove ? ',C=1' : ''}`
    : '';
  let out = '';
  for (let i = 0; i < b64.length; i += CHUNK) {
    const chunk = b64.slice(i, i + CHUNK);
    const more = i + CHUNK < b64.length ? 1 : 0;
    const seq = i === 0
      ? `\x1b_Ga=T,f=100,c=${cols},r=${rows}${extra},q=2,m=${more};${chunk}\x1b\\`
      : `\x1b_Gm=${more},q=2;${chunk}\x1b\\`;
    out += inTmux ? wrapTmuxPassthrough(seq) : seq;
  }
  return out;
}

/** Delete a Kitty Graphics Protocol image placement and free its cached pixel data (silent, q=2). */
export function encodeKittyDelete(id: number, inTmux = Boolean(process.env.TMUX)): string {
  const seq = `\x1b_Ga=d,d=I,i=${id},q=2;\x1b\\`;
  return inTmux ? wrapTmuxPassthrough(seq) : seq;
}

/** Encode a PNG buffer as an iTerm2 Inline Image Protocol escape sequence. */
export function encodeIterm2Png(
  png: Buffer,
  cols: number,
  rows: number,
  inTmux = Boolean(process.env.TMUX),
): string {
  const b64 = png.toString('base64');
  const seq = `\x1b]1337;File=inline=1;size=${png.length};width=${cols};height=${rows};preserveAspectRatio=1:${b64}\x07`;
  return inTmux ? wrapTmuxPassthrough(seq) : seq;
}

interface LabelEntry {
  targetY: number;
  y: number;
  color: Rgba;
  account: string;
  label: string;
  text: string;
  estPct: number | null;
  estSubLabel: EstimateSubLabel | null;
  estX?: number;
  estY?: number;
  pct: number;
  endX: number;
  endY: number;
}

function layoutPanelY(
  entries: LabelEntry[],
  minY: number,
  maxY: number,
  minGap: number,
  minSpacing = 18,
): { visible: LabelEntry[]; hidden: number } {
  if (!entries.length) return { visible: [], hidden: 0 };
  entries.sort((a, b) => b.pct - a.pct);
  const avail = Math.max(0, maxY - minY);
  const maxFit = Math.max(1, Math.floor(avail / minSpacing) + 1);
  let visible = entries;
  let hidden = 0;
  if (entries.length > maxFit) {
    const keep = Math.max(1, maxFit - 1);
    hidden = entries.length - keep;
    visible = entries.slice(0, keep);
  }
  const capBottom = hidden > 0 ? Math.max(minY, maxY - minSpacing) : maxY;
  const usable = Math.max(0, capBottom - minY);
  const gap = visible.length > 1 ? Math.min(minGap, Math.floor(usable / (visible.length - 1))) : minGap;
  for (let i = 0; i < visible.length; i++) {
    const desired = Math.max(minY, Math.min(capBottom, visible[i]!.targetY));
    visible[i]!.y = i === 0 ? desired : Math.max(desired, visible[i - 1]!.y + gap);
  }
  if (visible[visible.length - 1]!.y > capBottom) {
    visible[visible.length - 1]!.y = capBottom;
    for (let i = visible.length - 2; i >= 0; i--) {
      visible[i]!.y = Math.max(minY, Math.min(visible[i]!.y, visible[i + 1]!.y - gap));
    }
  }
  return { visible, hidden };
}

function fitLabelText(entry: LabelEntry, maxChars: number): string {
  const full = [...entry.text];
  if (full.length <= maxChars) return entry.text;
  const compact = `${entry.account} ${Math.round(entry.pct)}%`;
  if ([...compact].length <= maxChars) return compact;
  const pctSuffix = ` ${Math.round(entry.pct)}%`;
  const nameBudget = maxChars - [...pctSuffix].length - 1;
  if (nameBudget >= 3) {
    return `${[...entry.account].slice(0, nameBudget).join('')}…${pctSuffix}`;
  }
  return maxChars > 1 ? `${full.slice(0, maxChars - 1).join('')}…` : full.slice(0, Math.max(0, maxChars)).join('');
}

function fitSubLabelText(text: string, maxChars: number): string {
  const chars = [...text];
  if (chars.length <= maxChars) return text;
  const rounded = text.replace(/(\d+\.\d+)%/, (_, n) => `${Math.round(Number(n))}%`);
  if ([...rounded].length <= maxChars) return rounded;
  return maxChars > 1 ? `${[...rounded].slice(0, maxChars - 1).join('')}…` : [...rounded].slice(0, Math.max(0, maxChars)).join('');
}

export interface PixelChartRender {
  png: Buffer;
  cols: number;
  rows: number;
  pixelWidth: number;
  pixelHeight: number;
}

export interface PixelChartOptions {
  window?: string;
  /** Show value labels aligned to vertical background gridlines (default true). */
  showValues?: boolean;
  /** Optional vertical row budget (used by `asx usage live`). */
  available?: number;
  /** Optional estimate guideline mode ('linear' or 'work' for Mon–Fri 10:00–19:00). */
  estimate?: EstimateMode;
}

interface PlacedBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function tryPlaceLabel(
  boxes: PlacedBox[],
  anchorX: number,
  anchorY: number,
  w: number,
  h: number,
  bounds: { left: number; right: number; top: number; bottom: number },
  candidates: Array<{ dx: number; dy: number }>,
): { x: number; y: number } | null {
  const pad = 4;
  for (const { dx, dy } of candidates) {
    const x = Math.round(Math.max(bounds.left, Math.min(bounds.right - w, anchorX + dx)));
    const y = Math.round(anchorY + dy);
    if (y < bounds.top || y + h > bounds.bottom) continue;
    const box: PlacedBox = { x0: x - pad, y0: y - pad, x1: x + w + pad, y1: y + h + pad };
    if (boxes.some((b) => box.x0 < b.x1 && box.x1 > b.x0 && box.y0 < b.y1 && box.y1 > b.y0)) {
      continue;
    }
    boxes.push(box);
    return { x, y };
  }
  return null;
}

/**
 * Compute merged non-working-hour intervals within `[from, to]` in local time.
 * Working hours: Monday–Friday 10:00–19:00; weekends and outside 10:00–19:00 are off-hours.
 */
export function offHoursBands(from: number, to: number): Array<{ start: number; end: number }> {
  if (!(to > from)) return [];
  const raw: Array<{ start: number; end: number }> = [];
  const startDate = new Date(from);
  let cur = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate());

  while (cur.getTime() < to) {
    const y = cur.getFullYear();
    const m = cur.getMonth();
    const d = cur.getDate();
    const dayStart = cur.getTime();
    const nextDay = new Date(y, m, d + 1);
    const dayEnd = nextDay.getTime();
    const dow = cur.getDay();

    if (dow === 0 || dow === 6) {
      raw.push({ start: dayStart, end: dayEnd });
    } else {
      const workStart = new Date(y, m, d, 10, 0, 0, 0).getTime();
      const workEnd = new Date(y, m, d, 19, 0, 0, 0).getTime();
      raw.push({ start: dayStart, end: workStart });
      raw.push({ start: workEnd, end: dayEnd });
    }
    cur = nextDay;
  }

  const merged: Array<{ start: number; end: number }> = [];
  for (const band of raw) {
    const s = Math.max(from, band.start);
    const e = Math.min(to, band.end);
    if (e <= s) continue;
    const prev = merged[merged.length - 1];
    if (prev && s <= prev.end) prev.end = Math.max(prev.end, e);
    else merged.push({ start: s, end: e });
  }
  return merged;
}

/**
 * Render `asx usage chart` into a high-DPI RGBA PNG buffer matching the layout
 * of the text chart (header, 0–100% guides, reset-aware curves with smooth SDF
 * anti-aliasing & faint dashed reset drops, pre-reset peak badges, default
 * gridline-aligned value labels, multi-tick X axis, and right-side legend panel).
 */
export function renderChartPng(
  points: UsagePoint[],
  from: number,
  to: number,
  cols: number,
  height: number,
  windowOrOpts?: string | PixelChartOptions,
): PixelChartRender | null {
  const opts: PixelChartOptions =
    typeof windowOrOpts === 'string' ? { window: windowOrOpts } : (windowOrOpts ?? {});
  const showValues = opts.showValues !== false;
  const valid = points.filter((p) => p.ts >= from && p.ts <= to && Number.isFinite(p.pct));
  if (!valid.length || !(to > from)) return null;
  const series = seriesFor(valid, opts.window);
  if (!series.length) return null;

  const displayCols = Math.max(20, Math.min(200, Math.floor(cols)));
  const maxPlot = opts.available != null && Number.isFinite(opts.available) ? Math.max(4, Math.floor(opts.available) - 2) : Infinity;
  const plotRows = Math.min(61, snapChartHeight(height, maxPlot));
  const displayRows = plotRows + 2;

  // High-DPI Retina pixel scale (~16x30 px per terminal cell)
  const CELL_W = 16;
  const CELL_H = 30;
  const pixelWidth = Math.max(640, displayCols * CELL_W);
  const pixelHeight = displayRows * CELL_H;
  const canvas = new PixelCanvas(pixelWidth, pixelHeight);

  const bg: Rgba = { r: 17, g: 20, b: 27, a: 245 };
  const border: Rgba = { r: 46, g: 54, b: 70, a: 255 };
  const headerCol: Rgba = { r: 165, g: 176, b: 194, a: 255 };
  const axisCol: Rgba = { r: 132, g: 144, b: 164, a: 255 };
  const hGridCol: Rgba = { r: 148, g: 163, b: 184, a: 46 };
  const vGridCol: Rgba = { r: 148, g: 163, b: 184, a: 34 };
  const axisLineCol: Rgba = { r: 148, g: 163, b: 184, a: 80 };

  canvas.fillRoundedRect(2, 2, pixelWidth - 4, pixelHeight - 4, 14, bg, border);

  const fontScale = 2; // 10x14 px glyphs (12 px advance)
  const charW = 6 * fontScale;
  const charH = 7 * fontScale;

  // Header (drop year on narrow panes so the estimate suffix stays inside the card border)
  const estHeader = estimateHeaderSuffix(opts.estimate);
  const maxHeaderChars = Math.max(10, Math.floor((pixelWidth - 48) / charW));
  let headerText = `usage %  ${formatTs(from)} → ${formatTs(to)}${estHeader}`;
  if ([...headerText].length > maxHeaderChars) {
    headerText = `usage %  ${formatTs(from).slice(5)} → ${formatTs(to).slice(5)}${estHeader}`;
  }
  if ([...headerText].length > maxHeaderChars) {
    headerText = `${[...headerText].slice(0, Math.max(1, maxHeaderChars - 1)).join('')}…`;
  }
  canvas.drawText(24, 18, headerText, fontScale, headerCol);

  // Precompute optional estimate guidelines per series so legend labels can include current estimate
  const estimateData = opts.estimate
    ? series.map((s) => buildEstimateSegments(s.points, s.label, from, to, opts.estimate!))
    : null;

  // Measure right-side legend panel width (line 1: account N.0%(label); line 2 when estimate active: est. N.0% [exceeded|limited])
  const estPcts = series.map((s, si) => {
    const last = s.points[s.points.length - 1]!;
    return opts.estimate && estimateData?.[si]
      ? estimateAtTime(estimateData[si]!.cycles, last.ts, opts.estimate)
      : null;
  });
  const rawLabels = series.map((s) => {
    const last = s.points[s.points.length - 1]!;
    const pct = Math.max(0, Math.min(100, last.pct));
    return formatSeriesLegendLabel(s.account, s.label, pct);
  });
  const estSubLabels = series.map((s, si) => {
    if (!opts.estimate) return null;
    const last = s.points[s.points.length - 1]!;
    const pct = Math.max(0, Math.min(100, last.pct));
    return formatEstimateSubLabel(pct, estPcts[si] ?? null);
  });
  const maxLabelChars = Math.max(
    ...rawLabels.map((l) => l.length),
    ...estSubLabels.map((sub) => sub?.text.length ?? 0),
  );
  const panelWidth = Math.min(Math.floor(pixelWidth * 0.36), maxLabelChars * charW + 52);

  const plotLeft = 86;
  const plotRight = Math.max(plotLeft + 200, pixelWidth - panelWidth - 28);
  const plotTop = 58;
  const plotBottom = pixelHeight - 48;
  const plotW = plotRight - plotLeft;
  const plotH = plotBottom - plotTop;

  const xOf = (ts: number) => plotLeft + ((ts - from) / (to - from)) * plotW;
  const yOf = (pct: number) => plotBottom - (Math.max(0, Math.min(100, pct)) / 100) * plotH;

  // Subtle gray shading for off-hours (outside Mon–Fri 10:00–19:00 local time)
  const offHoursCol: Rgba = { r: 148, g: 163, b: 184, a: 18 };
  for (const band of offHoursBands(from, to)) {
    const bx0 = Math.max(plotLeft, Math.round(xOf(band.start)));
    const bx1 = Math.min(plotRight, Math.round(xOf(band.end)));
    if (bx1 > bx0) {
      canvas.fillRect(bx0, plotTop, bx1 - bx0, plotBottom - plotTop, offHoursCol);
    }
  }

  // Y-axis ticks & horizontal dashed guide lines (10% step when >=11 rows, else 20% or 25%)
  const yStep = plotRows >= 11 ? 10 : plotRows >= 7 ? 20 : 25;
  for (let pct = 0; pct <= 100; pct += yStep) {
    const py = yOf(pct);
    if (pct === 0) {
      canvas.drawSegment(plotLeft, py, plotRight, py, 1.5, axisLineCol);
    } else {
      canvas.drawHLineDashed(plotLeft, plotRight, py, hGridCol, 5, 6);
    }
    const label = `${pct}%`;
    const lx = plotLeft - 14 - label.length * charW;
    canvas.drawText(lx, py - charH / 2, label, fontScale, axisCol);
  }

  // X-axis ticks & faint vertical background guide lines:
  // Fixed clock-aligned interval chosen from plotW / 150px with no upper cap.
  const range = to - from;
  const NICE_TIME_STEPS_MS = [
    5 * 60_000,
    10 * 60_000,
    15 * 60_000,
    30 * 60_000,
    60 * 60_000,
    2 * 3600_000,
    3 * 3600_000,
    4 * 3600_000,
    6 * 3600_000,
    8 * 3600_000,
    12 * 3600_000,
    24 * 3600_000,
    2 * 86_400_000,
    3 * 86_400_000,
    7 * 86_400_000,
    14 * 86_400_000,
    30 * 86_400_000,
  ];
  const minStepMs = (range * 150) / Math.max(150, plotW);
  const stepMs =
    NICE_TIME_STEPS_MS.find((s) => s >= minStepMs) ??
    Math.ceil(minStepMs / 86_400_000) * 86_400_000;

  const p2 = (n: number) => String(n).padStart(2, '0');
  const dayKey = (d: Date) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;

  const guideTickTimestamps: number[] = [];
  const startDate = new Date(from);
  if (stepMs >= 86_400_000) {
    const stepDays = Math.max(1, Math.round(stepMs / 86_400_000));
    const cur = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate());
    while (cur.getTime() <= from) cur.setDate(cur.getDate() + 1);
    for (; cur.getTime() < to; cur.setDate(cur.getDate() + stepDays)) {
      guideTickTimestamps.push(cur.getTime());
    }
  } else {
    const dayStart = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate()).getTime();
    const firstIdx = Math.floor((from - dayStart) / stepMs) + 1;
    for (let t = dayStart + firstIdx * stepMs; t < to; t += stepMs) {
      guideTickTimestamps.push(t);
    }
  }

  let lastLabelRight = -Infinity;
  let lastDay = '';
  for (const ts of guideTickTimestamps) {
    const px = xOf(ts);
    canvas.drawVLineDashed(px, plotTop, plotBottom, vGridCol, 3, 6);
    const d = new Date(ts);
    const dk = dayKey(d);
    let label: string;
    if (range > 4 * 86_400_000 || stepMs >= 86_400_000) {
      label = `${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
    } else if (range <= 86_400_000) {
      label = `${p2(d.getHours())}:${p2(d.getMinutes())}`;
    } else {
      label = dk !== lastDay
        ? `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`
        : `${p2(d.getHours())}:${p2(d.getMinutes())}`;
    }
    const lw = label.length * charW;
    const lx = Math.max(plotLeft, Math.min(plotRight - lw, px - lw / 2));
    if (lx >= lastLabelRight + 14) {
      canvas.drawText(lx, plotBottom + 14, label, fontScale, axisCol);
      lastLabelRight = lx + lw;
      lastDay = dk;
    }
  }
  if (guideTickTimestamps.length === 0) {
    // Fallback when range is narrower than one tick step
    const fmtEdge = (ts: number) => {
      const d = new Date(ts);
      return range <= 86_400_000
        ? `${p2(d.getHours())}:${p2(d.getMinutes())}`
        : `${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
    };
    const l0 = fmtEdge(from);
    const l1 = fmtEdge(to);
    canvas.drawText(plotLeft, plotBottom + 14, l0, fontScale, axisCol);
    if (plotLeft + l0.length * charW + 14 <= plotRight - l1.length * charW) {
      canvas.drawText(plotRight - l1.length * charW, plotBottom + 14, l1, fontScale, axisCol);
    }
    if (plotW >= 180) {
      const mid = from + range / 2;
      canvas.drawVLineDashed(xOf(mid), plotTop, plotBottom, vGridCol, 3, 6);
      guideTickTimestamps.push(mid);
    }
  }

  // Draw series curves with anti-aliased SDF strokes + subtle translucency so
  // overlapping lines blend visibly instead of hiding earlier series completely,
  // and give overlapping curves tiny vertical sub-offsets only at exact collisions.
  const panelEntries: LabelEntry[] = [];
  const strokeW = 3.6;

  // Build polyline segments per series first
  const seriesSegments = series.map((s, si) => {
    const coords = buildSeriesPoints(s.points, from, to, Math.max(80, Math.floor(plotW / 2)));
    const segments: Array<Array<{ ts: number; pct: number; x: number; y: number; resetDrop?: boolean }>> = [];
    let cur: Array<{ ts: number; pct: number; x: number; y: number; resetDrop?: boolean }> = [];
    for (const pt of coords) {
      if (pt === null) {
        if (cur.length) {
          segments.push(cur);
          cur = [];
        }
      } else {
        cur.push({
          ts: pt.x,
          pct: pt.y,
          x: xOf(pt.x),
          y: yOf(pt.y),
          ...(pt.resetDrop ? { resetDrop: true } : {}),
        });
      }
    }
    if (cur.length) segments.push(cur);
    return { s, si, segments };
  });

  // Pass -1: draw full estimate guideline curves (`linear` / `work` modes only;
  // `simple` draws rightmost markers + dashed connectors after curves; `text` draws no estimate geometry)
  if ((opts.estimate === 'linear' || opts.estimate === 'work') && estimateData) {
    const groups: Array<{
      cycles: EstimateCycle[];
      indices: number[];
      segments: Array<Array<{ ts: number; pct: number }>>;
    }> = [];
    for (let si = 0; si < series.length; si++) {
      const est = estimateData[si]!;
      if (!est.segments.length) continue;
      const existing = groups.find((g) => estimateCyclesMatch(g.cycles, est.renderedCycles));
      if (existing) existing.indices.push(si);
      else groups.push({ cycles: est.renderedCycles, indices: [si], segments: est.segments });
    }
    const neutralEstCol: Rgba = { r: 226, g: 232, b: 240, a: 145 };
    const neutralDropCol: Rgba = { r: 226, g: 232, b: 240, a: 72 };
    for (const { indices, segments } of groups) {
      const shared = indices.length > 1;
      const hex = SERIES_PALETTE[indices[0]! % SERIES_PALETTE.length]!;
      const lineCol = shared ? neutralEstCol : parseHex(hex, 140);
      const dropCol = shared ? neutralDropCol : parseHex(hex, 68);
      for (let k = 0; k < segments.length; k++) {
        const seg = segments[k]!;
        for (let i = 1; i < seg.length; i++) {
          const a = seg[i - 1]!;
          const b = seg[i]!;
          canvas.drawDashedSegment(xOf(a.ts), yOf(a.pct), xOf(b.ts), yOf(b.pct), 1.9, lineCol, 7, 5);
        }
        // Faint vertical drop between consecutive estimate reset cycles
        if (k > 0) {
          const prev = segments[k - 1]!;
          const prevEnd = prev[prev.length - 1]!;
          const curStart = seg[0]!;
          if (Math.abs(curStart.ts - prevEnd.ts) <= 5 * 60_000 && prevEnd.pct - curStart.pct >= 5) {
            canvas.drawDashedSegment(
              xOf(curStart.ts),
              yOf(prevEnd.pct),
              xOf(curStart.ts),
              yOf(curStart.pct),
              1.4,
              dropCol,
              4,
              5,
            );
          }
        }
      }
    }
  }

  // Pass 0: draw faint dashed reset drop lines behind all solid curves so
  // crossing solid series always read cleanly on top.
  for (const { si, segments } of seriesSegments) {
    const hex = SERIES_PALETTE[si % SERIES_PALETTE.length]!;
    const resetDropCol = parseHex(hex, 110);
    const microOffset = series.length > 1 ? ((si % 3) - 1) * 1.4 : 0;
    for (const seg of segments) {
      for (let i = 1; i < seg.length; i++) {
        const a = seg[i - 1]!;
        const b = seg[i]!;
        if (!b.resetDrop) continue;
        const ay = Math.max(plotTop, Math.min(plotBottom, a.y + microOffset));
        const by = Math.max(plotTop, Math.min(plotBottom, b.y + microOffset));
        canvas.drawDashedSegment(a.x, ay, b.x, by, 2.2, resetDropCol, 6, 6);
      }
    }
  }

  // Draw subtle translucent dark casing first so crossing lines pop clearly,
  // then colored strokes (alpha ~232 so true pixel overlaps blend both colors!).
  const casingCol: Rgba = { r: 17, g: 20, b: 27, a: 140 };
  const endpointMeta: Array<{
    si: number;
    hex: string;
    solidCol: Rgba;
    pct: number;
    estPct: number | null;
    endX: number;
    endY: number;
    estX?: number;
    estY?: number;
    onTarget?: boolean;
  }> = [];

  for (const { s, si, segments } of seriesSegments) {
    const hex = SERIES_PALETTE[si % SERIES_PALETTE.length]!;
    const strokeCol = parseHex(hex, 232);
    const solidCol = parseHex(hex, 255);

    // Subtle 1px micro-offset spread for series index so perfectly identical horizontal
    // values (e.g. two accounts both flat at 16.7% or 0%) stay visually distinguishable
    const microOffset = series.length > 1 ? ((si % 3) - 1) * 1.4 : 0;

    // Pass 1: dark casing for all non-reset segments so joints never notch the colored stroke
    for (const seg of segments) {
      for (let i = 1; i < seg.length; i++) {
        const a = seg[i - 1]!;
        const b = seg[i]!;
        if (b.resetDrop) continue;
        const ay = Math.max(plotTop, Math.min(plotBottom, a.y + microOffset));
        const by = Math.max(plotTop, Math.min(plotBottom, b.y + microOffset));
        canvas.drawSegment(a.x, ay, b.x, by, strokeW + 2.2, casingCol);
      }
    }
    // Pass 2: smooth continuous colored stroke
    for (const seg of segments) {
      for (let i = 1; i < seg.length; i++) {
        const a = seg[i - 1]!;
        const b = seg[i]!;
        if (b.resetDrop) continue;
        const ay = Math.max(plotTop, Math.min(plotBottom, a.y + microOffset));
        const by = Math.max(plotTop, Math.min(plotBottom, b.y + microOffset));
        canvas.drawSegment(a.x, ay, b.x, by, strokeW, strokeCol);
      }
    }

    const lastPt = s.points[s.points.length - 1]!;
    const pct = Math.max(0, Math.min(100, lastPt.pct));
    const endX = xOf(lastPt.ts);
    const endY = Math.max(plotTop, Math.min(plotBottom, yOf(pct) + microOffset));
    const estPct = estPcts[si] ?? null;
    const estY =
      opts.estimate === 'simple' && estPct != null
        ? Math.max(plotTop, Math.min(plotBottom, yOf(estPct) + microOffset))
        : undefined;
    endpointMeta.push({
      si,
      hex,
      solidCol,
      pct,
      estPct,
      endX,
      endY,
      estY,
      onTarget: estY !== undefined && Math.abs(estY - endY) < 2,
    });
  }

  // Pass 3 (after all curves): in `--estimate simple`, draw rightmost target markers and
  // dashed vertical connectors with horizontal de-confliction when multiple series share `endX`.
  if (opts.estimate === 'simple') {
    const usedConnXs: number[] = [];
    for (const ep of endpointMeta) {
      if (ep.estY === undefined) continue;
      if (ep.onTarget) {
        ep.estX = ep.endX;
        continue;
      }
      // Step left in 10px slots when another simple connector already occupies this X column
      let connX = ep.endX;
      let attempts = 0;
      while (usedConnXs.some((ux) => Math.abs(ux - connX) < 9) && attempts < 12) {
        connX = Math.max(plotLeft + 8, connX - 10);
        attempts++;
      }
      usedConnXs.push(connX);
      ep.estX = connX;
      const connCol = parseHex(ep.hex, 190);
      if (Math.abs(connX - ep.endX) >= 2) {
        canvas.drawDashedSegment(ep.endX, ep.endY, connX, ep.endY, 1.8, connCol, 4, 3);
      }
      canvas.drawDashedSegment(connX, ep.endY, connX, ep.estY, 2.0, connCol, 5, 4);
    }
    for (const ep of endpointMeta) {
      if (ep.estY === undefined || ep.onTarget || ep.estX === undefined) continue;
      // Distinct hollow ring marker for the target estimate point
      canvas.drawCircle(ep.estX, ep.estY, 5.6, bg);
      canvas.drawCircle(ep.estX, ep.estY, 4.6, ep.solidCol);
      canvas.drawCircle(ep.estX, ep.estY, 2.4, bg);
    }
  }

  // Pass 4: draw all solid current-usage endpoint dots (plus concentric outer ring if on-target in simple mode)
  for (const ep of endpointMeta) {
    const s = series[ep.si]!;
    if (opts.estimate === 'simple' && ep.onTarget) {
      canvas.drawCircle(ep.endX, ep.endY, 8.2, bg);
      canvas.drawCircle(ep.endX, ep.endY, 7.2, parseHex(ep.hex, 215));
      canvas.drawCircle(ep.endX, ep.endY, 5.6, bg);
    } else {
      canvas.drawCircle(ep.endX, ep.endY, 6, bg);
    }
    canvas.drawCircle(ep.endX, ep.endY, 4.4, ep.solidCol);

    panelEntries.push({
      targetY: ep.endY,
      y: ep.endY,
      color: ep.solidCol,
      account: s.account,
      label: s.label,
      text: rawLabels[ep.si]!,
      estPct: ep.estPct,
      estSubLabel: estSubLabels[ep.si] ?? null,
      estX: ep.estX,
      estY: ep.estY,
      pct: ep.pct,
      endX: ep.endX,
      endY: ep.endY,
    });
  }

  // In-plot value annotations:
  // 1) Pre-reset peak badges (always on): show final % right above each reset drop.
  // 2) Auto-spaced value labels (`--values`): collision-free integer % at clock ticks.
  const labelBounds = { left: plotLeft + 6, right: plotRight - 6, top: plotTop - 4, bottom: plotBottom - 4 };
  const placedBoxes: PlacedBox[] = [];
  const pillBg: Rgba = { r: 17, g: 20, b: 27, a: 195 };

  // Reserve endpoint dots (and simple-mode estimate target dots) so in-plot labels don't crowd the right edge
  for (const e of panelEntries) {
    placedBoxes.push({ x0: e.endX - 18, y0: e.endY - 12, x1: e.endX + 12, y1: e.endY + 12 });
    if (opts.estimate === 'simple' && e.estX !== undefined && e.estY !== undefined) {
      placedBoxes.push({ x0: e.estX - 18, y0: e.estY - 12, x1: e.estX + 12, y1: e.estY + 12 });
    }
  }

  // 1. Pre-reset peak badges
  const seriesPeakXs = new Map<number, number[]>();
  for (const { si, segments } of seriesSegments) {
    const hex = SERIES_PALETTE[si % SERIES_PALETTE.length]!;
    const peakCol = parseHex(hex, 230);
    const microOffset = series.length > 1 ? ((si % 3) - 1) * 1.4 : 0;
    for (const seg of segments) {
      for (let i = 1; i < seg.length; i++) {
        const a = seg[i - 1]!;
        const b = seg[i]!;
        if (!b.resetDrop || a.pct < 1) continue;
        const ay = Math.max(plotTop, Math.min(plotBottom, a.y + microOffset));
        canvas.drawCircle(a.x, ay, 4.5, bg);
        canvas.drawCircle(a.x, ay, 3.2, peakCol);

        const text = `${Math.round(a.pct)}%`;
        const tw = text.length * charW;
        const pos = tryPlaceLabel(placedBoxes, a.x, ay, tw, charH, labelBounds, [
          { dx: -tw - 6, dy: -charH - 7 },
          { dx: -tw / 2, dy: -charH - 8 },
          { dx: 8, dy: -charH / 2 },
          { dx: -tw - 8, dy: 8 },
          { dx: 8, dy: 8 },
        ]);
        if (pos) {
          canvas.fillRoundedRect(pos.x - 4, pos.y - 2, tw + 6, charH + 4, 4, pillBg);
          canvas.drawText(pos.x, pos.y, text, fontScale, peakCol);
          let xs = seriesPeakXs.get(si);
          if (!xs) seriesPeakXs.set(si, xs = []);
          xs.push(a.x);
        }
      }
    }
  }

  // 2. Start-point & gridline-aligned value labels (enabled by default; disable with --no-values)
  if (showValues) {
    // Prioritize higher-usage series first (consistent with right panel)
    const ordered = [...seriesSegments].sort((u, v) => {
      const up = u.s.points[u.s.points.length - 1]?.pct ?? 0;
      const vp = v.s.points[v.s.points.length - 1]?.pct ?? 0;
      return vp - up;
    });
    const firstGuideX = guideTickTimestamps.length > 0 ? xOf(guideTickTimestamps[0]!) : plotRight;
    const placedValues: Array<{
      dotX: number;
      dotY: number;
      posX: number;
      posY: number;
      text: string;
      tw: number;
      valCol: Rgba;
      dotCol: Rgba;
    }> = [];

    for (const { s, si, segments } of ordered) {
      const hex = SERIES_PALETTE[si % SERIES_PALETTE.length]!;
      const valCol = parseHex(hex, 200);
      const dotCol = parseHex(hex, 235);
      const microOffset = series.length > 1 ? ((si % 3) - 1) * 1.4 : 0;
      const peakXs = seriesPeakXs.get(si) ?? [];
      const endX = xOf(s.points[s.points.length - 1]!.ts);

      // Start-point value badge (at the series's first observed point before the first vertical guide)
      const firstPt = segments[0]?.[0];
      if (
        firstPt &&
        endX - firstPt.x >= 56 &&
        firstGuideX - firstPt.x >= 56 &&
        !peakXs.some((px) => Math.abs(firstPt.x - px) < 56)
      ) {
        const fy = Math.max(plotTop, Math.min(plotBottom, firstPt.y + microOffset));
        const text = `${Math.round(firstPt.pct)}%`;
        const tw = text.length * charW;
        const pos = tryPlaceLabel(placedBoxes, firstPt.x, fy, tw, charH, labelBounds, [
          { dx: 4, dy: -charH - 8 },
          { dx: 4, dy: 9 },
        ]);
        if (pos) {
          placedValues.push({ dotX: firstPt.x, dotY: fy, posX: pos.x, posY: pos.y, text, tw, valCol, dotCol });
        }
      }

      for (const tickTs of guideTickTimestamps) {
        const tx = xOf(tickTs);
        if (tx < plotLeft + 18 || tx > plotRight - 42) continue;
        if (peakXs.some((px) => Math.abs(tx - px) < 56)) continue;
        // Find non-reset segment covering tickTs
        let interpPct: number | null = null;
        for (const seg of segments) {
          for (let i = 1; i < seg.length; i++) {
            const a = seg[i - 1]!;
            const b = seg[i]!;
            if (b.resetDrop || b.ts <= a.ts) continue;
            if (tickTs >= a.ts && tickTs <= b.ts) {
              const frac = (tickTs - a.ts) / (b.ts - a.ts);
              interpPct = a.pct + (b.pct - a.pct) * frac;
              break;
            }
          }
          if (interpPct != null) break;
        }
        if (interpPct == null) continue;

        const ty = Math.max(plotTop, Math.min(plotBottom, yOf(interpPct) + microOffset));
        const text = `${Math.round(interpPct)}%`;
        const tw = text.length * charW;
        const pos = tryPlaceLabel(placedBoxes, tx, ty, tw, charH, labelBounds, [
          { dx: -tw / 2, dy: -charH - 8 },
          { dx: -tw / 2, dy: 9 },
        ]);
        if (pos) {
          placedValues.push({ dotX: tx, dotY: ty, posX: pos.x, posY: pos.y, text, tw, valCol, dotCol });
        }
      }
    }

    // Two-pass draw: all dots first, then all pills/text so no dot overwrites a pill
    for (const v of placedValues) {
      canvas.drawCircle(v.dotX, v.dotY, 3.6, bg);
      canvas.drawCircle(v.dotX, v.dotY, 2.5, v.dotCol);
    }
    for (const v of placedValues) {
      canvas.fillRoundedRect(v.posX - 4, v.posY - 2, v.tw + 6, charH + 4, 4, pillBg);
      canvas.drawText(v.posX, v.posY, v.text, fontScale, v.valCol);
    }
  }

  // Right-side account panel aligned to each series' last point
  const panelLeft = plotRight + 22;
  const maxTextChars = Math.max(8, Math.floor((pixelWidth - panelLeft - 32) / charW));
  const hasSubLines = panelEntries.some((e) => e.estSubLabel != null);
  const panelMaxY = hasSubLines ? Math.max(plotTop + 8, plotBottom - 26) : plotBottom - 8;
  const { visible, hidden } = layoutPanelY(
    panelEntries,
    plotTop + 8,
    panelMaxY,
    hasSubLines ? 46 : 28,
    hasSubLines ? 38 : 18,
  );
  const estAlertCol: Rgba = { r: 255, g: 95, b: 95, a: 255 };
  const estOkCol: Rgba = { r: 148, g: 163, b: 184, a: 225 };

  for (const entry of visible) {
    // Faint leader line when label nudged away from its curve endpoint
    if (Math.abs(entry.y - entry.endY) > 6 || entry.endX < plotRight - 10) {
      const guideCol: Rgba = { r: entry.color.r, g: entry.color.g, b: entry.color.b, a: 72 };
      canvas.drawSegment(entry.endX + 6, entry.endY, panelLeft - 8, entry.y, 1.4, guideCol);
    }
    // Colored swatch square + line 1: account N.0%(label)
    canvas.fillRoundedRect(panelLeft, entry.y - 6, 12, 12, 2, entry.color);
    const text = fitLabelText(entry, maxTextChars);
    canvas.drawText(panelLeft + 20, entry.y - charH / 2, text, fontScale, entry.color);
    // Line 2 (estimate modes): est. N.0% [exceeded|limited]
    if (entry.estSubLabel) {
      const subText = fitSubLabelText(entry.estSubLabel.text, maxTextChars);
      canvas.drawText(
        panelLeft + 20,
        entry.y + charH / 2 + 5,
        subText,
        fontScale,
        entry.estSubLabel.alert ? estAlertCol : estOkCol,
      );
    }
  }
  if (hidden > 0) {
    canvas.drawText(panelLeft + 20, plotBottom - 8 - charH / 2, `+${hidden} more`, fontScale, axisCol);
  }

  return {
    png: encodePng(pixelWidth, pixelHeight, canvas.data),
    cols: displayCols,
    rows: displayRows,
    pixelWidth,
    pixelHeight,
  };
}

/**
 * Render `asx usage chart` as a terminal inline image escape sequence (Kitty or iTerm2).
 * Returns null if there are no in-range points or protocol is 'none'.
 */
export function renderPixelChart(
  points: UsagePoint[],
  from: number,
  to: number,
  cols: number,
  height: number,
  protocol: ImageProtocol,
  windowOrOpts?: string | PixelChartOptions,
  placement?: { id: number; placementId?: number; noCursorMove?: boolean },
): string | null {
  if (protocol === 'none') return null;
  const rendered = renderChartPng(points, from, to, cols, height, windowOrOpts);
  if (!rendered) return null;
  return protocol === 'kitty'
    ? encodeKittyPng(rendered.png, rendered.cols, rendered.rows, undefined, placement)
    : encodeIterm2Png(rendered.png, rendered.cols, rendered.rows);
}
