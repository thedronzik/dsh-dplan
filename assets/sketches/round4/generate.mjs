import fs from 'node:fs';
import path from 'node:path';

const ROOT = 'D:/YandexDisk/deepseek-harness/default-workspace';
const CLEF = 'M13 11V7.5l2.2-2.21c.8-.79.95-2.05.39-3.03A2.47 2.47 0 0 0 13.45 1c-.21 0-.45.03-.64.09C11.73 1.38 11 2.38 11 3.5v3.24L7.86 9.91a5.95 5.95 0 0 0-1.25 6.43c.77 1.9 2.45 3.21 4.39 3.55v.61c0 .26-.23.5-.5.5H9v2h1.5c1.35 0 2.5-1.11 2.5-2.5V20c2.03 0 4.16-1.92 4.16-4.75c0-2.3-1.92-4.25-4.16-4.25m0-7.5c0-.23.11-.41.32-.47c.22-.06.45.03.56.23a.5.5 0 0 1-.08.61l-.8.86zm-2 8c-.97.64-1.7 1.74-1.96 2.76l1.96.52v3.05a3.86 3.86 0 0 1-2.57-2.26c-.59-1.46-.27-3.12.83-4.24L11 9.5zm2 6.5v-5.06c1.17 0 2.18 1.1 2.18 2.31C15.18 17 13.91 18 13 18';

const f = (n) => Number(n.toFixed(2));

const PAPER_GRAD = `<linearGradient id="paper" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fbfdff"/><stop offset="1" stop-color="#e9effb"/></linearGradient>`;
const BG_RECTS = `<rect width="512" height="512" rx="112" fill="url(#bg)"/>
  <rect x="1.5" y="1.5" width="509" height="509" rx="110.5" fill="none" stroke="#ffffff" stroke-opacity="0.09" stroke-width="3"/>`;
const BG_GRAD = `<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0a1020"/><stop offset="1" stop-color="#13233f"/></linearGradient>`;
const SOFT = `<filter id="soft" x="-30%" y="-30%" width="160%" height="160%"><feDropShadow dx="0" dy="12" stdDeviation="16" flood-color="#02060f" flood-opacity="0.45"/></filter>`;
const SOFT_S = `<filter id="softS" x="-50%" y="-50%" width="200%" height="200%"><feDropShadow dx="0" dy="8" stdDeviation="12" flood-color="#02060f" flood-opacity="0.5"/></filter>`;
const BLUE_TEAL = `<stop offset="0" stop-color="#5b8cff"/><stop offset="1" stop-color="#2fc9b4"/>`;
const ORANGE = `<stop offset="0" stop-color="#ffd27a"/><stop offset="1" stop-color="#ff9a3c"/>`;

function pageParts(p) {
  const { x, y, w, h, fold, r } = p;
  const rr = Math.min(20, fold - 8);
  const pagePath = `M${f(x + r)} ${f(y)} H${f(x + w - fold)} L${f(x + w)} ${f(y + fold)} V${f(y + h - r)} A${r} ${r} 0 0 1 ${f(x + w - r)} ${f(y + h)} H${f(x + r)} A${r} ${r} 0 0 1 ${f(x)} ${f(y + h - r)} V${f(y + r)} A${r} ${r} 0 0 1 ${f(x + r)} ${f(y)} Z`;
  const flap = `M${f(x + w - fold)} ${f(y)} V${f(y + fold - rr)} A${rr} ${rr} 0 0 0 ${f(x + w - fold + rr)} ${f(y + fold)} H${f(x + w)} Z`;
  return { pagePath, flap };
}

