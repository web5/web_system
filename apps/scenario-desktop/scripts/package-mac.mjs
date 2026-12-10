#!/usr/bin/env node
// macOS 出包（零新依赖）—— 把 electron-vite 的产物装进一个可双击的 .app，并出 dmg。
//
// 为什么不用 electron-builder：它要新增 devDependency + 下载平台工具链，而仓库纪律是
// 「加依赖只手补 lockfile」（pnpm 11 会整篇重写 lockfile）。这个脚本只用 macOS 自带命令
// （ditto / plutil / codesign / hdiutil），能离线跑、能进 CI、出包结构可读。
//
// 产物：
//   apps/scenario-desktop/dist/ScenarioDesk.app          ← 可双击
//   apps/scenario-desktop/dist/ScenarioDesk-<ver>-<arch>.dmg
//
// 用法：
//   node scripts/package-mac.mjs                 # 构建 + 出包 + ad-hoc 签名 + dmg
//   node scripts/package-mac.mjs --skip-build    # 复用已有 out/（改主进程后别用）
//   node scripts/package-mac.mjs --no-dmg        # 只出 .app
//   node scripts/package-mac.mjs --no-sign       # 跳过 ad-hoc 签名（仅排障用，Apple Silicon 上可能起不来）
//
// 🔴 本脚本只做「本机可用的开发包」：无公证（notarization）、无自动更新、无 DMG 背景图。
//    正式分发（公证 + 更新源）在 M2 接 electron-builder / 专用签名流程。

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const APP_DIR = path.resolve(import.meta.dirname, '..');
const ARGS = new Set(process.argv.slice(2));
const SKIP_BUILD = ARGS.has('--skip-build');
const NO_DMG = ARGS.has('--no-dmg');
const NO_SIGN = ARGS.has('--no-sign');
const OUT_DIR = path.join(APP_DIR, 'dist');

const log = (msg) => process.stdout.write(`[package] ${msg}\n`);
const fail = (msg) => {
  process.stderr.write(`[package] ERROR ${msg}\n`);
  process.exit(1);
};

async function sh(cmd, args, opts = {}) {
  return run(cmd, args, { cwd: APP_DIR, maxBuffer: 32 * 1024 * 1024, ...opts });
}

async function duH(file) {
  try {
    const { stdout } = await sh('du', ['-sh', file]);
    return String(stdout).split('\t')[0]?.trim() ?? '?';
  } catch {
    return '?';
  }
}

async function plistToJson(file) {
  const { stdout } = await sh('plutil', ['-convert', 'json', '-o', '-', file]);
  return JSON.parse(stdout);
}

async function jsonToPlist(file, obj) {
  const tmp = `${file}.tmp`;
  await writeFile(tmp, JSON.stringify(obj, null, 2), 'utf-8');
  await sh('plutil', ['-convert', 'xml1', '-o', file, tmp]);
  await rm(tmp, { force: true });
}

