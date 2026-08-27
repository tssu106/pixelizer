/* Pixelizer — fully client-side image pixelation.
 * Pipeline (per image, per {pixelWidth, colors} combo):
 *   1) average-downscale to (pixelWidth × proportional height)
 *   2) reduce to N colors via histogram median-cut, optional Floyd–Steinberg dithering
 *   3) nearest-neighbor upscale back to original size (crisp blocks) — or keep small
 * No network, no libraries. Runs from file:// or any static server.
 */
"use strict";

// ── state ───────────────────────────────────────────────
const images = [];          // { id, name, img, w, h, thumbUrl }
let selectedId = null;
let uid = 0;

const $ = (id) => document.getElementById(id);
const listEl = $("list"), countEl = $("count"), statusEl = $("status");

// ── file input / drag & drop ────────────────────────────
$("file").addEventListener("change", (e) => addFiles(e.target.files));
const drop = $("drop");
["dragenter", "dragover"].forEach((t) =>
  drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add("drag"); }));
["dragleave", "drop"].forEach((t) =>
  drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove("drag"); }));
drop.addEventListener("drop", (e) => addFiles(e.dataTransfer.files));
$("clear").addEventListener("click", () => { images.length = 0; selectedId = null; renderList(); renderPreview(); refreshButtons(); });

function addFiles(fileList) {
  const files = [...fileList].filter((f) => f.type.startsWith("image/"));
  if (!files.length) return;
  let pending = files.length;
  files.forEach((file) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      images.push({ id: ++uid, name: file.name, img, w: img.naturalWidth, h: img.naturalHeight, thumbUrl: url });
      if (selectedId === null) selectedId = uid;
      if (--pending === 0) { renderList(); renderPreview(); refreshButtons(); }
    };
    img.onerror = () => { if (--pending === 0) { renderList(); renderPreview(); refreshButtons(); } };
    img.src = url;
  });
}

function renderList() {
  countEl.textContent = images.length;
  $("clear").hidden = images.length === 0;
  listEl.innerHTML = "";
  images.forEach((it) => {
    const li = document.createElement("li");
    if (it.id === selectedId) li.className = "sel";
    li.innerHTML =
      `<img src="${it.thumbUrl}" alt="">
       <div class="meta"><div class="name">${escapeHtml(it.name)}</div><div class="dim">${it.w}×${it.h}</div></div>
       <span class="rm" title="제거">✕</span>`;
    li.addEventListener("click", (e) => {
      if (e.target.classList.contains("rm")) { removeImage(it.id); return; }
      selectedId = it.id; renderList(); renderPreview();
    });
    listEl.appendChild(li);
  });
}

function removeImage(id) {
  const i = images.findIndex((x) => x.id === id);
  if (i < 0) return;
  URL.revokeObjectURL(images[i].thumbUrl);
  images.splice(i, 1);
  if (selectedId === id) selectedId = images.length ? images[0].id : null;
  renderList(); renderPreview(); refreshButtons();
}

// ── settings ────────────────────────────────────────────
function checkedValues(name) {
  return [...document.querySelectorAll(`input[name="${name}"]:checked`)]
    .map((el) => parseInt(el.value, 10)).filter((n) => n > 0)
    .sort((a, b) => a - b);
}
function getSettings() {
  return {
    pixelWidths: checkedValues("pw"),
    colorCounts: checkedValues("col"),
    dither: $("dither").checked,
    outSize: document.querySelector('input[name="outsize"]:checked').value, // orig | small
    bg: document.querySelector('input[name="bg"]:checked').value,           // white | keep
  };
}

// wire control changes → summary + preview
document.querySelectorAll('input[name="pw"], input[name="col"], #dither, input[name="outsize"], input[name="bg"]')
  .forEach((el) => el.addEventListener("change", () => { updateSummary(); schedulePreview(); refreshButtons(); }));

// "전체" toggle links
document.querySelectorAll(".link[data-all]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const name = btn.dataset.all;
    const boxes = [...document.querySelectorAll(`input[name="${name}"]`)];
    const allOn = boxes.every((b) => b.checked);
    boxes.forEach((b) => (b.checked = !allOn));
    updateSummary(); schedulePreview(); refreshButtons();
  });
});

// custom value adders
function addChip(groupName, value) {
  value = parseInt(value, 10);
  if (!value || value < 2) return;
  const group = $(groupName === "pw" ? "pwGroup" : "colGroup");
  const existing = group.querySelector(`input[value="${value}"]`);
  if (existing) { existing.checked = true; updateSummary(); schedulePreview(); refreshButtons(); return; }
  const label = document.createElement("label");
  label.innerHTML = `<input type="checkbox" name="${groupName}" value="${value}" checked> ${value}`;
  label.querySelector("input").addEventListener("change", () => { updateSummary(); schedulePreview(); refreshButtons(); });
  group.appendChild(label);
  updateSummary(); schedulePreview(); refreshButtons();
}
$("pwAdd").addEventListener("click", () => { addChip("pw", $("pwCustom").value); $("pwCustom").value = ""; });
$("colAdd").addEventListener("click", () => { addChip("col", $("colCustom").value); $("colCustom").value = ""; });

