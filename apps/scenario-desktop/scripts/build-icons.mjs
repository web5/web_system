#!/usr/bin/env node
/**
 * 桌面图标生成器：从 web_system 品牌资产（assets/logo/variants/*.svg）生成 macOS 图标集。
 *
 * 为什么要有它（而不是直接把 logo-app-icon.png 拷过来）：
 *   1. 品牌手册要求 App 图标 1024×1024，仓库里的 PNG 只有 384×384，直接放大必糊；
 *   2. macOS 图标要按 Apple 网格留白（卡片 824/1024 居中），否则 Dock 里比系统图标胖一圈；
 *   3. .icns 需要 10 个尺寸，手工 iconutil 迟早漏尺寸。
 *
 * 用法：
 *   node scripts/build-icons.mjs --preview                 # 只出候选预览到 /tmp/scenario-icons/
 *   node scripts/build-icons.mjs --emit tadpole           # 生成正式图标集（build/ + resources/）
 */
import sharp from 'sharp';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(appDir, '../..');
const brandDir = path.join(repoRoot, 'assets/logo/variants');

const CANVAS = 1024;
const CARD = 824; // Apple 网格：卡片占 1024 的 80.5%
const CARD_XY = (CANVAS - CARD) / 2;
const RADIUS = 185.5; // ≈ 卡片边长的 22.5%，与系统图标一致

/** 取 SVG 内部绘制内容（去掉外层 <svg> 标签与声明），以便嵌到我们的画布里复用品牌几何 */
function innerOf(svg) {
  const m = /<svg[^>]*>([\s\S]*)<\/svg>/i.exec(svg);
  if (!m) throw new Error('无法解析 SVG 外层标签');
  return m[1].trim();
}

/**
 * 把一段品牌 SVG 内容嵌进卡片中央。
 * 🔴 viewBox 可以带原点：蝌蚪角色在本体 SVG 里位于 x≈60..150，若按 `0 0 90 110` 裁就会只剩一条边。
 */
function fit(inner, srcW, srcH, maxW, maxH, originX = 0, originY = 0) {
  const scale = Math.min(maxW / srcW, maxH / srcH);
  const w = srcW * scale;
  const h = srcH * scale;
  const x = CARD_XY + (CARD - w) / 2;
  const y = CARD_XY + (CARD - h) / 2;
  return `<svg x="${x.toFixed(2)}" y="${y.toFixed(2)}" width="${w.toFixed(2)}" height="${h.toFixed(2)}" viewBox="${originX} ${originY} ${srcW} ${srcH}">${inner}</svg>`;
}

function card(fill, rx = RADIUS) {
  return `<rect x="${CARD_XY}" y="${CARD_XY}" width="${CARD}" height="${CARD}" rx="${rx}" fill="${fill}"/>`;
}

const shadow = `
  <filter id="shadow" x="-25%" y="-25%" width="150%" height="150%">
    <feDropShadow dx="0" dy="10" stdDeviation="16" flood-color="#000000" flood-opacity="0.26"/>
  </filter>`;

/** 组装整张 1024 画布（透明底，卡片带投影） */
function wrap(body) {
  return `<svg width="${CANVAS}" height="${CANVAS}" viewBox="0 0 ${CANVAS} ${CANVAS}" xmlns="http://www.w3.org/2000/svg">
  <defs>${shadow}</defs>
  <g filter="url(#shadow)">${body}</g>
</svg>`;
}

async function svgSource(name) {
  return readFile(path.join(brandDir, name), 'utf-8');
}

async function candidates() {
  const egg = innerOf(await svgSource('logo-app-icon.svg')); // 96×96：方卡 + 白蛋
  const dark = innerOf(await svgSource('logo-dark.svg')); // 96×96：暗卡 + 橙蛋
  // 蝌蚪：logo-icon.svg 里是「胶囊底 + 蝌蚪」，胶囊底与我们自己的卡片重复，只取角色本体
  // （身体 + 尾巴 + 头顶小点），viewBox 裁到 60..150 × 0..110，这样能放大到压满卡片。
  const tadpole = (bg, body, pupil, tip) => `
    <path d="M 105 18 C 127 18, 139 34, 139 60 C 139 90, 121 102, 105 102 C 87 102, 71 88, 71 60 C 71 32, 87 18, 105 18 Z" fill="${body}"/>
    <circle cx="105" cy="60" r="9" fill="${pupil}"/>
    <circle cx="105" cy="58" r="3.5" fill="${tip}"/>
    <path d="M 105 18 Q 105 10, 105 7" fill="none" stroke="${body}" stroke-width="3.5" stroke-linecap="round"/>
    <circle cx="105" cy="6" r="3.5" fill="${body}"/>`;

  return [
    {
      id: 'brand-egg',
      title: 'A 品牌原样（橙卡白蛋）',
      svg: wrap(fit(egg, 96, 96, CARD, CARD)),
    },
    {
      id: 'tadpole',
      title: 'B 蝌蚪标记（橙卡 + 白蝌蚪）',
      svg: wrap(`${card('#F97316')}${fit(tadpole('#F97316', '#FFFFFF', '#F97316', '#FDE68A'), 90, 110, CARD * 0.55, CARD * 0.58, 60, 0)}`),
    },
    {
      id: 'brand-egg-dark',
      title: 'C 品牌深色版（暗卡橙蛋）',
      svg: wrap(fit(dark, 96, 96, CARD, CARD)),
    },
    {
      id: 'tadpole-dark',
      title: 'D 蝌蚪深色版（暗卡 + 橙蝌蚪）',
      svg: wrap(`${card('#1C1917')}${fit(tadpole('#1C1917', '#F97316', '#FFFFFF', '#1C1917'), 90, 110, CARD * 0.55, CARD * 0.58, 60, 0)}`),
    },
    {
      id: 'agent-window',
      title: 'E 桌面 agent（暗底窗口 + 橙蛋）',
      svg: wrap(
        `${card('#1C1917')}
         <rect x="${CARD_XY}" y="${CARD_XY}" width="${CARD}" height="${CARD}" rx="${RADIUS}" fill="none" stroke="#F97316" stroke-opacity="0.55" stroke-width="10"/>
         <line x1="${CARD_XY + 40}" y1="${CARD_XY + 150}" x2="${CARD_XY + CARD - 40}" y2="${CARD_XY + 150}" stroke="#F97316" stroke-opacity="0.35" stroke-width="8"/>
         <circle cx="${CARD_XY + 92}" cy="${CARD_XY + 96}" r="17" fill="#F97316"/>
         <circle cx="${CARD_XY + 148}" cy="${CARD_XY + 96}" r="17" fill="#FDE68A"/>
         <circle cx="${CARD_XY + 204}" cy="${CARD_XY + 96}" r="17" fill="#F97316" fill-opacity="0.45"/>
         ${fit(egg.replace(/#F97316/g, '#F97316'), 96, 96, CARD * 0.58, CARD * 0.58)}`,
      ),
    },
  ];
}

