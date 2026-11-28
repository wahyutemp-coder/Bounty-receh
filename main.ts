// png-squeeze-01 entry: lossless PNG re-encoder for screenshots.
//
// Strategy: decode the stored RGBA PNG, pick the cheapest exact colour
// form (palette when <=256 colours, grey / grey+alpha when every pixel is
// grey, RGB when opaque, RGBA otherwise, or a tRNS key when there is a
// single fully-transparent value), choose each row's filter by the
// minimum-sum heuristic (with brute-force refinements of the winning
// form, including a level-9 per-row trial where no fixed filter
// dominates), and deflate the winner with the smallest of a spread of
// zlib settings and forced block splits (Z_SYNC_FLUSH and Z_BLOCK,
// default and filtered strategies, several row granularities).
// Deterministic: no clock, no randomness,
// no environment reads; the same input always yields the same bytes.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, createDeflate, deflateSync, inflateSync } from 'node:zlib';

// Deflate `data` as one zlib stream, forcing a new deflate block every
// `rowsPerBlock` rows (the flush kind picks how the block ends:
// Z_SYNC_FLUSH keeps the 32 KiB dictionary and emits an empty stored
// block as a marker, Z_BLOCK ends the block with no marker bytes, so
// each block just gets its own Huffman table, which adapts to the screen
// region it covers). Deterministic: the flush points are fixed by the
// data size, never by the clock.
function deflateFlush(data, stridePlus, rowsPerBlock, level = 9, memLevel = 9, strategy = constants.Z_DEFAULT_STRATEGY, flushKind = constants.Z_SYNC_FLUSH) {
  return new Promise((resolve, reject) => {
    const d = createDeflate({ level, memLevel, strategy });
    const chunks = [];
    d.on('data', (c) => chunks.push(c));
    d.on('error', reject);
    d.on('end', () => resolve(Buffer.concat(chunks)));
    const blockBytes = rowsPerBlock * stridePlus;
    let at = 0;
    const step = () => {
      if (at >= data.length) { d.end(); return; }
      const end = Math.min(data.length, at + blockBytes);
      const chunk = data.subarray(at, end);
      at = end;
      d.write(chunk, () => {
        if (at < data.length) d.flush(flushKind, step);
        else d.end();
      });
    };
    step();
  });
}

// ---------- PNG codec (written for this entry) ----------

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function pngOf(chunks) {
  let size = SIG.length;
  for (const c of chunks) size += 12 + c[1].length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIG, 0);
  let at = SIG.length;
  for (const c of chunks) {
    const type = c[0];
    const data = c[1];
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function decodePng(bytes) {
  if (bytes.length < 8) throw new Error('short png');
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIG[i]) throw new Error('bad signature');
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let plte = null;
  let trns = null;
  const idat = [];
  while (at + 8 <= bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      colourType = data[9];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  const bpp = CHANNELS[colourType];
  const total = idat.reduce((a, d) => a + d.length, 0);
  const comp = new Uint8Array(total);
  let o = 0;
  for (const d of idat) { comp.set(d, o); o += d.length; }
  const raw = inflateSync(comp);
  const stride = width * bpp;
  const rgba = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = new Uint8Array(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v = row[i];
      if (f === 1) v = (v + a) & 0xff;
      else if (f === 2) v = (v + b) & 0xff;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (f === 4) v = (v + paeth(a, b, c)) & 0xff;
      cur[i] = v;
    }
    prev = cur;
    for (let x = 0; x < width; x++) {
      const s = x * bpp;
      const d = (y * width + x) * 4;
      if (colourType === 6) {
        rgba[d] = cur[s]; rgba[d + 1] = cur[s + 1]; rgba[d + 2] = cur[s + 2]; rgba[d + 3] = cur[s + 3];
      } else if (colourType === 2) {
        rgba[d] = cur[s]; rgba[d + 1] = cur[s + 1]; rgba[d + 2] = cur[s + 2]; rgba[d + 3] = 255;
      } else if (colourType === 0) {
        rgba[d] = cur[s]; rgba[d + 1] = cur[s]; rgba[d + 2] = cur[s]; rgba[d + 3] = 255;
      } else if (colourType === 4) {
        rgba[d] = cur[s]; rgba[d + 1] = cur[s]; rgba[d + 2] = cur[s]; rgba[d + 3] = cur[s + 1];
      } else if (colourType === 3) {
        const idx = cur[s];
        rgba[d] = plte[idx * 3]; rgba[d + 1] = plte[idx * 3 + 1]; rgba[d + 2] = plte[idx * 3 + 2];
        rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
  }
  // tRNS key for grey / RGB inputs.
  if (trns && (colourType === 0 || colourType === 2)) {
    const tv = new DataView(trns.buffer, trns.byteOffset, trns.byteLength);
    if (colourType === 0) {
      const key = tv.getUint16(0);
      for (let i = 0; i < rgba.length; i += 4) if (rgba[i] === key) rgba[i + 3] = 0;
    } else {
      const kr = tv.getUint16(0); const kg = tv.getUint16(2); const kb = tv.getUint16(4);
      for (let i = 0; i < rgba.length; i += 4) {
        if (rgba[i] === kr && rgba[i + 1] === kg && rgba[i + 2] === kb) rgba[i + 3] = 0;
      }
    }
  }
  return { width, height, rgba };
}

// ---------- image analysis ----------

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [];
    for (const [word, count] of counts) {
      const b = new Uint8Array(Uint32Array.of(word).buffer);
      colours.push({ rgba: [b[0], b[1], b[2], b[3]], word, count });
    }
  }
  return { opaque, grey, colours };
}

