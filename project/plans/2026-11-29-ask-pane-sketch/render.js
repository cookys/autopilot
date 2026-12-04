#!/usr/bin/env node
'use strict';
// Render the fenced sketches of sketch.md to dark and light PNGs, one fixed-width cell per character (1ch / 2ch, no font dependence),
// then measure every row's pixel width in headless chromium and fail if two rows of one sketch differ.
// Usage: node render.js [outDir]    (default: ./img next to this file)
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HERE = __dirname;
const GRID = path.join(HERE, '..', '..', '..', 'scripts', 'ansi-to-html-grid.js');
const CHROME = process.env.CHROME_HEADLESS || path.join(process.env.HOME, '.cache/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-linux64/chrome-headless-shell');
const CELL_PX = 10;
const OUT = path.resolve(process.argv[2] || path.join(HERE, 'img'));

const THEMES = {
  dark: { bg: '#1e1e1e', fg: '#d4d4d4', border: [110, 118, 129], head: [255, 190, 90], ask: [90, 200, 230], keep: [120, 220, 140], warn: [255, 190, 90], dim: [140, 148, 158] },
  light: { bg: '#ffffff', fg: '#1f2328', border: [110, 118, 129], head: [150, 80, 0], ask: [0, 100, 140], keep: [20, 110, 50], warn: [150, 80, 0], dim: [90, 98, 108] },
};
const sgr = (c, bold) => `\x1b[${bold ? '1;' : ''}38;2;${c.join(';')}m`;
const RESET = '\x1b[0m';

function blocks(md) {
  const out = [];
  const re = /欄寬上限:\s*(\d+)\n```\n([\s\S]*?)\n```/g;
  let m;
  while ((m = re.exec(md))) out.push({ cols: Number(m[1]), lines: m[2].split('\n') });
  return out;
}

function colorize(line, t) {
  const rules = [
    [/等你動手(?: \(\d+\))?/g, sgr(t.head, true)],
    [/我問(?: \(\d+ 未答\))?/g, sgr(t.ask, true)],
    [/\d+ 待決|第 1 張[^─]*/g, sgr(t.fg.length ? t.head : t.head, true)],
    [/✧ 建議|✓ 已選/g, sgr(t.keep, false)],
    [/未答(?=\s)/g, sgr(t.warn, false)],
    [/↓另 \d+ 張/g, sgr(t.dim, false)],
    [/[╭╮╰╯│├┤┬┴─]+/g, sgr(t.border, false)],
  ];
  const marks = new Array([...line].length).fill(null);
  const chars = [...line];
  for (const [re, code] of rules) {
    const s = chars.join('');
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(s))) {
      const startCp = [...s.slice(0, m.index)].length;
      const lenCp = [...m[0]].length;
      for (let i = 0; i < lenCp; i++) if (marks[startCp + i] === null) marks[startCp + i] = code;
      if (m[0].length === 0) re.lastIndex++;
    }
  }
  let out = '';
  let cur = null;
  chars.forEach((ch, i) => {
    if (marks[i] !== cur) { out += RESET + (marks[i] || ''); cur = marks[i]; }
    out += ch;
  });
  return out + RESET;
}

function themeHtml(html, t) {
  // one cell = CELL_PX whole pixels (a CJK character is two cells), so a row's pixel width is exact and the same for every row of equal cell width
  return html.replaceAll('#1e1e1e', t.bg).replaceAll('#d4d4d4', t.fg).replace(/width:(\d+)ch/g, (_, n) => `width:${Number(n) * CELL_PX}px`);
}

function measure(htmlFile) {
  const probe = fs.readFileSync(htmlFile, 'utf8').replace('</body>', '') +
    '<script>window.addEventListener("load",()=>{const w=[...document.querySelectorAll(".row")].map(r=>Math.round(r.getBoundingClientRect().width*100)/100);' +
    'const out=document.createElement("pre");out.id="widths";out.textContent=JSON.stringify([...document.querySelectorAll(".row")].map(r=>{let s=0;for(const c of r.children)s+=c.getBoundingClientRect().width;return Math.round(s*100)/100}));document.body.appendChild(out)});</script>';
  const tmp = htmlFile.replace(/\.html$/, '.probe.html');
  fs.writeFileSync(tmp, probe);
  const r = spawnSync(CHROME, ['--no-sandbox', '--disable-gpu', '--virtual-time-budget=2000', '--dump-dom', 'file://' + tmp], { encoding: 'utf8', maxBuffer: 1 << 26 });
  fs.unlinkSync(tmp);
  const m = /<pre id="widths">(\[[^<]*\])<\/pre>/.exec(r.stdout || '');
  if (!m) throw new Error('no width probe output: ' + (r.stderr || '').slice(0, 200));
  return JSON.parse(m[1]);
}

function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const md = fs.readFileSync(path.join(HERE, 'sketch.md'), 'utf8');
  const bs = blocks(md);
  if (bs.length < 3) { console.error('expected 3 sketches, found ' + bs.length); process.exit(2); }
  const names = ['wide-209x49', 'narrow-83', 'wide-209-proportional'];
  let failed = false;
  bs.slice(0, 3).forEach((b, i) => {
    for (const [tn, t] of Object.entries(THEMES)) {
      const ansi = b.lines.map(l => colorize(l, t)).join('\n') + '\n';
      const g = spawnSync(process.execPath, [GRID], { input: ansi, encoding: 'utf8', maxBuffer: 1 << 26 });
      if (g.status !== 0) { console.error(`ansi-to-html-grid failed (${names[i]} ${tn}): ${(g.stderr || '').trim()}`); failed = true; continue; }
      let html = themeHtml(g.stdout, t).replace('<style>', `<style>html,body{background:${t.bg}}.grid{font-size:16px;padding:12px}`);
      const base = path.join(OUT, `${names[i]}-${tn}`);
      fs.writeFileSync(base + '.html', html);
      const widths = measure(base + '.html');
      const uniq = [...new Set(widths)];
      const ok = uniq.length === 1;
      console.log(`${names[i]} ${tn}: ${widths.length} rows, pixel widths ${ok ? 'all ' + uniq[0] + 'px' : 'DIFFER ' + uniq.join('/')} (cells ${b.cols} max)`);
      if (!ok) failed = true;
      const px = Math.ceil(uniq[uniq.length - 1] + 24);
      const shot = spawnSync(CHROME, ['--no-sandbox', '--disable-gpu', `--window-size=${px},${Math.ceil(widths.length * 20 + 40)}`, `--screenshot=${base}.png`, 'file://' + base + '.html'], { encoding: 'utf8' });
      if (!fs.existsSync(base + '.png')) { console.error('screenshot failed: ' + (shot.stderr || '').slice(0, 200)); failed = true; }
      fs.unlinkSync(base + '.html');
    }
  });
  process.exit(failed ? 1 : 0);
}
main();