function rowsD(rows) {
  const { boxX, boxY, box, boxRx, barX, barDy, barH, barRx, widths } = rows;
  const grad = `<linearGradient id="rg" gradientUnits="userSpaceOnUse" x1="${f(boxX)}" y1="${f(boxY[2] + box)}" x2="${f(boxX + box)}" y2="${f(boxY[2])}">${BLUE_TEAL}</linearGradient>`;
  const row = (i, filled) => {
    const y = boxY[i];
    const boxEl = filled
      ? `<rect x="${f(boxX)}" y="${f(y)}" width="${box}" height="${box}" rx="${boxRx}" fill="url(#rg)"/>`
      : `<rect x="${f(boxX)}" y="${f(y)}" width="${box}" height="${box}" rx="${boxRx}" fill="#eef3fc" stroke="#b6c5e2" stroke-width="3.4"/>`;
    const bar = `<rect x="${f(barX)}" y="${f(y + barDy)}" width="${widths[i]}" height="${barH}" rx="${barRx}" fill="${filled ? '#bccbe8' : '#c8d4ec'}"/>`;
    return boxEl + '\n    ' + bar;
  };
  const k = box / 48;
  const ck = `M${f(boxX + 0.25 * box)} ${f(boxY[2] + 0.52 * box)} l${f(0.27 * box)} ${f(0.31 * box)} l${f(0.52 * box)} ${f(-0.625 * box)}`;
  const check = `<path d="${ck}" fill="none" stroke="#ffffff" stroke-width="${f(6.5 * k)}" stroke-linecap="round" stroke-linejoin="round"/>`;
  const markup = `<!-- three big rows: the last one is verified -->
  <g>
    ${row(0, false)}
    ${row(1, false)}
    ${row(2, true)}
    ${check}
  </g>`;
  return { grad, markup };
}

function circleD(c) {
  const { cx, cy, r, stroke, strokeColor, kind, checkStroke } = c;
  const grad = `<linearGradient id="cg" gradientUnits="userSpaceOnUse" x1="${f(cx - r)}" y1="${f(cy + r)}" x2="${f(cx + r)}" y2="${f(cy - r)}">${kind === 'spec' ? BLUE_TEAL : ORANGE}</linearGradient>`;
  let inside;
  if (kind === 'spec') {
    const k = r / 68;
    const st = checkStroke || f(15 * k);
    inside = `<path d="M${f(cx - 30 * k)} ${f(cy + 2 * k)} l${f(24 * k)} ${f(26 * k)} l${f(41 * k)} ${f(-51 * k)}" fill="none" stroke="#ffffff" stroke-width="${st}" stroke-linecap="round" stroke-linejoin="round"/>`;
  } else {
    const st = checkStroke || f(0.12 * r);
    inside = `<g transform="translate(${f(cx + 0.02 * r)} ${f(cy)})">
      <path d="M${f(-0.32 * r)} ${f(-0.46 * r)} L${f(0.58 * r)} 0 L${f(-0.32 * r)} ${f(0.46 * r)} Z" fill="#ffffff" stroke="#ffffff" stroke-width="${st}" stroke-linejoin="round"/>
    </g>`;
  }
  const markup = `<!-- badge: big circle with a white ${kind === 'spec' ? 'check' : 'play triangle'} -->
  <g filter="url(#softS)">
    <circle cx="${f(cx)}" cy="${f(cy)}" r="${f(r)}" fill="url(#cg)" stroke="${strokeColor}" stroke-width="${stroke}"/>
  </g>
  ${inside}`;
  return { grad, markup };
}

function clefD(cl) {
  const { cx, cy, h } = cl;
  const s = h / 19;
  const tx = cx - s * 11.755;
  const ty = cy - s * 10.5;
  const grad = `<linearGradient id="clg" gradientUnits="userSpaceOnUse" x1="6.3" y1="20" x2="17.2" y2="1">${BLUE_TEAL}</linearGradient>`;
  const markup = `<!-- treble clef: blue-teal, fully inside the sheet -->
  <g transform="translate(${f(tx)} ${f(ty)}) scale(${f(s)})" fill="url(#clg)">
    <path d="${CLEF}"/>
  </g>`;
  return { grad, markup };
}