function updateSummary() {
  const s = getSettings();
  const el = $("comboSummary");
  if (!s.pixelWidths.length || !s.colorCounts.length) {
    el.innerHTML = "픽셀 수와 색 수를 각각 <b>1개 이상</b> 선택하세요.";
    return;
  }
  const combos = s.pixelWidths.length * s.colorCounts.length;
  el.innerHTML = `픽셀 <b>${s.pixelWidths.join("·")}</b> × 색 <b>${s.colorCounts.join("·")}</b>
                  = 이미지당 <b>${combos}</b>장${images.length ? ` · 전체 <b>${combos * images.length}</b>장` : ""}`;
}

function refreshButtons() {
  const s = getSettings();
  const ok = images.length > 0 && s.pixelWidths.length > 0 && s.colorCounts.length > 0;
  $("dlOne").disabled = !(ok && selectedId !== null);
  $("dlAll").disabled = !ok;
}

// ── core: pixelate one image with one combo ─────────────
function pixelate(item, pixelWidth, colors, opts) {
  const W = item.w, H = item.h;
  const pw = Math.max(1, Math.min(pixelWidth, W));
  const ph = Math.max(1, Math.round(pw * H / W));

  const sc = document.createElement("canvas"); sc.width = pw; sc.height = ph;
  const sctx = sc.getContext("2d");
  sctx.imageSmoothingEnabled = true; sctx.imageSmoothingQuality = "high";
  sctx.clearRect(0, 0, pw, ph);
  sctx.drawImage(item.img, 0, 0, pw, ph);

  const idata = sctx.getImageData(0, 0, pw, ph);
  quantize(idata, colors, opts.dither, opts.bg);
  sctx.putImageData(idata, 0, 0);

  const out = document.createElement("canvas");
  if (opts.outSize === "small") { out.width = pw; out.height = ph; }
  else { out.width = W; out.height = H; }
  const octx = out.getContext("2d");
  octx.imageSmoothingEnabled = false;
  octx.drawImage(sc, 0, 0, out.width, out.height);
  return out;
}

// reduce ImageData to N colors in place
function quantize(idata, numColors, dither, bg) {
  const data = idata.data, W = idata.width, H = idata.height;
  const keepAlpha = bg === "keep";
  // flatten alpha onto white unless keeping transparency
  if (!keepAlpha) {
    for (let i = 0; i < data.length; i += 4) {
      const a = data[i + 3];
      if (a < 255) {
        const k = a / 255;
        data[i]     = Math.round(data[i]     * k + 255 * (1 - k));
        data[i + 1] = Math.round(data[i + 1] * k + 255 * (1 - k));
        data[i + 2] = Math.round(data[i + 2] * k + 255 * (1 - k));
        data[i + 3] = 255;
      }
    }
  }

  const palette = buildPalette(data, numColors, keepAlpha);
  const cache = new Map();
  const nearest = (r, g, b) => {
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    let idx = cache.get(key);
    if (idx === undefined) { idx = nearestSlow(palette, r, g, b); cache.set(key, idx); }
    return idx;
  };

  if (!dither) {
    for (let i = 0; i < data.length; i += 4) {
      if (keepAlpha && data[i + 3] < 8) continue;   // leave transparent pixels alone
      const c = palette[nearest(data[i], data[i + 1], data[i + 2])];
      data[i] = c[0]; data[i + 1] = c[1]; data[i + 2] = c[2];
    }
    return;
  }

  // Floyd–Steinberg on a float buffer
  const buf = new Float32Array(W * H * 3);
  for (let p = 0, q = 0; p < data.length; p += 4, q += 3) { buf[q] = data[p]; buf[q + 1] = data[p + 1]; buf[q + 2] = data[p + 2]; }
  const at = (x, y) => (y * W + x) * 3;
  const clamp = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const p4 = (y * W + x) * 4;
      if (keepAlpha && data[p4 + 3] < 8) continue;
      const o = at(x, y);
      const r = clamp(buf[o]), g = clamp(buf[o + 1]), b = clamp(buf[o + 2]);
      const c = palette[nearest(r | 0, g | 0, b | 0)];
      const er = r - c[0], eg = g - c[1], eb = b - c[2];
      data[p4] = c[0]; data[p4 + 1] = c[1]; data[p4 + 2] = c[2];
      const spread = (dx, dy, f) => {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || xx >= W || yy < 0 || yy >= H) return;
        const oo = at(xx, yy); buf[oo] += er * f; buf[oo + 1] += eg * f; buf[oo + 2] += eb * f;
      };
      spread(1, 0, 7 / 16); spread(-1, 1, 3 / 16); spread(0, 1, 5 / 16); spread(1, 1, 1 / 16);
    }
  }
}

