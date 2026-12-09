// TSPL raster for TSC label / barcode printers (TE244, TE200, TTP-244 …).
//
// These printers speak TSC's own label language, TSPL, and ignore ESC/POS:
// Windows says the job printed and no label comes out (Herbmate, 2026-12-09,
// TSC TE244 on 100 × 100 mm labels). In raster mode every receipt this app
// makes is already pictures — GS v 0 bands, ESC a alignment, LF feeds, GS FF
// between label pages and a GS V cut — so for a TSC printer that finished job
// is replayed onto rows (starGraphic's escPosToPages) and sent as TSPL
// BITMAP labels instead ("TSPL/TSPL2 Programming Language", BITMAP / SIZE /
// PRINT).
//
// One picture page = one label. A page taller than one label continues on
// the next label(s). Text in the job (only the ESC/POS text mode makes any) is
// skipped: a TSC printer has no ESC/POS font, which is why it always prints
// raster.
//
// NB: in TSPL BITMAP data a 0 bit prints a dot and a 1 bit stays white — the
// opposite of ESC/POS GS v 0 — so every byte is inverted.

"use strict";

const { escPosToPages } = require("./starGraphic");

// A page this many rows past one label is clipped instead of spilling a
// near-empty extra label (rounding at capture: an 800-dot label can come back
// 801–806 rows tall).
const CLIP_SLACK_ROWS = 16;

const blankRow = (r) => r.every((x) => x === 0);

// Split pages into labels of at most labelRows rows each. Trailing blank rows
// of a page (the job's feed lines before its cut) are dropped; leading ones are
// the page's own top margin and stay.
function toLabels(pages, labelRows) {
  const labels = [];
  pages.forEach((rows) => {
    let end = rows.length;
    while (end > 0 && blankRow(rows[end - 1])) end--;
    if (end === 0) return; // nothing inked on this page
    const inked = rows.slice(0, end);
    if (inked.length <= labelRows + CLIP_SLACK_ROWS) {
      labels.push(inked.slice(0, labelRows));
      return;
    }
    for (let y = 0; y < inked.length; y += labelRows) {
      const part = inked.slice(y, y + labelRows);
      if (part.some((r) => !blankRow(r))) labels.push(part);
    }
  });
  return labels;
}

// TSPL commands for labels of rows. opts:
//   widthMM, heightMM — the label (SIZE)
//   gapMM             — optional GAP; left out = the gap the printer is set
//                       to (its own calibration / the TSC driver's last job)
function encode(labels, opts) {
  const crlf = "\r\n";
  const parts = [];
  const text = (s) => parts.push(Buffer.from(s + crlf, "latin1"));
  text(`SIZE ${opts.widthMM} mm,${opts.heightMM} mm`);
  if (opts.gapMM !== null && opts.gapMM !== undefined && opts.gapMM !== "" && Number(opts.gapMM) >= 0) {
    text(`GAP ${opts.gapMM} mm,0 mm`);
  }
  labels.forEach((rows) => {
    const bpr = rows[0].length;
    const data = Buffer.alloc(bpr * rows.length);
    rows.forEach((row, y) => {
      for (let x = 0; x < bpr; x++) data[y * bpr + x] = ~row[x] & 0xff;
    });
    text("CLS");
    parts.push(Buffer.from(`BITMAP 0,0,${bpr},${rows.length},0,`, "latin1"), data, Buffer.from(crlf, "latin1"));
    text("PRINT 1,1");
  });
  return Buffer.concat(parts);
}

// A finished ESC/POS raster job as the same pictures in TSPL. opts:
//   widthDots — the printhead width the job was rasterised at (RASTER_WIDTH)
//   widthMM   — label width; default widthDots / dotsPerMM
//   heightMM  — label height; default the width (square labels)
//   dotsPerMM — 8 for 203 dpi (TE244), 12 for 300 dpi
//   gapMM     — optional, see encode
// Returns null when the job has no pictures (ESC/POS text only).
function fromEscPos(buf, opts) {
  const dotsPerMM = Number(opts.dotsPerMM) > 0 ? Number(opts.dotsPerMM) : 8;
  const widthMM = Number(opts.widthMM) > 0 ? Number(opts.widthMM) : Math.round(opts.widthDots / dotsPerMM);
  const heightMM = Number(opts.heightMM) > 0 ? Number(opts.heightMM) : widthMM;
  const labelRows = Math.round(heightMM * dotsPerMM);
  const labels = toLabels(escPosToPages(Buffer.from(buf), opts.widthDots), labelRows);
  if (!labels.length) return null;
  return encode(labels, { widthMM, heightMM, gapMM: opts.gapMM });
}

module.exports = { fromEscPos, toLabels, encode };