function tileSvg(kind, v, aria) {
  const { pagePath, flap } = pageParts(v.page);
  let defs = `${BG_GRAD}${PAPER_GRAD}`;
  let content = '';
  if (kind === 'spec') {
    const r = rowsD(v.rows);
    defs += r.grad;
    content = r.markup;
  } else {
    const c = clefD(v.clef);
    defs += c.grad;
    content = c.markup;
  }
  const c = circleD({ ...v.circle, kind, strokeColor: v.circle.strokeColor || '#0a1020' });
  defs += c.grad;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512" role="img" aria-label="${aria}">
  <defs>
    ${defs}
    ${SOFT}
    ${SOFT_S}
  </defs>
  ${BG_RECTS}
  <g filter="url(#soft)">
    <path d="${pagePath}" fill="url(#paper)"/>
    <path d="${flap}" fill="#d3ddf2"/>
  </g>
  ${content}
  ${c.markup}
</svg>
`;
}

function uiSvg(kind, v, aria) {
  const { pagePath, flap } = pageParts(v.page);
  let defs = `${PAPER_GRAD}`;
  let content = '';
  if (kind === 'spec') {
    const r = rowsD(v.rows);
    defs += r.grad;
    content = r.markup;
  } else {
    const c = clefD(v.clef);
    defs += c.grad;
    content = c.markup;
  }
  const c = circleD({ ...v.circle, kind, strokeColor: v.circle.strokeColor || '#eef3fc', checkStroke: v.circle.checkStroke });
  defs += c.grad;
  // uiSvg has no tile background and no drop shadow: transparent canvas
  return `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512" role="img" aria-label="${aria}">
  <defs>
    ${defs}
  </defs>
  <g>
    <path d="${pagePath}" fill="url(#paper)" stroke="#0a1020" stroke-opacity="0.10" stroke-width="3"/>
    <path d="${flap}" fill="#d3ddf2"/>
  </g>
  ${content}
  ${c.markup}
</svg>
`;
}

// ---------- geometry of the three placement variants ----------
const tileVariants = {
  a: {
    title: 'A · Баланс',
    page: { x: 128, y: 74, w: 256, h: 364, fold: 54, r: 18 },
    rows: { boxX: 156, boxY: [154, 222, 290], box: 46, boxRx: 14, barX: 222, barDy: 14, barH: 18, barRx: 9, widths: [104, 80, 92] },
    circle: { cx: 356, cy: 382, r: 68, stroke: 10 },
    clef: { cx: 238, cy: 228, h: 248 },
  },
  b: {
    title: 'B · Лист и кружок крупнее',
    page: { x: 116, y: 62, w: 280, h: 388, fold: 58, r: 18 },
    rows: { boxX: 148, boxY: [142, 214, 286], box: 48, boxRx: 14, barX: 218, barDy: 15, barH: 19, barRx: 9.5, widths: [112, 86, 100] },
    circle: { cx: 356, cy: 390, r: 70, stroke: 10.5 },
    clef: { cx: 236, cy: 230, h: 262 },
  },
  c: {
    title: 'C · Кружок почти целиком в листе',
    page: { x: 106, y: 54, w: 300, h: 404, fold: 62, r: 20 },
    rows: { boxX: 140, boxY: [132, 208, 284], box: 50, boxRx: 15, barX: 214, barDy: 16, barH: 20, barRx: 10, widths: [116, 90, 104] },
    circle: { cx: 352, cy: 392, r: 70, stroke: 10.5 },
    clef: { cx: 230, cy: 226, h: 268 },
  },
};

const uiVariants = {
  a: {
    title: 'A · без фона',
    page: { x: 120, y: 16, w: 284, h: 478, fold: 64, r: 34 },
    rows: { boxX: 152, boxY: [124, 206, 288], box: 52, boxRx: 16, barX: 228, barDy: 15, barH: 22, barRx: 11, widths: [112, 88, 94] },
    circle: { cx: 396, cy: 388, r: 92, stroke: 12, checkStroke: 21 },
    clef: { cx: 240, cy: 224, h: 300 },
  },
  b: {
    title: 'B · без фона, крупнее',
    page: { x: 112, y: 8, w: 296, h: 496, fold: 68, r: 36 },
    rows: { boxX: 146, boxY: [112, 200, 288], box: 54, boxRx: 16, barX: 228, barDy: 15, barH: 23, barRx: 11.5, widths: [118, 92, 86] },
    circle: { cx: 396, cy: 392, r: 100, stroke: 13, checkStroke: 23 },
    clef: { cx: 234, cy: 222, h: 312 },
  },
  c: {
    title: 'C · без фона, компактнее',
    page: { x: 132, y: 24, w: 272, h: 464, fold: 60, r: 32 },
    rows: { boxX: 160, boxY: [130, 208, 286], box: 50, boxRx: 15, barX: 228, barDy: 14, barH: 21, barRx: 10.5, widths: [96, 76, 84] },
    circle: { cx: 398, cy: 380, r: 84, stroke: 11, checkStroke: 19 },
    clef: { cx: 244, cy: 224, h: 276 },
  },
};

// ---------- write files ----------
for (const kind of ['spec', 'plane']) {
  const proj = kind === 'spec' ? 'dspec' : 'dplane';
  const dir = path.join(ROOT, proj, 'assets/sketches/round4');
  fs.mkdirSync(dir, { recursive: true });
  for (const key of ['a', 'b', 'c']) {
    const v = tileVariants[key];
    const ui = uiVariants[key];
    const a1 = kind === 'spec' ? 'dspec — лист с тремя пунктами и печатью' : 'dplane — лист, скрипичный ключ и оранжевый play';
    fs.writeFileSync(path.join(dir, `tile-${key}.svg`), tileSvg(kind, v, `${a1}, вариант ${key.toUpperCase()}`));
    fs.writeFileSync(path.join(dir, `ui-${key}.svg`), uiSvg(kind, ui, `${a1}, без фона, вариант ${key.toUpperCase()}`));
  }
}

// ---------- contact sheets ----------
const order = ['a', 'b', 'c'];
function sheetHtml(kind) {
  const proj = kind === 'spec' ? 'dspec' : 'dplane';
  const other = kind === 'spec' ? 'dplane' : 'dspec';
  const ownBase = path.join(ROOT, proj, 'assets/sketches');
  const otherBase = path.join(ROOT, other, 'assets/sketches');
  const rel = (from, to) => path.relative(from, to).replaceAll('\\', '/');
  const pairImgs = (key) => {
    const a = kind === 'spec' ? `round4/tile-${key}.svg` : rel(ownBase, path.join(otherBase, 'round4', `tile-${key}.svg`));
    const b = kind === 'spec' ? rel(ownBase, path.join(otherBase, 'round4', `tile-${key}.svg`)) : `round4/tile-${key}.svg`;
    return kind === 'spec'
      ? `<img src="${a}" width="56" height="56"><img src="${b}" width="56" height="56">`
      : `<img src="${a}" width="56" height="56"><img src="${b}" width="56" height="56">`;
  };
  const descs = kind === 'spec'
    ? {
        a: 'Лист крупнее прежнего, три крупных пункта и печать. Кружок сдвинут глубже в лист: выступает только справа и снизу.',
        b: 'Лист и кружок ещё крупнее, печать глубже. Чекбоксы и строки толще — вариант для 32–64 px.',
        c: 'Лист почти на весь тайл, кружок почти целиком внутри листа. Максимум бумаги и спокойная композиция.',
      }
    : {
        a: 'Тот же лист и тот же кружок, что у dspec, но внутри — скрипичный ключ цветом dspec, целиком в листе. Кружок оранжевый, play белый и крупный.',
        b: 'Лист и кружок ещё крупнее, ключ больше, но по-прежнему не выходит за лист. Вариант для 32–64 px.',
        c: 'Лист почти на весь тайл, кружок почти целиком в листе. Больше воздуха вокруг ключа.',
      };
  const title = kind === 'spec'
    ? 'dspec — раунд 4: возврат к листу'
    : 'dplane — раунд 4: лист, ключ и play';
  const sub = kind === 'spec'
    ? 'Три крупных пункта + печать в большом кружке. Кружок смещён глубже в лист, лист увеличен. A/B/C — варианты посадки; внизу — версии без фона для 24 и 16 px.'
    : 'То же позиционирование листа и кружка, что у dspec: ключ цвета dspec внутри листа, оранжевый кружок с крупным белым play. Внизу — версии без фона для 24 и 16 px.';

  const cards = order.map((key) => {
    const v = tileVariants[key];
    return `    <div class="card">
      <div class="big"><img src="round4/tile-${key}.svg" alt=""></div>
      <div class="info">
        <div class="name">${kind === 'spec' ? v.title.replace('A · ', 'A · ').replace('B · ', 'B · ').replace('C · ', 'C · ') : v.title}</div>
        <div class="desc">${descs[key]}</div>
        <div class="line2">
          <div class="sizes">
            <figure><img src="round4/tile-${key}.svg" width="64" height="64">64</figure>
            <figure><img src="round4/tile-${key}.svg" width="44" height="44">44</figure>
            <figure><img src="round4/tile-${key}.svg" width="32" height="32">32</figure>
            <figure><img src="round4/tile-${key}.svg" width="24" height="24">24</figure>
            <figure><img src="round4/tile-${key}.svg" width="16" height="16">16</figure>
          </div>
          <div class="pair"><span class="cap">${kind === 'spec' ? 'dspec' : 'dplane'} ${key.toUpperCase()} ↔ ${kind === 'spec' ? 'dplane' : 'dspec'} ${key.toUpperCase()}</span>${pairImgs(key)}</div>
        </div>
      </div>
    </div>`;
  }).join('\n');

  const uiGroups = order.map((key) => {
    const ui = uiVariants[key];
    return `      <div class="uigroup">
        <div class="uname">${ui.title}</div>
        <div class="bg light">
          <img src="round4/ui-${key}.svg" width="44" height="44"><img src="round4/ui-${key}.svg" width="32" height="32"><img src="round4/ui-${key}.svg" width="24" height="24"><img src="round4/ui-${key}.svg" width="16" height="16">
          <span class="lbl">44 · 32 · 24 · 16</span>
        </div>
        <div class="bg dark">
          <img src="round4/ui-${key}.svg" width="44" height="44"><img src="round4/ui-${key}.svg" width="32" height="32"><img src="round4/ui-${key}.svg" width="24" height="24"><img src="round4/ui-${key}.svg" width="16" height="16">
          <span class="lbl">на тёмном</span>
        </div>
      </div>`;
  }).join('\n');

  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<title>${title}</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; padding: 44px 48px 48px; background: #eef2f8; color: #15233b; font-family: "Segoe UI", Arial, sans-serif; }
  h1 { font-size: 30px; margin: 0 0 6px; letter-spacing: -0.01em; }
  .sub { color: #5a6b86; font-size: 15px; margin-bottom: 24px; }
  .rows { display: flex; flex-direction: column; gap: 18px; }
  .card { background: #fff; border-radius: 22px; padding: 20px 24px; display: flex; gap: 24px; align-items: center;
          box-shadow: 0 8px 28px rgba(20, 40, 80, .08); }
  .big { flex: 0 0 auto; width: 168px; height: 168px; border-radius: 38px; overflow: hidden; }
  .big img { display: block; width: 168px; height: 168px; }
  .info { flex: 1; min-width: 0; }
  .name { font-size: 21px; font-weight: 700; margin-bottom: 5px; }
  .desc { font-size: 14px; color: #5a6b86; line-height: 1.42; margin-bottom: 14px; }
  .line2 { display: flex; align-items: flex-end; gap: 36px; }
  .sizes { display: flex; align-items: flex-end; gap: 18px; }
  .sizes figure { margin: 0; text-align: center; font-size: 11px; color: #7a8aa3; }
  .sizes img { display: block; margin: 0 auto 4px; }
  .pair { display: flex; align-items: center; gap: 8px; font-size: 12px; color: #7a8aa3; padding-left: 24px; border-left: 1px solid #edf1f7; }
  .pair img { display: block; border-radius: 12px; }
  .pair .cap { margin-right: 4px; }
  .strip { margin-top: 24px; background: #fff; border-radius: 22px; padding: 22px 24px 24px;
           box-shadow: 0 8px 28px rgba(20, 40, 80, .08); }
  .strip h2 { font-size: 19px; margin: 0 0 4px; }
  .strip .note { font-size: 13px; color: #5a6b86; margin-bottom: 16px; }
  .uigroups { display: flex; gap: 26px; }
  .uigroup { flex: 1; min-width: 0; }
  .uname { font-size: 13px; font-weight: 600; margin-bottom: 8px; }
  .bg { display: flex; align-items: center; gap: 14px; padding: 10px 14px; border-radius: 14px; margin-bottom: 8px; }
  .bg img { display: block; }
  .bg.light { background: #eef2f8; }
  .bg.dark { background: #0a1020; }
  .lbl { font-size: 11px; color: #7a8aa3; margin-left: 4px; }
  .bg.dark .lbl { color: #8fa3c4; }
</style>
</head>
<body>
  <h1>${title}</h1>
  <div class="sub">${sub}</div>
  <div class="rows">
${cards}
  </div>
  <div class="strip">
    <h2>Мелкие размеры — без чёрного фона</h2>
    <div class="note">Прозрачный канвас: лист с кружком занимает всё пространство значка. Показано на светлом и тёмном фоне (44 · 32 · 24 · 16 px).</div>
    <div class="uigroups">
${uiGroups}
    </div>
  </div>
</body>
</html>
`;
}

for (const kind of ['spec', 'plane']) {
  const proj = kind === 'spec' ? 'dspec' : 'dplane';
  fs.writeFileSync(path.join(ROOT, proj, 'assets/sketches/sheet-4.html'), sheetHtml(kind));
}
console.log('done');