// histogram-based median cut → palette of [r,g,b]
function buildPalette(data, numColors, keepAlpha) {
  const bins = new Map();
  for (let i = 0; i < data.length; i += 4) {
    if (keepAlpha && data[i + 3] < 8) continue;
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    let e = bins.get(key);
    if (!e) { e = { c: 0, r: 0, g: 0, b: 0 }; bins.set(key, e); }
    e.c++; e.r += r; e.g += g; e.b += b;
  }
  let entries = [];
  bins.forEach((e) => entries.push({ r: e.r / e.c, g: e.g / e.c, b: e.b / e.c, count: e.c }));
  if (!entries.length) return [[0, 0, 0]];
  numColors = Math.max(1, Math.min(numColors, entries.length));

  let boxes = [entries];
  while (boxes.length < numColors) {
    let bi = -1, best = -1, ch = "r";
    for (let i = 0; i < boxes.length; i++) {
      const bx = boxes[i]; if (bx.length < 2) continue;
      let rmin = 255, rmax = 0, gmin = 255, gmax = 0, bmin = 255, bmax = 0;
      for (const e of bx) {
        if (e.r < rmin) rmin = e.r; if (e.r > rmax) rmax = e.r;
        if (e.g < gmin) gmin = e.g; if (e.g > gmax) gmax = e.g;
        if (e.b < bmin) bmin = e.b; if (e.b > bmax) bmax = e.b;
      }
      const rr = rmax - rmin, gr = gmax - gmin, br = bmax - bmin;
      const m = Math.max(rr, gr, br);
      if (m > best) { best = m; bi = i; ch = rr >= gr && rr >= br ? "r" : (gr >= br ? "g" : "b"); }
    }
    if (bi < 0) break;
    const bx = boxes[bi];
    bx.sort((a, b) => a[ch] - b[ch]);
    const total = bx.reduce((s, e) => s + e.count, 0);
    let acc = 0, mid = 0;
    for (mid = 0; mid < bx.length; mid++) { acc += bx[mid].count; if (acc >= total / 2) break; }
    mid = Math.max(1, Math.min(bx.length - 1, mid + 1));
    boxes.splice(bi, 1, bx.slice(0, mid), bx.slice(mid));
  }

  return boxes.map((bx) => {
    let sr = 0, sg = 0, sb = 0, ct = 0;
    for (const e of bx) { sr += e.r * e.count; sg += e.g * e.count; sb += e.b * e.count; ct += e.count; }
    return [Math.round(sr / ct), Math.round(sg / ct), Math.round(sb / ct)];
  });
}

function nearestSlow(pal, r, g, b) {
  let bi = 0, bd = Infinity;
  for (let i = 0; i < pal.length; i++) {
    const c = pal[i], dr = r - c[0], dg = g - c[1], db = b - c[2];
    const d = dr * dr + dg * dg + db * db;
    if (d < bd) { bd = d; bi = i; }
  }
  return bi;
}

// ── preview (selected image, first checked combo) ───────
let previewTimer = null;
function schedulePreview() { clearTimeout(previewTimer); previewTimer = setTimeout(renderPreview, 120); }

function renderPreview() {
  const item = images.find((x) => x.id === selectedId);
  const hasImg = !!item;
  $("empty").hidden = hasImg;
  $("preview").hidden = !hasImg;
  if (!hasImg) return;

  drawToCanvas($("origCanvas"), item.img, item.w, item.h);
  $("origDim").textContent = `${item.w}×${item.h}`;

  const s = getSettings();
  if (!s.pixelWidths.length || !s.colorCounts.length) {
    const c = $("outCanvas"); c.getContext("2d").clearRect(0, 0, c.width, c.height);
    $("outDim").textContent = "조합 선택 필요";
    return;
  }
  const pw = s.pixelWidths[0], col = s.colorCounts[0];
  const out = pixelate(item, pw, col, s);
  const oc = $("outCanvas"); oc.width = out.width; oc.height = out.height;
  oc.getContext("2d").drawImage(out, 0, 0);
  $("outDim").textContent = `${pw}px / ${col}색  (미리보기 · 첫 조합)`;
}

function drawToCanvas(canvas, img, w, h) {
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, w, h); ctx.drawImage(img, 0, 0, w, h);
}