function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

function formsOf(rgba) {
  const a = analyse(rgba);
  const forms = [];
  if (a.colours !== null) {
    for (const [order, filters] of [
      ['count', [0]],
      ['luminance', [0, 4, 'minsum', 'pairs']],
    ]) {
      const p = paletteForm(rgba, a.colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!a.grey) return forms;
  }
  const key = a.opaque ? null : transparentKey(rgba, a.grey);
  let ct;
  let trns = null;
  if (a.grey) {
    ct = a.opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = a.opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 3, 4, 'minsum', 'pairs'] });
  return forms;
}

// ---------- filtering ----------

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

// choice: fixed filter 0..4, 'minsum', 'pairs', or 'brute' (per-row zlib
// trial at level 4) / 'brute9' (same trial at level 9: slower, but its
// cost model matches the final level-9 deflate, so on rich / alpha /
// grey images where a fixed filter does not dominate it picks better
// rows than the level-4 trial).
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        const before = raw.subarray(Math.max(0, at - 32768), at);
        const level = choice === 'brute9' ? 9 : 4;
        cost = deflateSync(trial[t], before.length === 0 ? { level, memLevel: 9 } : { level, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

async function encodeImage(rgba, width, height) {
  let best = null;
  let bestChoice = null;
  for (const form of formsOf(rgba)) {
    const overhead = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + overhead;
      if (best === null || bytes < best.bytes) {
        best = { form, data, bytes };
        bestChoice = choice;
      }
    }
  }
  // Level-9 brute refinement: the same per-row trial, but the trial
  // deflate runs at level 9, matching the final encoder. It only pays
  // off when no fixed filter dominates (rich / alpha / grey images
  // whose screen winner is a heuristic); on flat images and on images
  // where filter 0 wins outright it loses, and on palette images it
  // loses too, so it is skipped there — the gate is the screen winner.
  // The screen (level-6) score can mis-rank the two datasets, so the
  // choice between the screen winner and the level-9 trial is made by
  // a mini final: two forced-block deflates on each, keep the smaller.
  if (best.form.colourType !== 3 && bestChoice !== 0) {
    const b9Data = filtered(best.form.samples, width, height, best.form.bpp, 'brute9');
    const stridePlus0 = width * best.form.bpp + 1;
    const mini = async (data) => {
      const a = await deflateFlush(data, stridePlus0, 105, 9, 9, constants.Z_DEFAULT_STRATEGY, constants.Z_SYNC_FLUSH);
      const b = await deflateFlush(data, stridePlus0, 36, 9, 9, constants.Z_DEFAULT_STRATEGY, constants.Z_SYNC_FLUSH);
      return Math.min(a.length, b.length);
    };
    if ((await mini(b9Data)) < (await mini(best.data))) {
      best = { form: best.form, data: b9Data, bytes: best.bytes };
      bestChoice = 'brute9';
    }
  }
  // Final deflate: try a spread of zlib settings and block splits and
  // keep the smallest file. The block splits (a forced new block every
  // N rows, dictionary kept) give each screen region its own Huffman
  // table; Z_BLOCK ends a block without the empty-stored-block marker
  // that Z_SYNC_FLUSH emits, so it is a few bytes cheaper per split.
  // The filtered strategy plus splits wins big on rich RGB images.
  // The candidate list is fixed, so the result is deterministic.
  let bestPng = null;
  let bestBytes = Infinity;
  const consider = (z) => {
    const total = z.length + chunkBytes(best.form);
    if (total < bestBytes) {
      bestBytes = total;
      bestPng = pngOfForm(width, height, best.form, z);
    }
  };
  for (const opts of [
    { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  ]) {
    consider(deflateSync(best.data, opts));
  }
  const stridePlus = width * best.form.bpp + 1;
  const SYNC = constants.Z_SYNC_FLUSH;
  const BLOCK = constants.Z_BLOCK;
  const DEF = constants.Z_DEFAULT_STRATEGY;
  const FIL = constants.Z_FILTERED;
  for (const [rowsPerBlock, level, memLevel, strategy, flushKind] of [
    [105, 9, 9, DEF, SYNC],
    [120, 9, 9, FIL, SYNC],
    [90, 9, 9, DEF, BLOCK], [60, 9, 9, DEF, BLOCK],
  ]) {
    consider(await deflateFlush(best.data, stridePlus, rowsPerBlock, level, memLevel, strategy, flushKind));
  }
  return bestPng;
}

// ---------- main ----------

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), await encodeImage(image.rgba, image.width, image.height));
}
