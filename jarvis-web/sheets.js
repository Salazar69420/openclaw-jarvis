// Spreadsheets for Jarvis: open an Excel/CSV file, browse it on the HUD, analyse it, change it, save it back.
// ExcelJS reads and writes the file (keeps formatting); HyperFormula is the live calculation engine, so
// every formula Jarvis writes is evaluated at once and the owner sees real results on the screen.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ExcelJS = require('exceljs');
const JSZip = require('jszip');
const { HyperFormula } = require('hyperformula');

const MAX_ROWS = 20000, MAX_COLS = 120;
const books = new Map(); // id -> { id, name, file, wb, hf, changed, ts }

// ---- A1 helpers
const colLetter = n => { let s = ''; for (n++; n; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + (n - 1) % 26) + s; return s; };
const colIndex = s => { let n = 0; for (const ch of String(s).toUpperCase().replace(/[^A-Z]/g, '')) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };
const addr = (r, c) => colLetter(c) + (r + 1);
function parseCell(a) { const m = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/.exec(String(a).trim()); if (!m) throw new Error(`"${a}" is not a cell like B2`); return { row: +m[2] - 1, col: colIndex(m[1]) }; }
/** "B2", "B2:D9", "C:C", "C", "3:5" -> zero-based box, clipped to the sheet's used size. */
function parseRange(a, dims) {
  const s = String(a || '').trim().replace(/\$/g, '');
  const [x, y = x] = s.split(':');
  const one = t => { const m = /^([A-Za-z]{0,3})(\d{0,7})$/.exec(t); if (!m || (!m[1] && !m[2])) throw new Error(`"${a}" is not a range like A1:D20`); return { col: m[1] ? colIndex(m[1]) : null, row: m[2] ? +m[2] - 1 : null }; };
  const p = one(x), q = one(y);
  const r0 = Math.min(p.row ?? 0, q.row ?? 0), r1 = Math.max(p.row ?? dims.height - 1, q.row ?? dims.height - 1);
  const c0 = Math.min(p.col ?? 0, q.col ?? 0), c1 = Math.max(p.col ?? dims.width - 1, q.col ?? dims.width - 1);
  return { r0, c0, r1: Math.max(r0, r1), c1: Math.max(c0, c1) };
}
const rangeText = b => (b.r0 === b.r1 && b.c0 === b.c1 ? addr(b.r0, b.c0) : `${addr(b.r0, b.c0)}:${addr(b.r1, b.c1)}`);