// ── export ──────────────────────────────────────────────
$("dlOne").addEventListener("click", () => exportImages([images.find((x) => x.id === selectedId)]));
$("dlAll").addEventListener("click", () => exportImages(images));

async function exportImages(items) {
  items = items.filter(Boolean);
  const s = getSettings();
  if (!items.length || !s.pixelWidths.length || !s.colorCounts.length) return;

  const jobs = [];
  for (const it of items)
    for (const pw of s.pixelWidths)
      for (const col of s.colorCounts)
        jobs.push({ it, pw, col });

  setStatus(`변환 중… 0 / ${jobs.length}`, "busy", 0);
  const files = [];
  for (let i = 0; i < jobs.length; i++) {
    const { it, pw, col } = jobs[i];
    const canvas = pixelate(it, pw, col, s);
    const blob = await canvasToBlob(canvas);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    files.push({ name: outName(it.name, pw, col, s), data: bytes });
    setStatus(`변환 중… ${i + 1} / ${jobs.length}`, "busy", (i + 1) / jobs.length);
    await Promise.resolve();
  }

  if (files.length === 1) {
    downloadBlob(new Blob([files[0].data], { type: "image/png" }), files[0].name);
  } else {
    const zip = makeZip(files);
    const base = items.length === 1 ? stripExt(items[0].name) : "pixelized";
    downloadBlob(zip, `${base}_${files.length}장.zip`);
  }
  setStatus(`완료 · ${files.length}장 저장`, "done", 1);
}

function outName(name, pw, col, s) {
  const tag = `_pix${pw}_c${col}${s.dither ? "_d" : ""}${s.outSize === "small" ? "_sm" : ""}`;
  return `${stripExt(name)}${tag}.png`;
}
const stripExt = (n) => n.replace(/\.[^.]+$/, "");

function canvasToBlob(canvas) {
  return new Promise((res) => canvas.toBlob((b) => res(b), "image/png"));
}
function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = filename; document.body.appendChild(a); a.click();
  a.remove(); setTimeout(() => URL.revokeObjectURL(url), 4000);
}
function setStatus(text, cls, frac) {
  statusEl.className = "status" + (cls ? " " + cls : "");
  const bar = frac != null ? `<div class="progress"><i style="width:${Math.round(frac * 100)}%"></i></div>` : "";
  statusEl.innerHTML = escapeHtml(text) + bar;
}

// ── minimal ZIP (store, no compression) ─────────────────
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(u8) { let c = ~0; for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 0xff] ^ (c >>> 8); return (~c) >>> 0; }

function makeZip(files) {
  const enc = new TextEncoder();
  const parts = [], central = [];
  let offset = 0;
  for (const f of files) {
    const nameB = enc.encode(f.name);
    const crc = crc32(f.data), size = f.data.length;
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0, true);
    lh.setUint16(8, 0, true); lh.setUint16(10, 0, true); lh.setUint16(12, 0, true);
    lh.setUint32(14, crc, true); lh.setUint32(18, size, true); lh.setUint32(22, size, true);
    lh.setUint16(26, nameB.length, true); lh.setUint16(28, 0, true);
    parts.push(new Uint8Array(lh.buffer), nameB, f.data);

    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true); cd.setUint16(4, 20, true); cd.setUint16(6, 20, true);
    cd.setUint16(8, 0, true); cd.setUint16(10, 0, true); cd.setUint16(12, 0, true); cd.setUint16(14, 0, true);
    cd.setUint32(16, crc, true); cd.setUint32(20, size, true); cd.setUint32(24, size, true);
    cd.setUint16(28, nameB.length, true); cd.setUint16(30, 0, true); cd.setUint16(32, 0, true);
    cd.setUint16(34, 0, true); cd.setUint16(36, 0, true); cd.setUint32(38, 0, true); cd.setUint32(42, offset, true);
    central.push(new Uint8Array(cd.buffer), nameB);
    offset += 30 + nameB.length + size;
  }
  let centralSize = 0; for (const c of central) centralSize += c.length;
  const eocd = new DataView(new ArrayBuffer(22));
  eocd.setUint32(0, 0x06054b50, true); eocd.setUint16(4, 0, true); eocd.setUint16(6, 0, true);
  eocd.setUint16(8, files.length, true); eocd.setUint16(10, files.length, true);
  eocd.setUint32(12, centralSize, true); eocd.setUint32(16, offset, true); eocd.setUint16(20, 0, true);
  return new Blob([...parts, ...central, new Uint8Array(eocd.buffer)], { type: "application/zip" });
}

// ── utils ───────────────────────────────────────────────
function escapeHtml(s) { return s.replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m])); }

// init
updateSummary(); refreshButtons();