async function main() {
  const pkg = JSON.parse(await readFile(path.join(APP_DIR, 'package.json'), 'utf-8'));
  const version = String(pkg.version ?? '0.0.0');
  const productName = 'Fangcun';
  const displayName = '方寸';
  const bundleId = 'com.fangcun.app';
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';

  const electronApp = path.join(APP_DIR, 'node_modules', 'electron', 'dist', 'Electron.app');
  if (!existsSync(electronApp)) {
    fail(`找不到 Electron.app：${electronApp}\n  先装依赖：pnpm install && node node_modules/electron/install.js`);
  }

  if (!SKIP_BUILD) {
    log('electron-vite build …');
    await sh(process.execPath, [path.join('node_modules', 'electron-vite', 'bin', 'electron-vite.js'), 'build']);
  }

  const appOut = path.join(APP_DIR, 'out');
  for (const required of ['main/index.js', 'preload/index.cjs', 'renderer/index.html']) {
    if (!existsSync(path.join(appOut, required))) {
      fail(`构建产物缺失：out/${required}（先跑 build，不要只 --skip-build）`);
    }
  }

  log(`清理 ${OUT_DIR}`);
  await rm(OUT_DIR, { recursive: true, force: true });
  await mkdir(OUT_DIR, { recursive: true });

  const bundle = path.join(OUT_DIR, `${productName}.app`);
  log('拷贝 Electron.app（ditto 保留符号链接与签名结构）…');
  await sh('ditto', [electronApp, bundle]);

  // 🔴 必须删：不删的话 Resources/app 缺失时 Electron 会回落到默认欢迎页，
  //    出包看起来"成功"但打开是 Electron 的 Hello 页面。
  const defaultAsar = path.join(bundle, 'Contents', 'Resources', 'default_app.asar');
  if (existsSync(defaultAsar)) await rm(defaultAsar, { force: true });

  // app 目录 = package.json + out/ + resources/ + 运行期唯一外部依赖 zod
  const appRoot = path.join(bundle, 'Contents', 'Resources', 'app');
  await mkdir(path.join(appRoot, 'node_modules'), { recursive: true });
  await sh('ditto', [path.join(APP_DIR, 'package.json'), path.join(appRoot, 'package.json')]);
  await sh('ditto', [appOut, path.join(appRoot, 'out')]);
  await sh('ditto', [path.join(APP_DIR, 'resources'), path.join(appRoot, 'resources')]);

  // 主进程 bundle 是 ESM，唯一运行时裸导入是 zod（外部化插件不打包 dependencies）。
  const zodDir = path.join(APP_DIR, 'node_modules', 'zod');
  if (existsSync(zodDir)) {
    await sh('ditto', [zodDir, path.join(appRoot, 'node_modules', 'zod')]);
  } else {
    fail('缺少 node_modules/zod：主进程运行时需要它（externalizeDepsPlugin 不打包 dependencies）');
  }

  // Info.plist：名字 / 版本 / bundle id / 图标
  const infoPlist = path.join(bundle, 'Contents', 'Info.plist');
  const plist = await plistToJson(infoPlist);
  plist.CFBundleDisplayName = displayName;
  plist.CFBundleName = displayName;
  plist.CFBundleIdentifier = bundleId;
  plist.CFBundleShortVersionString = version;
  plist.CFBundleVersion = version;
  plist.CFBundleIconFile = 'icon';
  plist.NSHighResolutionCapable = true;
  // 🔴 本机 launchd 环境里 ELECTRON_RUN_AS_NODE=1（DSH/WorkBuddy 之类留下的），
  //    双击启动会继承它 → Electron 退化成 Node → 进程秒退、看不到窗口。
  //    LSEnvironment 是「应用级环境变量」，这里显式置空（Electron 按**真值**判断，空串=正常模式）。
  //    只影响本 app，不改用户的全局环境。
  plist.LSEnvironment = { ...(plist.LSEnvironment ?? {}), ELECTRON_RUN_AS_NODE: '' };
  // 保留 Electron 的 CFBundleExecutable=Electron：改二进制名要重签 nested helper，收益为零。
  await jsonToPlist(infoPlist, plist);

  const iconSrc = path.join(APP_DIR, 'resources', 'icon.icns');
  if (existsSync(iconSrc)) {
    await sh('ditto', [iconSrc, path.join(bundle, 'Contents', 'Resources', 'icon.icns')]);
  } else {
    log('warn: 没有 resources/icon.icns，Dock/Finder 会显示 Electron 默认图标');
  }

  // ad-hoc 签名：改了 Info.plist 与 Resources 后，Electron 原签名已失效；
  // Apple Silicon 上不重签会报「已损坏，无法打开」。
  if (!NO_SIGN) {
    log('ad-hoc 签名（codesign --force --deep --sign -）…');
    try {
      await sh('codesign', ['--force', '--deep', '--sign', '-', bundle]);
      await sh('codesign', ['--verify', '--deep', '--strict', bundle]);
    } catch (err) {
      fail(`签名失败：${err.stderr || err.message}\n  可用 --no-sign 跳过（不推荐）`);
    }
  }

  log(`.app 完成：${bundle}（${await duH(bundle)}）`);

  if (!NO_DMG) {
    const dmgName = `${productName}-${version}-${arch}.dmg`;
    const dmgPath = path.join(OUT_DIR, dmgName);
    const stage = path.join(OUT_DIR, '.dmg-stage');
    log('制作 dmg …');
    await mkdir(stage, { recursive: true });
    await sh('ditto', [bundle, path.join(stage, `${productName}.app`)]);
    await symlink('/Applications', path.join(stage, 'Applications'));
    try {
      await sh('hdiutil', ['create', '-volname', productName, '-srcfolder', stage, '-ov', '-format', 'UDZO', dmgPath]);
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
    log(`dmg 完成：${dmgPath}（${await duH(dmgPath)}）`);
  }

  log('完成。双击 .app 即可；首次运行若被 Gatekeeper 拦，右键 → 打开。');
  log('冒烟验证（不开新窗口版）：');
  log(`  env -u ELECTRON_RUN_AS_NODE SCENARIO_SMOKE=1 "${bundle}/Contents/MacOS/Electron"`);
}

main().catch((err) => fail(err?.stack ?? String(err)));