// ---- values and number formats
const isErr = v => v && typeof v === 'object' && 'type' in v && 'value' in v;
const serialOf = d => d.getTime() / 86400000 + 25569; // JS date -> Excel serial
const dateOf = n => new Date(Math.round((n - 25569) * 86400000));
const isDateFmt = f => !!f && !/^general$/i.test(f) && /[ymdh]/i.test(String(f).replace(/\[[^\]]*\]|"[^"]*"|\\./g, '').replace(/am\/pm/i, 'h'));
function show(v, numFmt) {
  if (v == null || v === '') return '';
  if (isErr(v)) return v.value;
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v !== 'number') return String(v);
  const f = String(numFmt || 'General');
  if (isDateFmt(f)) {
    const d = dateOf(v), plain = f.replace(/\[[^\]]*\]|"[^"]*"/g, '');
    const hasDate = /[yd]/i.test(plain) || /m{3,}/i.test(plain) || /(^|[^h:])m{1,2}([^:]|$)/i.test(plain), hasTime = /h/i.test(plain);
    const dd = d.toLocaleDateString('en-CA', { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric' });
    const tt = d.toLocaleTimeString('en-CA', { timeZone: 'UTC', hour: 'numeric', minute: '2-digit' });
    return hasDate && hasTime ? `${dd} ${tt}` : hasTime && v < 1 ? tt : dd;
  }
  const sec = f.split(';')[0];
  if (sec.includes('%')) return (v * 100).toFixed(((sec.match(/\.(0+)/) || [])[1] || '').length) + '%';
  if (/^general$/i.test(sec) || sec === '@') return String(+v.toPrecision(11));
  if (/E\+/i.test(sec)) return v.toExponential(((sec.match(/\.([0#]+)/) || [])[1] || '').length).replace('e', 'E');
  let [int, frac] = Math.abs(v).toFixed(((sec.match(/\.([0#]+)/) || [])[1] || '').length).split('.');
  if (sec.includes(',')) int = int.replace(/\B(?=(\d{3})+$)/g, ',');
  const cur = sec.match(/\[\$([^\]-]*)[^\]]*\]|("?)([$€£₹])\2/) || [];
  const s = (v < 0 ? '-' : '') + (cur[1] || cur[3] || '') + int + (frac ? '.' + frac : '');
  return s;
}
const numberish = t => /^\s*[-+(]?[$€£₹]?\s*\.?\d/.test(t) || /^\s*(true|false)\s*$/i.test(t);
/** Formula text the engine can read: drop Excel's _xlfn. prefixes, and treat a link to another workbook that has a sheet of the same name here ([1]Settings!B6) as this workbook's own sheet. */
/** Excel tables, so table references (Apps[Status], [@Unit]) can be turned into plain ranges the engine understands. */
function tablesOf(wb) {
  const out = new Map();
  for (const ws of wb.worksheets) for (const t of (ws.model && ws.model.tables) || []) {
    const ref = String(t.tableRef || t.ref || ''), m = /^([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(ref);
    if (!m || !t.name) continue;
    const c0 = colIndex(m[1]), c1 = colIndex(m[3]), r0 = +m[2], r1 = +m[4], cols = new Map();
    for (let c = c0; c <= c1; c++) { const h = ws.getCell(r0, c + 1).value; if (h != null) cols.set(String(h).trim().toLowerCase(), c); }
    out.set(t.name.toLowerCase(), { name: t.name, sheet: ws.name, r0, r1, c0, c1, cols });
  }
  return out;
}
const qs = n => (/^[A-Za-z_][A-Za-z0-9_.]*$/.test(n) ? n : "'" + n.replace(/'/g, "''") + "'");
function tableRefs(f, tables, sheet, row) {
  if (!tables || !tables.size || f.indexOf('[') < 0) return f;
  const colOf = (t, c) => t.cols.get(String(c).replace(/^\[|\]$/g, '').replace(/'(.)/g, '$1').trim().toLowerCase());
  const own = [...tables.values()].find(t => t.sheet === sheet && row > t.r0 && row <= t.r1 + 2000);
  return f.split(/("(?:[^"]|"")*")/).map((part, i) => (i % 2 ? part : part
    // Table[[#This Row],[Col]] and Table[@Col] / [@Col] / [@[Col]]: the same row of that column
    .replace(/(?:([A-Za-z_][\w.]*)?\[\[#This Row\],\s*(\[[^\]]+\])\]|([A-Za-z_][\w.]*)?\[@\[?([^\]\[]+)\]?\])/gi, (m, t1, c1, t2, c2) => {
      const t = (t1 || t2) ? tables.get(String(t1 || t2).toLowerCase()) : own, c = t && colOf(t, c1 || c2);
      return t && c != null ? `${t.sheet === sheet ? '' : qs(t.sheet) + '!'}$${colLetter(c)}${row}` : m;
    })
    // Table[Col]: the whole data column (with room for rows added later)
    .replace(/([A-Za-z_][\w.]*)\[(\[?[^\[\]#@]+\]?)\]/g, (m, tn, c) => {
      const t = tables.get(tn.toLowerCase()), k = t && colOf(t, c);
      if (!t || k == null) return m;
      return `${qs(t.sheet)}!$${colLetter(k)}$${t.r0 + 1}:$${colLetter(k)}$${Math.min(MAX_ROWS, t.r1 + 2000)}`;
    }))).join('');
}
function forEngine(f, local, st, tables, sheet, row) {
  return tableRefs(f, tables, sheet, row).replace(/_xl(fn|ws|pm)\./g, '')
    .replace(/'\[\d+\]([^']+)'!/g, (m, n) => (local.has(n) ? (st.links++, `'${n}'!`) : m))
    .replace(/\[\d+\]([A-Za-z0-9_.]+)!/g, (m, n) => (local.has(n) ? (st.links++, n + '!') : m));
}
/** Newer Excel functions must carry the _xlfn. prefix inside the file, or Excel shows #NAME?. */
const xlfn = f => f.split(/("(?:[^"]|"")*")/).map((part, i) => (i % 2 ? part : part.replace(/(?<![A-Za-z0-9_.])(IFS|MAXIFS|MINIFS|SWITCH|XLOOKUP|XMATCH|TEXTJOIN|CONCAT|IFNA|DAYS|XOR|ISFORMULA|NUMBERVALUE)\(/g, '_xlfn.$1('))).join('');
/** What a cell holds, as HyperFormula wants it. */
function rawOf(cell) {
  let v = cell.value;
  if (v == null) return null;
  if (v instanceof Date) return serialOf(v);
  if (typeof v === 'object') {
    if (v.formula || v.sharedFormula) { const f = cell.formula || v.formula; return f ? '=' + String(f).replace(/^=/, '') : (v.result instanceof Date ? serialOf(v.result) : (v.result && v.result.error) || v.result || null); }
    if (v.richText) v = v.richText.map(t => t.text).join('');
    else if (v.text != null) v = typeof v.text === 'object' && v.text.richText ? v.text.richText.map(t => t.text).join('') : String(v.text);
    else if (v.error) return String(v.error);
    else return null;
  }
  if (typeof v === 'string' && (/^[=']/.test(v) || numberish(v))) return "'" + v; // text that only looks like a formula or a number stays text
  return v;
}

// ---- open
async function open(file, name, id) {
  const ext = path.extname(name || file).toLowerCase();
  const wb = new ExcelJS.Workbook(); let macros = false, linkTo = ''; const lost = [];
  if (ext === '.csv' || ext === '.tsv' || ext === '.txt') {
    const text = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
    const first = text.split('\n')[0] || '', delim = ext === '.tsv' || (first.match(/\t/g) || []).length > (first.match(/,/g) || []).length ? '\t' : ',';
    const ws = wb.addWorksheet(path.basename(name || file, ext).slice(0, 31) || 'Sheet1');
    let row = [], cell = '', q = false; const rows = [];
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; continue; }
      if (ch === '"' && !cell) q = true; else if (ch === delim) { row.push(cell); cell = ''; } else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; } else if (ch !== '\r') cell += ch;
    }
    if (cell || row.length) { row.push(cell); rows.push(row); }
    const num = /^-?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$/;
    for (const r of rows.slice(0, MAX_ROWS)) ws.addRow(r.slice(0, MAX_COLS).map(c => { const t = c.trim(); return num.test(t) && !/^-?0\d/.test(t) ? Number(t.replace(/,/g, '')) : c; }));
  } else if (ext === '.xls' || ext === '.xlsb') {
    throw new Error(`${ext} is the old Excel format; ask the owner to save it as .xlsx or .xlsm first`);
  } else {
    let buf = fs.readFileSync(file);
    try { // openpyxl (and tools built on it) write absolute targets like /xl/tables/table1.xml; ExcelJS only follows relative ones
      const z = await JSZip.loadAsync(buf); let fixed = false;
      for (const n of Object.keys(z.files).filter(x => /^xl\/worksheets\/_rels\/.+\.rels$/.test(x))) {
        const t = await z.file(n).async('string'); if (!/Target="\/xl\//.test(t)) continue;
        z.file(n, t.replace(/Target="\/xl\//g, 'Target="../')); fixed = true;
      }
      if (fixed) buf = await z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    } catch (_) { /* not a zip we can fix: let ExcelJS report it */ }
    await wb.xlsx.load(buf);
    try { // what is inside besides cells
      const zip = await JSZip.loadAsync(buf), names = Object.keys(zip.files);
      const rel = zip.file('xl/externalLinks/_rels/externalLink1.xml.rels');
      if (rel) linkTo = decodeURIComponent((((await rel.async('string')).match(/Target="([^"]*)"/) || [])[1] || '').split(/[\\/]/).pop() || '');
      macros = names.includes('xl/vbaProject.bin');
      if (names.some(n => /^xl\/charts\//.test(n))) lost.push('charts');
      if (names.some(n => /^xl\/pivotTables\//.test(n))) lost.push('pivot tables');
      if (names.some(n => /^xl\/slicers\//.test(n))) lost.push('slicers');
      if (names.some(n => /^xl\/(ctrlProps|activeX)\//.test(n))) lost.push('buttons and form controls');
    } catch (_) { /* not a zip we can list */ }
  }
  if (!wb.worksheets.length) throw new Error('that workbook has no sheets');
  const data = {}, local = new Set(wb.worksheets.map(x => x.name)), st = { links: 0 }, changed = [], tables = tablesOf(wb);
  for (const ws of wb.worksheets) {
    const h = Math.min(ws.rowCount, MAX_ROWS), w = Math.min(ws.columnCount, MAX_COLS), rows = [];
    for (let r = 1; r <= h; r++) { const row = ws.getRow(r), out = new Array(w).fill(null); row.eachCell({ includeEmpty: false }, (cell, c) => { if (c > w) return; let v = rawOf(cell); if (typeof v === 'string' && v[0] === '=') { const f = forEngine(v, local, st, tables, ws.name, r); if (f !== v) { changed.push({ name: ws.name, r: r - 1, c: c - 1, orig: v }); v = f; } } out[c - 1] = v; }); rows.push(out); }
    data[ws.name] = rows.length ? rows : [[null]];
  }
  const hf = HyperFormula.buildFromSheets(data, { licenseKey: 'gpl-v3', precisionRounding: 10, smartRounding: true, dateFormats: ['YYYY-MM-DD'] });
  for (const [n, f] of [['TRUE', '=TRUE()'], ['FALSE', '=FALSE()']]) { try { hf.addNamedExpression(n, f); } catch (_) { /* already defined */ } }
  try { for (const dn of (wb.definedNames && wb.definedNames.model) || []) { if (!dn || !dn.name || /^_xlnm\./.test(dn.name) || !dn.ranges || dn.ranges.length !== 1) continue; try { hf.addNamedExpression(dn.name, '=' + dn.ranges[0]); } catch (_) { /* a name this engine cannot use */ } } } catch (_) { /* no names */ }
  const book = { id: id || crypto.randomBytes(5).toString('hex'), name: name || path.basename(file), file, wb, hf, changed: false, tables, macros, lost, links: st.links, linkTo, orig: new Map(), csv: /^\.(csv|tsv|txt)$/.test(ext), ts: Date.now() };
  for (const x of changed) { const sid = hf.getSheetId(x.name); if (sid != null) book.orig.set(x.name + '|' + x.r + '|' + x.c, { orig: x.orig, hf: hf.getCellFormula({ sheet: sid, row: x.r, col: x.c }) }); } // so a save writes these formulas back exactly as they were
  books.set(book.id, book);
  for (const [k, b] of books) if (books.size > 8 && b !== book && Date.now() - b.ts > 3600e3) { b.hf.destroy(); books.delete(k); }
  return book;
}
function get(id) { const b = books.get(String(id || '')); if (b) b.ts = Date.now(); return b || null; }
const sheetNames = b => b.hf.getSheetNames();
function sheetId(b, name) {
  const names = sheetNames(b);
  if (name == null || name === '') return b.hf.getSheetId(names[0]);
  const hit = names.find(n => n === name) || names.find(n => n.toLowerCase() === String(name).toLowerCase()) || names[+name - 1];
  if (hit == null) throw new Error(`no sheet called "${name}". Sheets: ${names.join(', ')}`);
  return b.hf.getSheetId(hit);
}
const dimsOf = (b, sid) => { const d = b.hf.getSheetDimensions(sid); return { width: Math.max(1, d.width), height: Math.max(1, d.height) }; };
const fmtOf = (b, sid, r, c) => { const ws = b.wb.getWorksheet(b.hf.getSheetName(sid)); if (!ws) return null; const cell = ws.findCell(r + 1, c + 1); return cell ? cell.numFmt : null; };
function valueAt(b, sid, r, c) {
  const v = b.hf.getCellValue({ sheet: sid, row: r, col: c });
  if (!b.changed && typeof v === 'string' && /TEXT\(/i.test(b.hf.getCellFormula({ sheet: sid, row: r, col: c }) || '')) { // TEXT() date formats like "mmm d" are beyond the engine: use what Excel saved
    const ws = b.wb.getWorksheet(b.hf.getSheetName(sid)), cell = ws && ws.findCell(r + 1, c + 1), res = cell && cell.value && typeof cell.value === 'object' ? cell.value.result : undefined;
    if (typeof res === 'string') return res;
  }
  if (isErr(v) && (v.type === 'NAME' || v.type === 'ERROR')) { // a function this engine does not know, or a formula it cannot read (a link to another workbook such as [1]Sheet!A1): show the result Excel stored in the file
    const ws = b.wb.getWorksheet(b.hf.getSheetName(sid)), cell = ws && ws.findCell(r + 1, c + 1), res = cell && cell.value && typeof cell.value === 'object' ? cell.value.result : undefined;
    if (res != null && !(typeof res === 'object' && res.error)) return res instanceof Date ? serialOf(res) : res;
  }
  return v;
}
const textAt = (b, sid, r, c) => show(valueAt(b, sid, r, c), fmtOf(b, sid, r, c));

// ---- what the HUD draws
const argb = x => (x && x.argb && /^[0-9A-F]{8}$/i.test(x.argb) && x.argb.slice(0, 2) !== '00' ? '#' + x.argb.slice(2) : null);
function grid(b, sheet, r0, n) {
  const sid = sheetId(b, sheet), d = dimsOf(b, sid), ws = b.wb.getWorksheet(b.hf.getSheetName(sid));
  r0 = Math.max(0, Math.min(d.height - 1, r0 | 0)); const r1 = Math.min(d.height, r0 + Math.max(1, Math.min(400, n | 0 || 200)));
  const rows = [];
  for (let r = r0; r < r1; r++) {
    const row = [];
    for (let c = 0; c < d.width; c++) {
      const v = valueAt(b, sid, r, c);
      if (v == null || v === '') { row.push(0); continue; }
      const cell = ws && ws.findCell(r + 1, c + 1), o = { v: show(v, cell && cell.numFmt) };
      if (typeof v === 'number') o.n = 1;
      if (isErr(v)) o.e = 1;
      const f = b.hf.getCellFormula({ sheet: sid, row: r, col: c }); if (f) o.f = f;
      if (cell) { if (cell.font && cell.font.bold) o.b = 1; const bg = cell.fill && cell.fill.type === 'pattern' && cell.fill.pattern === 'solid' && argb(cell.fill.fgColor); if (bg) o.bg = bg; }
      row.push(o);
    }
    rows.push(row);
  }
  const widths = []; for (let c = 0; c < d.width; c++) { const w = ws && ws.getColumn(c + 1).width; widths.push(Math.max(60, Math.min(340, Math.round((w || 10) * 8.2 + 16)))); }
  return { id: b.id, sheet: b.hf.getSheetName(sid), sheets: sheetNames(b), height: d.height, width: d.width, r0, rows, widths, hr: headerRow(b, sid, d), changed: b.changed };
}

// ---- what Jarvis reads
function look(b, sheet, range, maxCells = 1500) {
  const sid = sheetId(b, sheet), d = dimsOf(b, sid), box = parseRange(range || `A1:${addr(Math.min(d.height, 40) - 1, d.width - 1)}`, d);
  if (box.r0 >= d.height || box.c0 >= d.width) throw new Error(`${range} is outside sheet "${b.hf.getSheetName(sid)}", which only has ${d.height} rows and ${d.width} columns (A1:${addr(d.height - 1, d.width - 1)}). Check the sheet name`);
  box.r1 = Math.min(box.r1, d.height - 1); box.c1 = Math.min(box.c1, d.width - 1);
  const lines = ['\t' + Array.from({ length: box.c1 - box.c0 + 1 }, (_, i) => colLetter(box.c0 + i)).join('\t')]; let cells = 0, r = box.r0;
  for (; r <= box.r1 && cells < maxCells; r++) {
    const row = [];
    for (let c = box.c0; c <= box.c1; c++) { const f = b.hf.getCellFormula({ sheet: sid, row: r, col: c }), t = textAt(b, sid, r, c).replace(/[\t\n]+/g, ' '); row.push(f ? `${t} {${f}}` : t); cells++; }
    lines.push(r + 1 + '\t' + row.join('\t'));
  }
  const cut = r <= box.r1 ? `\n(stopped at row ${r}; ${box.r1 - r + 1} more rows in this range. Ask for the next rows, or use sheet_query to filter or total them.)` : '';
  return { sheet: b.hf.getSheetName(sid), box: { ...box, r1: Math.min(box.r1, r - 1) }, range: rangeText(box), text: lines.join('\n') + cut };
}
function headerRow(b, sid, d) { // first row in the top 10 that is mostly text and followed by data
  for (let r = 0; r < Math.min(10, d.height); r++) { let t = 0, any = 0; for (let c = 0; c < d.width; c++) { const v = valueAt(b, sid, r, c); if (v != null && v !== '') { any++; if (typeof v === 'string') t++; } } if (any >= Math.max(1, Math.min(2, d.width)) && t / any >= 0.7) return r; }
  return 0;
}
const TOTALS = /^\s*((grand|sub|sous)[\s-]*)?totals?\b|^\s*sum\b/i;
/** Rows under the header that hold data. Blank rows are skipped; rows labelled Total/Subtotal are set aside. */
function dataRows(b, sid, d, hr, keepTotals) {
  const rows = [], totals = [];
  for (let r = hr + 1; r < d.height; r++) {
    let any = false, tot = false;
    for (let c = 0; c < d.width; c++) { const v = valueAt(b, sid, r, c); if (v == null || v === '') continue; any = true; if (typeof v === 'string' && TOTALS.test(v)) tot = true; }
    if (!any) continue;
    if (tot && !keepTotals) totals.push(r); else rows.push(r);
  }
  return { rows, totals };
}
/** The solid block of data rows right under the header: what a sort may move. Stops at the first blank or totals row. */
function dataBlock(b, sid, d, hr) {
  let r = hr + 1;
  for (; r < d.height; r++) { let any = false, tot = false; for (let c = 0; c < d.width; c++) { const v = valueAt(b, sid, r, c); if (v == null || v === '') continue; any = true; if (typeof v === 'string' && TOTALS.test(v)) tot = true; } if (!any || tot) break; }
  return { r0: hr + 1, r1: r - 1 };
}
/** A formula that moves from one row to another keeps pointing at its own row (C2*D2 becomes C5*D5), the way Excel's sort does. */
function moveRowRefs(f, from, to) {
  if (from === to) return f;
  return f.split(/("(?:[^"]|"")*")/).map((part, i) => (i % 2 ? part : part.replace(/(?<![A-Za-z0-9_!.'$])(\$?[A-Za-z]{1,3})(\d+)(?![A-Za-z0-9_(!])/g, (m, col, row) => (+row === from + 1 ? col + (to + 1) : m)))).join('');
}
function summary(b) {
  const out = [`Workbook "${b.name}" (id ${b.id}), ${sheetNames(b).length} sheet(s).`];
  for (const name of sheetNames(b)) {
    const sid = b.hf.getSheetId(name), d = dimsOf(b, sid), hr = headerRow(b, sid, d);
    const dr = dataRows(b, sid, d, hr), data = dr.rows.slice(0, 5000);
    out.push(`\nSheet "${name}": ${d.height} rows x ${d.width} columns. Header row ${hr + 1}, ${dr.rows.length} data rows.` + (dr.totals.length ? ` Totals row(s) at ${dr.totals.slice(0, 6).map(r => r + 1).join(', ')} (left out of the column figures below).` : ''));
    const cols = [];
    for (let c = 0; c < Math.min(d.width, 40); c++) {
      const head = textAt(b, sid, hr, c) || '(blank)'; let nums = 0, texts = 0, blanks = 0, formulas = 0, sum = 0, min = Infinity, max = -Infinity; const seen = new Set();
      for (const r of data) { const v = valueAt(b, sid, r, c); if (v == null || v === '') { blanks++; continue; } if (b.hf.doesCellHaveFormula({ sheet: sid, row: r, col: c })) formulas++; if (typeof v === 'number') { nums++; sum += v; min = Math.min(min, v); max = Math.max(max, v); } else { texts++; if (seen.size < 12) seen.add(String(isErr(v) ? v.value : v).slice(0, 24)); } }
      const f = fmtOf(b, sid, hr + 1, c);
      const kind = nums && nums >= texts ? (isDateFmt(f) ? `dates ${show(min, f)} to ${show(max, f)}` : `numbers min ${show(min, f)} max ${show(max, f)} sum ${show(+sum.toPrecision(10), f)}`) : texts ? `text${seen.size < 12 ? ` (${[...seen].slice(0, 8).join(', ')})` : ''}` : 'empty';
      cols.push(`${colLetter(c)} ${head}: ${kind}${formulas ? ', formulas' : ''}${blanks ? `, ${blanks} blank` : ''}`);
    }
    out.push('Columns: ' + cols.join(' | '));
    out.push(look(b, name, `A${hr + 1}:${addr(Math.min(d.height - 1, hr + 6), Math.min(d.width, 14) - 1)}`).text);
  }
  return out.join('\n');
}

// ---- changing things
function mirror(b, changes) { // keep the ExcelJS copy in step, so formatting survives a save
  for (const { sid, row, col } of changes) {
    const ws = b.wb.getWorksheet(b.hf.getSheetName(sid)); if (!ws) continue;
    const s = b.hf.getCellSerialized({ sheet: sid, row, col }), cell = ws.getCell(row + 1, col + 1);
    if (b.hf.getCellValueDetailedType({ sheet: sid, row, col }) === 'NUMBER_DATE' && !isDateFmt(cell.numFmt)) cell.numFmt = 'yyyy-mm-dd';
    if (typeof s === 'string' && s.startsWith('=')) { const v = valueAt(b, sid, row, col); cell.value = { formula: s.slice(1), result: isErr(v) ? { error: v.value } : (v == null ? undefined : v) }; }
    else cell.value = typeof s === 'string' && s.startsWith("'") ? s.slice(1) : (s === undefined ? null : s);
  }
}
function coerce(v) { // "42" -> 42, "$1,450" -> 1450, "12%" -> 0.12, "=A1" stays a formula, everything else is text
  if (v == null) return null;
  if (typeof v !== 'string') return v;
  const t = v.trim();
  if (t === '') return null;
  if (t.startsWith('=')) return t;
  if (/^-?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$/.test(t) && !/^-?0\d/.test(t)) return Number(t.replace(/,/g, ''));
  if (/^-?\$\s?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$/.test(t)) return Number(t.replace(/[$,\s]/g, ''));
  if (/^-?\d+(\.\d+)?%$/.test(t)) return parseFloat(t) / 100;
  if (/^(true|false)$/i.test(t)) return /^true$/i.test(t);
  if (/^\d{4}-\d\d-\d\d$/.test(t)) return t; // a date
  return numberish(v) ? "'" + v : v;
}
/** Applies a list of operations in order. Returns the cells that changed, for the HUD to flash. */
function edit(b, sheet, ops) {
  let sid = sheetId(b, sheet); const hf = b.hf, touched = [], notes = [];
  const ws = () => b.wb.getWorksheet(hf.getSheetName(sid));
  const put = (row, col, v) => { if (row >= MAX_ROWS || col >= MAX_COLS) throw new Error('that is outside the sheet size Jarvis can handle'); hf.setCellContents({ sheet: sid, row, col }, [[coerce(v)]]); touched.push({ sid, row, col }); };
  try { for (const op of ops) {
    const d = dimsOf(b, sid);
    if (op.set) for (const s of [].concat(op.set)) { // one cell, or the same value into every cell of a range
      const v = s.formula != null ? '=' + String(s.formula).replace(/^=/, '') : s.value, box = parseRange(s.cell, d);
      if ((box.r1 - box.r0 + 1) * (box.c1 - box.c0 + 1) > 20000) throw new Error('that range is too large to set in one go');
      for (let r = box.r0; r <= box.r1; r++) for (let c = box.c0; c <= box.c1; c++) put(r, c, v);
    }
    if (op.rows) { const p = parseCell(op.rows.start || 'A1'); (op.rows.values || []).forEach((r, i) => [].concat(r).forEach((v, j) => put(p.row + i, p.col + j, v))); }
    if (op.fill) { // write one formula and copy it down/across, with references shifting the way Excel's fill does
      const box = parseRange(op.fill.range, { width: Math.max(d.width, 1), height: Math.max(d.height, 1) }), f = '=' + String(op.fill.formula).replace(/^=/, '');
      put(box.r0, box.c0, f);
      const src = { start: { sheet: sid, row: box.r0, col: box.c0 }, end: { sheet: sid, row: box.r0, col: box.c0 } };
      for (let r = box.r0; r <= box.r1; r++) for (let c = box.c0; c <= box.c1; c++) { if (r === box.r0 && c === box.c0) continue; hf.copy(src); hf.paste({ sheet: sid, row: r, col: c }); touched.push({ sid, row: r, col: c }); }
    }
    if (op.insert_rows) { const at = Math.max(0, (op.insert_rows.before | 0) - 1), n = Math.max(1, Math.min(500, op.insert_rows.count | 0 || 1)); hf.addRows(sid, [at, n]); const w = ws(); if (w) w.spliceRows(at + 1, 0, ...Array.from({ length: n }, () => [])); notes.push(`inserted ${n} row(s) before row ${at + 1}`); }
    if (op.delete_rows) { const at = Math.max(0, (op.delete_rows.from | 0) - 1), n = Math.max(1, Math.min(5000, op.delete_rows.count | 0 || 1)); hf.removeRows(sid, [at, n]); const w = ws(); if (w) w.spliceRows(at + 1, n); notes.push(`deleted ${n} row(s) from row ${at + 1}`); }
    if (op.insert_cols) { const at = colIndex(op.insert_cols.before), n = Math.max(1, Math.min(50, op.insert_cols.count | 0 || 1)); hf.addColumns(sid, [at, n]); const w = ws(); if (w) w.spliceColumns(at + 1, 0, ...Array.from({ length: n }, () => [])); notes.push(`inserted ${n} column(s) before ${colLetter(at)}`); }
    if (op.delete_cols) { const at = colIndex(op.delete_cols.from), n = Math.max(1, Math.min(50, op.delete_cols.count | 0 || 1)); hf.removeColumns(sid, [at, n]); const w = ws(); if (w) w.spliceColumns(at + 1, n); notes.push(`deleted ${n} column(s) from ${colLetter(at)}`); }
    if (op.sort) { // sorts the data block under the header by one column; totals rows and anything below a blank row stay put
      const hr = op.sort.header_row ? op.sort.header_row - 1 : headerRow(b, sid, d), by = colIndex(op.sort.by), blk = dataBlock(b, sid, d, hr), w = ws(), rows = [];
      if (by < 0 || by >= d.width) throw new Error(`there is no column ${op.sort.by} to sort by`);
      for (let r = blk.r0; r <= blk.r1; r++) rows.push({ from: r, key: valueAt(b, sid, r, by), cells: Array.from({ length: d.width }, (_, c) => hf.getCellSerialized({ sheet: sid, row: r, col: c })), styles: w ? Array.from({ length: d.width }, (_, c) => w.getCell(r + 1, c + 1).style) : null });
      const rank = v => (v == null || v === '' ? 2 : typeof v === 'number' ? 0 : 1), dir = op.sort.desc ? -1 : 1;
      rows.sort((x, y) => rank(x.key) - rank(y.key) || dir * (typeof x.key === 'number' && typeof y.key === 'number' ? x.key - y.key : String(x.key).localeCompare(String(y.key), undefined, { numeric: true, sensitivity: 'base' })) || x.from - y.from);
      if (rows.length > 1) {
        hf.setCellContents({ sheet: sid, row: blk.r0, col: 0 }, rows.map((r, i) => r.cells.map(c => (c === undefined ? null : typeof c === 'string' && c.startsWith('=') ? moveRowRefs(c, r.from, blk.r0 + i) : c))));
        rows.forEach((r, i) => { for (let c = 0; c < d.width; c++) { touched.push({ sid, row: blk.r0 + i, col: c }); if (w && r.styles) w.getCell(blk.r0 + i + 1, c + 1).style = r.styles[c]; } });
      }
      notes.push(`sorted rows ${blk.r0 + 1} to ${blk.r1 + 1} by column ${colLetter(by)}${op.sort.desc ? ' (largest first)' : ''}`);
    }
    if (op.add_sheet) { const name = String(op.add_sheet.name || 'Sheet').replace(/[\[\]:*?\/\\]/g, ' ').slice(0, 31), n = sheetNames(b).includes(name) ? `${name.slice(0, 27)} ${sheetNames(b).length + 1}` : name; hf.addSheet(n); b.wb.addWorksheet(n); sid = hf.getSheetId(n); notes.push(`added sheet "${n}"`); (op.add_sheet.rows || []).forEach((r, i) => [].concat(r).forEach((v, j) => put(i, j, v))); const w = ws(); if (w && (op.add_sheet.rows || []).length) w.getRow(1).font = { bold: true }; }
    if (op.rename_sheet) { const n = String(op.rename_sheet).slice(0, 31), old = hf.getSheetName(sid); hf.renameSheet(sid, n); const w = b.wb.getWorksheet(old); if (w) w.name = n; notes.push(`renamed "${old}" to "${n}"`); }
    if (op.bold) { const box = parseRange(op.bold, d), w = ws(); if (w) for (let r = box.r0; r <= box.r1; r++) for (let c = box.c0; c <= box.c1; c++) { const cell = w.getCell(r + 1, c + 1); cell.font = { ...(cell.font || {}), bold: true }; } }
    if (op.number_format) { const box = parseRange(op.number_format.range, d), w = ws(); if (w) for (let r = box.r0; r <= box.r1; r++) for (let c = box.c0; c <= box.c1; c++) w.getCell(r + 1, c + 1).numFmt = String(op.number_format.format); }
  } } finally { mirror(b, touched); if (touched.length || notes.length) b.changed = true; }
  const here = touched.filter(t => t.sid === sid);
  const errs = touched.filter(t => isErr(valueAt(b, t.sid, t.row, t.col))).slice(0, 6).map(t => `${hf.getSheetName(t.sid)}!${addr(t.row, t.col)} ${valueAt(b, t.sid, t.row, t.col).value}`);
  const sheets = [...new Set(touched.map(t => t.sid))].map(id => ({ sheet: hf.getSheetName(id), touched: touched.filter(t => t.sid === id) }));
  return { sheet: hf.getSheetName(sid), touched: here, sheets, notes, errors: errs };
}

// ---- filter / group / total, done here so big sheets never have to pass through the model
const arr = v => (v == null || v === '' ? [] : Array.isArray(v) ? v : typeof v === 'string' ? v.split(/\s*[,;]\s*/).filter(Boolean) : [v]);
const OPS = { eq: '=', equals: '=', '==': '=', is: '=', ne: '!=', neq: '!=', '<>': '!=', not: '!=', gt: '>', gte: '>=', ge: '>=', lt: '<', lte: '<=', le: '<=', includes: 'contains', has: 'contains', empty: 'blank', not_empty: 'not_blank', startswith: 'starts_with' };
const FNS = { average: 'avg', mean: 'avg', total: 'sum', add: 'sum', number: 'count', minimum: 'min', maximum: 'max' };
function normQuery(o) {
  const filter = arr(o.filter || o.filters || o.where).filter(f => f && typeof f === 'object').map(f => { const op = String(f.op || f.operator || '=').toLowerCase().trim(); return { col: f.col != null ? f.col : f.column != null ? f.column : f.field, op: OPS[op] || op, value: f.value !== undefined ? f.value : f.val }; }).filter(f => f.col != null);
  const aggregates = arr(o.aggregates || o.aggregate).map(a => {
    if (typeof a === 'string') { const m = /^(\w+)\s*(?:\(|:|\s+of\s+|\s+)\s*([^)]*)\)?$/i.exec(a.trim()); a = m ? { fn: m[1], col: m[2] } : { fn: a.trim() }; }
    const fn = String(a.fn || a.func || a.function || a.op || 'sum').toLowerCase(), col = a.col != null ? a.col : a.column != null ? a.column : a.field;
    return { fn: FNS[fn] || fn, col: col === '' || col === '*' ? undefined : col };
  }).filter(a => /^(sum|avg|count|min|max)$/.test(a.fn));
  return { ...o, filter, aggregates, group_by: arr(o.group_by || o.groupBy || o.group).map(String), columns: arr(o.columns || o.select).map(String) };
}
function query(b, sheet, o) {
  o = normQuery(o || {});
  const sid = sheetId(b, sheet), d = dimsOf(b, sid), hr = o.header_row ? o.header_row - 1 : headerRow(b, sid, d);
  const heads = Array.from({ length: d.width }, (_, c) => textAt(b, sid, hr, c));
  const col = name => { const s = String(name).trim(); let i = heads.findIndex(h => h.toLowerCase() === s.toLowerCase()); if (i < 0) i = heads.findIndex(h => h && h.toLowerCase().includes(s.toLowerCase())); if (i < 0 && /^[A-Za-z]{1,3}$/.test(s) && colIndex(s) < d.width) i = colIndex(s); if (i < 0) throw new Error(`no column "${name}". Columns: ${heads.filter(Boolean).join(', ')}`); return i; };
  const cmp = (v, op, want) => {
    const n = typeof v === 'number' ? v : NaN, w = typeof want === 'number' ? want : Number(String(want).replace(/[$,%\s]/g, '')), s = String(v == null ? '' : isErr(v) ? v.value : v).toLowerCase(), t = String(want == null ? '' : want).toLowerCase();
    switch (op) { case '>': return n > w; case '>=': return n >= w; case '<': return n < w; case '<=': return n <= w; case '!=': return isNaN(n) || isNaN(w) ? s !== t : n !== w; case 'contains': return s.includes(t); case 'not_contains': return !s.includes(t); case 'blank': return s === ''; case 'not_blank': return s !== ''; case 'starts_with': return s.startsWith(t); default: return isNaN(n) || isNaN(w) || typeof v !== 'number' ? s === t : n === w; }
  };
  const filters = (o.filter || []).map(f => ({ c: col(f.col), op: f.op || '=', value: f.value }));
  let rows = [];
  const dr = dataRows(b, sid, d, hr, !!o.include_totals);
  for (const r of dr.rows) if (filters.every(f => cmp(valueAt(b, sid, r, f.c), f.op, f.value))) rows.push(r);
  const matched = rows.length; let head, table, cells = [];
  if ((o.group_by && o.group_by.length) || (o.aggregates && o.aggregates.length)) {
    const gs = (o.group_by || []).map(col), ags = (o.aggregates && o.aggregates.length ? o.aggregates : [{ fn: 'count' }]).map(a => ({ fn: a.fn || 'sum', c: a.col != null ? col(a.col) : -1 }));
    const groups = new Map();
    for (const r of rows) { const key = gs.map(c => textAt(b, sid, r, c)); const k = key.join('\u0001'); if (!groups.has(k)) groups.set(k, { key, vals: ags.map(() => []) , n: 0 }); const g = groups.get(k); g.n++; ags.forEach((a, i) => { if (a.c >= 0) { const v = valueAt(b, sid, r, a.c); if (typeof v === 'number') g.vals[i].push(v); else if (a.fn === 'count' && v != null && v !== '') g.vals[i].push(0); } }); }
    const calc = (a, g, i) => { const v = g.vals[i]; if (a.fn === 'count') return a.c < 0 ? g.n : v.length; if (!v.length) return null; const s = v.reduce((x, y) => x + y, 0); return a.fn === 'avg' ? s / v.length : a.fn === 'min' ? Math.min(...v) : a.fn === 'max' ? Math.max(...v) : s; };
    head = [...gs.map(c => heads[c] || colLetter(c)), ...ags.map(a => (a.c < 0 ? 'Count' : `${a.fn[0].toUpperCase() + a.fn.slice(1)} of ${heads[a.c] || colLetter(a.c)}`))];
    table = [...groups.values()].map(g => [...g.key, ...ags.map((a, i) => { const v = calc(a, g, i); return v == null ? '' : +(+v).toPrecision(12); })]);
    const si = o.sort_by != null ? Math.max(0, head.findIndex(h => h.toLowerCase().includes(String(o.sort_by).toLowerCase()))) : gs.length;  // by default the first figure, largest first
    table.sort((x, y) => (o.desc === false ? 1 : -1) * (typeof x[si] === 'number' && typeof y[si] === 'number' ? x[si] - y[si] : String(x[si]).localeCompare(String(y[si]), undefined, { numeric: true })));
  } else {
    if (o.sort_by != null) { const c = col(o.sort_by), dir = o.desc ? -1 : 1; rows.sort((x, y) => { const a = valueAt(b, sid, x, c), z = valueAt(b, sid, y, c); return dir * (typeof a === 'number' && typeof z === 'number' ? a - z : String(a).localeCompare(String(z), undefined, { numeric: true })); }); }
    const keep = o.columns && o.columns.length ? o.columns.map(col) : heads.map((_, c) => c).filter(c => heads[c]);
    head = keep.map(c => heads[c] || colLetter(c));
    const lim = rows.slice(0, Math.max(1, Math.min(2000, o.limit || 40)));
    table = lim.map(r => keep.map(c => textAt(b, sid, r, c)));
    cells = lim.slice(0, 200).map(r => ({ r0: r, r1: r, c0: Math.min(...keep), c1: Math.max(...keep) }));
    table._rows = lim.map(r => r + 1);
  }
  const limit = Math.max(1, Math.min(2000, o.limit || 40)), shown = table.slice(0, limit);
  const text = `${matched} matching row(s)${table.length > shown.length ? `, showing ${shown.length}` : ''}.${dr.totals.length ? ` (Row ${dr.totals.slice(0, 6).map(r => r + 1).join(', ')} is a totals row and was left out.)` : ''}\n` + (table._rows ? 'Row\t' : '') + head.join('\t') + '\n' + shown.map((r, i) => (table._rows ? table._rows[i] + '\t' : '') + r.map(v => String(v).replace(/[\t\n]+/g, ' ')).join('\t')).join('\n');
  const used = [...new Set([...filters.map(f => f.c), ...o.group_by.map(col), ...o.aggregates.filter(a => a.col != null).map(a => col(a.col))])].sort((x, y) => x - y);
  return { sheet: b.hf.getSheetName(sid), matched, head, table: shown, cells, text, hr, used, height: d.height, args: o };
}

// ---- save
async function save(b, outFile) {
  for (const name of sheetNames(b)) { // formulas get fresh cached results, so the file opens with numbers even before Excel recalculates
    const sid = b.hf.getSheetId(name), d = dimsOf(b, sid), ws = b.wb.getWorksheet(name) || b.wb.addWorksheet(name);
    for (let r = 0; r < d.height; r++) for (let c = 0; c < d.width; c++) { if (!b.hf.doesCellHaveFormula({ sheet: sid, row: r, col: c })) continue; const v = valueAt(b, sid, r, c), cell = ws.getCell(r + 1, c + 1), cur = b.hf.getCellFormula({ sheet: sid, row: r, col: c }), o = b.orig && b.orig.get(name + '|' + r + '|' + c), f = (o && o.hf === cur ? o.orig : xlfn(cur)).slice(1); cell.value = { formula: f, result: isErr(v) ? { error: v.value } : (v == null ? undefined : v) }; }
  }
  for (const ws of b.wb.worksheets) if (!sheetNames(b).includes(ws.name)) b.wb.removeWorksheet(ws.id);
  // ExcelJS cannot write back some conditional-formatting rules it read (rules with no formula it understood) and crashes on them: leave those rules out
  let cfDropped = 0;
  for (const ws of b.wb.worksheets) {
    if (!Array.isArray(ws.conditionalFormattings)) continue;
    for (const cf of ws.conditionalFormattings) { const before = (cf.rules || []).length; cf.rules = (cf.rules || []).filter(r => !(/^(expression|cellIs)$/.test(r.type) && !(r.formulae && r.formulae.length))); cfDropped += before - cf.rules.length; }
    ws.conditionalFormattings = ws.conditionalFormattings.filter(cf => cf.rules.length);
  }
  let buf, macros = false;
  try { buf = Buffer.from(await b.wb.xlsx.writeBuffer()); }
  catch (e) { // still a formatting rule it cannot write: save without conditional formatting rather than not at all
    if (!/[\\/]cf[\\/]/.test(String(e.stack))) throw e;
    for (const ws of b.wb.worksheets) if (Array.isArray(ws.conditionalFormattings)) { cfDropped += ws.conditionalFormattings.reduce((n, cf) => n + (cf.rules || []).length, 0); ws.conditionalFormattings = []; }
    buf = Buffer.from(await b.wb.xlsx.writeBuffer());
  }
  if (b.macros && /\.xlsm$/i.test(outFile)) { buf = await withMacros(b.file, buf); macros = true; }
  fs.writeFileSync(outFile, buf, { mode: 0o600 });
  return { size: buf.length, macros, cfDropped };
}
/** ExcelJS drops the VBA project when it writes. Put the original one back and mark the workbook macro-enabled, so macros survive. */
async function withMacros(origFile, buf) {
  const zo = await JSZip.loadAsync(fs.readFileSync(origFile)), zn = await JSZip.loadAsync(buf);
  const vba = zo.file('xl/vbaProject.bin'); if (!vba) throw new Error('the original file has no macros to keep');
  zn.file('xl/vbaProject.bin', await vba.async('nodebuffer'));
  const text = (z, n) => (z.file(n) ? z.file(n).async('string') : Promise.resolve(''));
  let ct = await text(zn, '[Content_Types].xml');
  ct = ct.replace('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml', 'application/vnd.ms-excel.sheet.macroEnabled.main+xml');
  if (!/vbaProject/.test(ct)) ct = ct.replace(/(<Types[^>]*>)/, '$1<Default Extension="bin" ContentType="application/vnd.ms-office.vbaProject"/>');
  zn.file('[Content_Types].xml', ct);
  let rels = await text(zn, 'xl/_rels/workbook.xml.rels');
  if (!/vbaProject/.test(rels)) rels = rels.replace('</Relationships>', '<Relationship Id="rIdVbaProject" Type="http://schemas.microsoft.com/office/2006/relationships/vbaProject" Target="vbaProject.bin"/></Relationships>');
  zn.file('xl/_rels/workbook.xml.rels', rels);
  // VBA finds its sheet and workbook modules by code name, so carry those over by sheet name
  const attr = (tag, n) => (new RegExp('\\b' + n + '="([^"]*)"').exec(tag) || [])[1];
  const sheetFiles = async z => {
    const wbx = await text(z, 'xl/workbook.xml'), rx = await text(z, 'xl/_rels/workbook.xml.rels'), target = {}, out = new Map();
    for (const m of rx.matchAll(/<Relationship\b[^>]*>/g)) target[attr(m[0], 'Id')] = String(attr(m[0], 'Target') || '').replace(/^\/?xl\//, '').replace(/^\//, '');
    for (const m of wbx.matchAll(/<sheet\b[^>]*>/g)) { const t = target[attr(m[0], 'r:id')]; if (t) out.set(attr(m[0], 'name'), 'xl/' + t); }
    return { wbx, out };
  };
  const o = await sheetFiles(zo), n = await sheetFiles(zn);
  const wbCode = attr((o.wbx.match(/<workbookPr\b[^>]*>/) || [''])[0], 'codeName');
  if (wbCode && !/<workbookPr\b[^>]*codeName=/.test(n.wbx)) zn.file('xl/workbook.xml', /<workbookPr\b/.test(n.wbx) ? n.wbx.replace(/<workbookPr\b/, `<workbookPr codeName="${wbCode}"`) : n.wbx.replace(/(<workbook\b[^>]*>)/, `$1<workbookPr codeName="${wbCode}"/>`));
  for (const [name, file] of n.out) {
    const of = o.out.get(name); if (!of) continue;
    const code = attr(((await text(zo, of)).match(/<sheetPr\b[^>]*>/) || [''])[0], 'codeName'); if (!code) continue;
    const x = await text(zn, file); if (!x || /<sheetPr\b[^>]*codeName=/.test(x)) continue;
    zn.file(file, /<sheetPr\b/.test(x) ? x.replace(/<sheetPr\b/, `<sheetPr codeName="${code}"`) : x.replace(/(<worksheet\b[^>]*>)/, `$1<sheetPr codeName="${code}"/>`));
  }
  return zn.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
function toCsv(b, sheet) {
  const sid = sheetId(b, sheet), d = dimsOf(b, sid), q = t => (/[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t), out = [];
  for (let r = 0; r < d.height; r++) out.push(Array.from({ length: d.width }, (_, c) => q(textAt(b, sid, r, c))).join(','));
  return out.join('\r\n') + '\r\n';
}

module.exports = { open, get, summary, grid, look, edit, query, save, toCsv, valueAt, isErr, sheetNames, sheetId, dimsOf, parseRange, parseCell, rangeText, addr, colLetter, colIndex, headerRow, textAt };
