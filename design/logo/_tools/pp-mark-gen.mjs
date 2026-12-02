// 方向 A「PP 字母标」生成器：node design/logo/_tools/pp-mark-gen.mjs
// 输出 design/logo/pp-mark-1、pp-mark-2 的 icon.svg / tray.svg，再用 render.mjs 渲染预览。
// 所有几何先在 64×64 托盘网格里定义（符号区约 8..56），图标按比例放大到 1024 画布。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const f = (n) => +n.toFixed(2);

// Apple 图标网格底板：824×824 居中，圆角 185
const PLATE = 'x="100" y="100" width="824" height="824" rx="185"';

/* ---------- 稿 1：对扣双P ----------
   一个 P 正立、另一个 P 旋转 180°，两个碗一上一下互相扣住，
   像两只手握在一起 / 两端握手连接；整体外轮廓是一个方块，中间一道 S 形缝。 */
function ppLink({ t = 12, g = 4, W = 52, H = 52, k = 9 } = {}) {
  // 64 网格里 4 单位 = 16px 下 1 像素，尺寸都取 4 的倍数做像素对齐
  const bh = (H - g) / 2;          // 碗高 24
  const r = bh / 2;                // 碗右端半圆半径 12
  const bw = W - t - g;            // 碗宽 36（离对方竖笔留 g 缝）
  const p1 = [
    `M0 ${k}`, `A${k} ${k} 0 0 1 ${k} 0`,
    `H${f(bw - r)}`, `A${r} ${r} 0 0 1 ${f(bw - r)} ${f(bh)}`,
    `H${t}`, `V${H}`, `H${k}`, `A${k} ${k} 0 0 1 0 ${H - k}`, 'Z',
  ].join(' ');
  // 字怀：跑道形（左端贴竖笔，右端与碗同心半圆），墙厚处处 = (bh - ch) / 2
  const ch = 8, cr = ch / 2, ccx = bw - r;     // 字怀高 8、右端圆心与碗同心
  const holeP = `M${t} ${f(r - cr)} H${f(ccx)} A${cr} ${cr} 0 0 1 ${f(ccx)} ${f(r + cr)} H${t} Z`;
  return { d: `${p1} ${holeP}`, W, H };
}

/* ---------- 稿 2：叠影双P ----------
   两个一模一样的几何 P 前后错位叠放：前面墨色的是「本机」，
   后面斜上方的强调色是「远端」—— 一台电脑的画面投到另一台。
   两层之间用底板色描边隔开（knockout），小尺寸也分得清前后。 */
function pGlyph({ t = 12, H = 40, bh = 24, bw = 32, ch = 8, k = 8 } = {}) {
  const r = bh / 2, ccx = bw - r, cr = ch / 2;
  const outer = [
    `M0 ${k}`, `A${k} ${k} 0 0 1 ${k} 0`,
    `H${ccx}`, `A${r} ${r} 0 0 1 ${ccx} ${bh}`,
    `H${t}`, `V${H - t / 2}`, `A${t / 2} ${t / 2} 0 0 1 0 ${H - t / 2}`, 'Z',
  ].join(' ');
  const hole = `M${t} ${r - cr} H${ccx} A${cr} ${cr} 0 0 1 ${ccx} ${r + cr} H${t} Z`;
  return { d: `${outer} ${hole}`, W: bw, H };
}

function write(dir, name, s) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), s);
}