async function render(svg, size) {
  return sharp(Buffer.from(svg), { density: 384 })
    .resize(size, size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png({ compressionLevel: 9 })
    .toBuffer();
}

async function preview() {
  const outDir = '/tmp/scenario-icons';
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  const list = await candidates();
  for (const c of list) {
    await writeFile(path.join(outDir, `${c.id}.png`), await render(c.svg, 512));
    await writeFile(path.join(outDir, `${c.id}-48.png`), await render(c.svg, 48));
  }
  // 拼一张对照图：上排 512，下排 48（验证小尺寸可读性）
  const tile = 512 + 40;
  const width = list.length * tile + 40;
  const composed = sharp({
    create: { width, height: tile * 2 + 40, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } },
  });
  const layers = [];
  for (let i = 0; i < list.length; i++) {
    layers.push({ input: await render(list[i].svg, 512), left: 40 + i * tile, top: 20 });
    layers.push({ input: await render(list[i].svg, 48), left: 40 + i * tile + 232, top: 20 + 532 });
  }
  await composed.composite(layers).png().toFile(path.join(outDir, 'sheet.png'));
  console.log(`预览已出：${outDir}/sheet.png`);
  for (const c of list) console.log(`- ${c.id}: ${c.title}`);
}

async function emit(id) {
  const list = await candidates();
  const chosen = list.find((c) => c.id === id);
  if (!chosen) {
    console.error(`未知候选 ${id}，可选：${list.map((c) => c.id).join(' / ')}`);
    process.exit(1);
  }

  // 🔴 不落 apps/*/build/：仓库根 .gitignore 有 `build/`，被忽略的目录无法用子级 .gitignore 反向放行，
  //    所以图标统一放 resources/（打包时用 electron-builder 的 icon 配置指过去，M2 接线）。
  const resDir = path.join(appDir, 'resources');
  const iconsetDir = path.join(resDir, '.icon.iconset');
  await mkdir(iconsetDir, { recursive: true });
  await mkdir(resDir, { recursive: true });

  await writeFile(path.join(resDir, 'icon-1024.png'), await render(chosen.svg, 1024));

  const entries = [
    ['icon_16x16.png', 16],
    ['icon_16x16@2x.png', 32],
    ['icon_32x32.png', 32],
    ['icon_32x32@2x.png', 64],
    ['icon_128x128.png', 128],
    ['icon_128x128@2x.png', 256],
    ['icon_256x256.png', 256],
    ['icon_256x256@2x.png', 512],
    ['icon_512x512.png', 512],
    ['icon_512x512@2x.png', 1024],
  ];
  for (const [name, size] of entries) {
    await writeFile(path.join(iconsetDir, name), await render(chosen.svg, size));
  }
  execFileSync('iconutil', ['-c', 'icns', iconsetDir, '-o', path.join(resDir, 'icon.icns')]);
  await rm(iconsetDir, { recursive: true, force: true });

  // 运行时用（dev 模式下 macOS 默认显示 Electron 图标，必须手动 setIcon）
  await writeFile(path.join(resDir, 'icon.png'), await render(chosen.svg, 512));
  await writeFile(path.join(resDir, `icon-${id}.svg`), chosen.svg);

  console.log(`已生成（${id}）：resources/icon.png · icon-1024.png · icon.icns · icon-${id}.svg`);
}

const mode = process.argv[2];
if (mode === '--preview') await preview();
else if (mode === '--emit') await emit(process.argv[3]);
else {
  console.error('用法：node scripts/build-icons.mjs --preview | --emit <candidate-id>');
  process.exit(1);
}