/* ===== 稿 1 ===== */
{
  const dir = path.join(ROOT, 'pp-mark-1');
  const g = ppLink();
  const rot = `rotate(180 ${g.W / 2} ${g.H / 2})`;
  // 图标：符号 48 单位 → 约 500px
  const s = 9.6, ox = 512 - (g.W / 2) * s, oy = 512 - (g.H / 2) * s;
  const icon = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <!-- PP远程 · 方向A 稿1「对扣双P」：正立 P（白）与 180° 旋转的 P（电光黄）上下扣合，象征两端握手连接 -->
  <defs>
    <linearGradient id="plate" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#2A2D37"/>
      <stop offset="1" stop-color="#101217"/>
    </linearGradient>
    <linearGradient id="gold" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#FFE14D"/>
      <stop offset="1" stop-color="#FFC400"/>
    </linearGradient>
    <path id="p" fill-rule="evenodd" d="${g.d}"/>
  </defs>
  <rect ${PLATE} fill="url(#plate)"/>
  <g transform="translate(${f(ox)} ${f(oy)}) scale(${s})">
    <use href="#p" fill="#FFFFFF"/>
    <use href="#p" fill="url(#gold)" transform="${rot}"/>
  </g>
</svg>
`;
  const tray = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">
  <!-- 托盘/菜单栏模板图标：单色，currentColor（mac 模板图标用黑色） -->
  <defs><path id="p" fill-rule="evenodd" d="${g.d}"/></defs>
  <g transform="translate(6 6)" fill="currentColor">
    <use href="#p"/>
    <use href="#p" transform="${rot}"/>
  </g>
</svg>
`;
  write(dir, 'icon.svg', icon);
  write(dir, 'tray.svg', tray);
}

/* ===== 稿 2 ===== */
{
  const dir = path.join(ROOT, 'pp-mark-2');
  const g = pGlyph();
  const dx = 24, dy = 8, ko = 4;            // 后 P 往右下错位、隔离缝宽
  const W = g.W + dx, H = g.H + dy;          // 整体 56 × 48（4 的倍数，16px 像素对齐）
  const back = `translate(${dx} ${dy})`, front = `translate(0 0)`;
  const s = 9.6, ox = 512 - (W / 2) * s, oy = 512 - (H / 2) * s;
  const icon = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <!-- PP远程 · 方向A 稿2「叠影双P」：墨色 P = 本机，压在右下方珊瑚粉 P（远端）的竖笔上，前后一牵就连上 -->
  <defs>
    <linearGradient id="plate" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#FFFFFF"/>
      <stop offset="1" stop-color="#E7EAF1"/>
    </linearGradient>
    <linearGradient id="ink" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#2A2E3B"/>
      <stop offset="1" stop-color="#0E1016"/>
    </linearGradient>
    <linearGradient id="hot" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#FF6A95"/>
      <stop offset="1" stop-color="#F01F5C"/>
    </linearGradient>
    <path id="p" fill-rule="evenodd" d="${g.d}"/>
    <mask id="ko" maskUnits="userSpaceOnUse" x="-20" y="-20" width="100" height="100">
      <rect x="-20" y="-20" width="100" height="100" fill="#fff"/>
      <use href="#p" transform="${front}" fill="#000" stroke="#000" stroke-width="${ko * 2}" stroke-linejoin="round" fill-rule="nonzero"/>
    </mask>
  </defs>
  <rect ${PLATE} fill="url(#plate)"/>
  <rect ${PLATE} fill="none" stroke="#0E1016" stroke-opacity="0.08" stroke-width="4"/>
  <g transform="translate(${f(ox)} ${f(oy)}) scale(${s})">
    <g mask="url(#ko)"><use href="#p" fill="url(#hot)" transform="${back}"/></g>
    <use href="#p" fill="url(#ink)" transform="${front}"/>
  </g>
</svg>
`;
  const tx = f(32 - W / 2), ty = f(32 - H / 2);
  const tray = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">
  <!-- 托盘/菜单栏模板图标：单色，currentColor（mac 模板图标用黑色）；后 P 被前 P 的描边挖开 -->
  <defs>
    <path id="p" fill-rule="evenodd" d="${g.d}"/>
    <mask id="ko" maskUnits="userSpaceOnUse" x="-20" y="-20" width="100" height="100">
      <rect x="-20" y="-20" width="100" height="100" fill="#fff"/>
      <use href="#p" transform="${front}" fill="#000" stroke="#000" stroke-width="${ko * 2}" stroke-linejoin="round" fill-rule="nonzero"/>
    </mask>
  </defs>
  <g transform="translate(${tx} ${ty})" fill="currentColor">
    <g mask="url(#ko)"><use href="#p" transform="${back}"/></g>
    <use href="#p" transform="${front}"/>
  </g>
</svg>
`;
  write(dir, 'icon.svg', icon);
  write(dir, 'tray.svg', tray);
}
console.log('done');
