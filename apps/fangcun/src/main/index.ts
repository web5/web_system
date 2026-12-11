import { app, BrowserWindow, clipboard, dialog, net, safeStorage, session } from 'electron';
import path from 'node:path';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import {
  applyDraftToManifest,
  buildArticleBundle,
  BUILTIN_PACKS,
  resolveScaffold,
  draftFileName,
  draftRelativePath,
  getBuiltinPack,
  nextDraftVersion,
  parseDraftVersion,
} from '@fangcun/core';
import type {
  AppStatus,
  AuditEntry,
  PackSummary,
  PendingApprovalInfo,
  ToolRunResponse,
} from '../shared/types';
import { abortAgent, runAgent } from './aiBridge';
import { appendAudit } from './audit';
import { openIndexDb } from './indexer/db';
import { startIndexWatcher, type IndexWatcher } from './indexer/watcher';
import { startEvalScheduler, type EvalScheduler } from './indexer/eval/scheduler';
import { loadOrBuildSnapshot } from './score/snapshot';
import { grants } from './safety/grants';
import type { DatabaseSync } from 'node:sqlite';
import { appDir, artifactsDir, configPath, loadConfig, migrateLegacyAppDir, publicSettings, saveConfig } from './config';
import { handle, handleVoid, on } from './ipc/guard';
import {
  aiRunSchema,
  approvalDecideSchema,
  authCredentialsSchema,
  artifactApplySchema,
  artifactUndoSchema,
  auditAppendSchema,
  bundleNewSchema,
  bundleOpenSchema,
  bundleTitleSchema,
  clipboardWriteSchema,
  conversationGetSchema,
  conversationNewSchema,
  conversationScopeSchema,
  docOpenPathSchema,
  docSaveSchema,
  memoryIdSchema,
  draftListSchema,
  draftNewSchema,
  grantCheckSchema,
  grantRevokeSchema,
  grantSaveSchema,
  recoverPathSchema,
  recoverWriteSchema,
  settingsSaveSchema,
  toolRunSchema,
  workspaceInitSchema,
} from './ipc/schemas';
import { assertWritablePath } from './safety/writeGuard';
import { clearRecovery, readRecovery, saveDraftAtomic, writeRecovery } from './recovery';
import { applyArtifactToFile, undoArtifactApply } from './artifactEdit';
import { conversationForScope, createConversation, getConversation, latestConversation, migrateUnscopedConversations } from './conversations';
import { confirmMemory, forgetMemory, listMemories, rejectMemory, syncMemoryLedger } from './memory';
import { createAccountService, createEncryptedSessionStore, type AccountService } from './account';
import { postJsonHttp } from './gatewayTransport';
import { isInsideRoots, isSensitivePath } from './safety/paths';
import { attachCspProbe, runSmoke } from './smoke';
import { decideApproval, listApprovals, runTool, tools } from './tools';
import { findWorkspace, initWorkspace, migrateArtifacts } from './workspace';
import { remainingTokens, totalTokens } from './usage';
import { readUsage, resetUsage, usagePath } from './usageStore';

/**
 * 主进程入口 —— 唯一有 Node 能力的进程（窗口生命周期 / SSE / 文件系统白名单 / 工具执行）。
 * 三进程模型：main 持连接与文件，preload 用 contextBridge 白名单暴露方法，renderer 跑在 Chromium。
 */

// 🔴 应用身份必须在 whenReady 之前设定：裸跑时 app.name 是 "Electron"，多 Electron 应用会共用
//    userData 与单实例锁，第二个实例会静默退出。
app.setName('方寸');

/**
 * 沙箱开关：**默认开**（07 §3.2 已实测 8/8，前提是 preload 编译为 CJS）。
 * 需要回退到无沙箱时用 `SCENARIO_SANDBOX=0`（排障用，不是常态）。
 */
const SANDBOXED = process.env['SCENARIO_SANDBOX'] !== '0';

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    title: '方寸 Fangcun',
    backgroundColor: '#FFFFFF',
    // Windows/Linux 用这个；macOS 走 app.dock.setIcon / 打包后的 .icns
    icon: path.join(app.getAppPath(), 'resources', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.cjs'),
      // 🔴 三条安全底线：任何 Electron 项目都不要改（02-技术方案 §4.2）
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: SANDBOXED,
    },
  });

  if (!app.isPackaged && process.env['ELECTRON_RENDERER_URL']) {
    void win.loadURL(process.env['ELECTRON_RENDERER_URL']);
  } else {
    void win.loadFile(path.join(__dirname, '../renderer/index.html'));
  }

  // 导航守卫（07 §3.1）：离开本应用文档一律拦下；新窗口一律不开（外链将来走 shell.openExternal 白名单）
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    if (isAllowedNavigation(url)) return;
    event.preventDefault();
    void appendAudit({ actor: 'system', action: 'nav.blocked', detail: url.slice(0, 300) });
  });

  // 无头冒烟：`SCENARIO_SMOKE=1 pnpm dev` 时在页面加载完成后跑验收脚本并退出
  if (process.env['SCENARIO_SMOKE'] === '1') {
    // CSP 违规探针必须在加载前挂：加载期被拦的脚本不会再触发事件
    attachCspProbe(win);
    win.webContents.once('did-finish-load', () => {
      setTimeout(() => {
        void runSmoke(win);
      }, 800);
    });
  }
}

/** 只允许 dev server（HMR 重载）与打包后的 renderer 文档 */
function isAllowedNavigation(rawUrl: string): boolean {
  const devUrl = process.env['ELECTRON_RENDERER_URL'];
  if (devUrl && rawUrl.startsWith(devUrl)) return true;
  return rawUrl.startsWith('file://') && rawUrl.includes('/out/renderer/');
}

// ── IPC：AI 回合 ──
// 🔴 所有通道都必须走 ipc/guard（F4）：来源校验 senderFrame.url + zod 参数校验，
//    主进程别处不许直接 ipcMain.handle —— 绕过守卫的通道就是「来源不可信 + 参数无上限」的后门。
handle('ai:run', aiRunSchema, (req, event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  void appendAudit({ actor: 'human', action: 'ai.run', detail: req.instruction.slice(0, 200) });
  if (win) void runAgent(win, req);
  return { ok: true }; // 🔴 立即返回，绝不等流
});

handleVoid('ai:abort', () => {
  abortAgent();
  return { ok: true };
});

// ── IPC：文档 ──
handleVoid('doc:open', async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow();
  if (!win) return { ok: false };
  const res = await dialog.showOpenDialog(win, {
    properties: ['openFile'],
    filters: [{ name: '文本', extensions: ['md', 'markdown', 'txt'] }],
  });
  if (res.canceled || res.filePaths.length === 0) return { ok: false };
  const content = await readFile(res.filePaths[0], 'utf-8');
  await appendAudit({ actor: 'human', action: 'doc.open', detail: res.filePaths[0] });
  return { ok: true, path: res.filePaths[0], content };
});

handle('doc:save', docSaveSchema, async (payload, event) => {
  const asOf = new Date().toISOString();
  const cfg = loadConfig();
  const win = BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow();

  let target: string;
  let authorizedBy = 'write_roots';
  if (payload.path) {
    // F5：脚本/模型给的路径没有"用户点过"这层授权，必须落在 writeRoots 内
    const decision = await assertWritablePath(payload.path, cfg.writeRoots, {
      level: 'edit',
      ...(cfg.workspaceRoot ? { spaceRoots: [cfg.workspaceRoot] } : {}),
    });
    if (!decision.ok) {
      await appendAudit({ actor: 'system', action: 'write.denied', detail: `${decision.code} ${decision.path}` });
      return { ok: false, code: decision.code, error: decision.error, as_of: asOf };
    }
    target = decision.path;
  } else {
    if (!win) return { ok: false, error: '找不到可用窗口', as_of: asOf };
    const res = await dialog.showSaveDialog(win, {
      defaultPath: path.join(artifactsDir(), 'untitled.md'),
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });
    if (res.canceled || !res.filePath) return { ok: false, canceled: true, as_of: asOf };
    // 系统保存对话框 = 用户对这一份文件的显式授权（07 §3.3 的"用户显式授权目录"），
    // 所以不受 writeRoots 限制；但敏感清单仍然拒，且要留一条授权审计。
    if (isSensitivePath(res.filePath)) {
      await appendAudit({ actor: 'system', action: 'write.denied', detail: `sensitive_path ${res.filePath}` });
      return {
        ok: false,
        code: 'sensitive_path',
        error: `拒绝写入：路径命中敏感清单（凭证/私钥/密钥目录）→ ${res.filePath}`,
        as_of: asOf,
      };
    }
    target = res.filePath;
    authorizedBy = 'dialog';
    await appendAudit({ actor: 'human', action: 'write.dialog_authorized', detail: target });
  }

  // 原子写 + 上一版 .bak；保存成功即清恢复点（崩溃恢复的生命周期在这里收口）
  const saved = await saveDraftAtomic(target, payload.content);
  await clearRecovery(target);
  await appendAudit({ actor: 'human', action: 'doc.save', detail: target });
  return { ok: true, path: target, authorizedBy, bakWritten: saved.bakWritten, as_of: asOf };
});

// ── IPC：产物 bundle（写作链）──
// 产物区不再是占位文档：新建 = 在 F5 白名单目录里落一个 bundle（manifest + 草稿）
handle('doc:bundleNew', bundleNewSchema, async (payload) => {
  const createdAt = new Date().toISOString();
  const bundle = buildArticleBundle({
    task: payload.task ?? '未命名研究',
    createdAt,
    ...(payload.model ? { model: payload.model } : {}),
  });
  const dir = path.join(artifactsDir(), bundle.dirName);
  const articleDir = path.join(dir, '04-article');
  const draftPath = path.join(articleDir, 'draft-v1.md');
  await mkdir(articleDir, { recursive: true });
  await writeFile(draftPath, bundle.draft, 'utf-8');
  await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(bundle.manifest, null, 2), 'utf-8');
  await appendAudit({ actor: 'human', action: 'bundle.new', detail: dir });
  return { ok: true, dir, path: draftPath, content: bundle.draft, manifest: bundle.manifest, as_of: createdAt };
});

handleVoid('doc:bundleList', async () => {
  const root = artifactsDir();
  let entries: import('node:fs').Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: Array<{ name: string; dir: string; path: string; mtime: string; size: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    const articleDir = path.join(dir, '04-article');
    try {
      // 取最新一稿（不是硬编码 draft-v1）：多稿后 v1 可能不是用户正在写的那版
      const names = await readdir(articleDir);
      const latest = names
        .map((n) => parseDraftVersion(n))
        .filter((v): v is number => v !== null)
        .sort((a, b) => b - a)[0];
      if (latest === undefined) continue;
      const draft = path.join(articleDir, draftFileName(latest));
      const st = await stat(draft);
      let title = '';
      try {
        const manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf-8')) as { task?: unknown };
        if (typeof manifest.task === 'string') title = manifest.task;
      } catch {
        // 没有 manifest 的旧 bundle：前端回落到目录名
      }
      out.push({
        name: entry.name,
        dir,
        path: draft,
        mtime: st.mtime.toISOString(),
        size: st.size,
        ...(title ? { title } : {}),
      });
    } catch {
      // 没有草稿的目录不是产物 bundle，跳过
    }
  }
  out.sort((a, b) => (a.mtime < b.mtime ? 1 : a.mtime > b.mtime ? -1 : 0));
  return out.slice(0, 50);
});

handle('doc:bundleOpen', bundleOpenSchema, async (payload) => {
  // 只允许读产物目录内的草稿：渲染层传什么路径都不能越界
  const decision = await assertWritablePath(payload.path, [artifactsDir()]);
  if (!decision.ok) return { ok: false, code: decision.code, error: decision.error };
  if (!decision.path.endsWith('.md')) return { ok: false, code: 'path_denied', error: '只允许打开 .md 草稿' };
  try {
    const content = await readFile(decision.path, 'utf-8');
    await appendAudit({ actor: 'human', action: 'bundle.open', detail: decision.path });
    return { ok: true, path: decision.path, content };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
});

// 改文章标题：写 manifest.task（目录名不动，避免路径漂移）；H1 由渲染层同步
handle('doc:bundleTitle', bundleTitleSchema, async (payload) => {
  const decision = await assertWritablePath(payload.dir, [artifactsDir()]);
  if (!decision.ok) return { ok: false, code: decision.code, error: decision.error };
  const dir = decision.path;
  const manifestPath = path.join(dir, 'manifest.json');
  let manifest: Record<string, unknown> = {};
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf-8')) as Record<string, unknown>;
  } catch {
    return { ok: false, error: '没有 manifest.json，无法改标题' };
  }
  const title = payload.title.trim();
  manifest.task = title;
  manifest.title = title;
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8');
  await appendAudit({ actor: 'human', action: 'bundle.rename', detail: `${dir} -> ${title}` });
  return { ok: true, dir, title };
});

// ── IPC：多稿（写作链增强）──
// 另存新稿只做「+1 版」：不覆盖、不删除既有稿，稿号只增（见 @fangcun/core drafts.ts）。
handle('doc:draftNew', draftNewSchema, async (payload) => {
  const createdAt = new Date().toISOString();
  const decision = await assertWritablePath(payload.dir, [artifactsDir()]);
  if (!decision.ok) return { ok: false, code: decision.code, error: decision.error };

  const dir = decision.path;
  const articleDir = path.join(dir, '04-article');
  try {
    await mkdir(articleDir, { recursive: true });
  } catch (err) {
    return { ok: false, error: `产物目录不可用：${(err as Error).message}` };
  }

  let existing: string[] = [];
  try {
    existing = await readdir(articleDir);
  } catch {
    existing = [];
  }
  const version = nextDraftVersion(existing);
  const fileName = draftFileName(version);
  const target = path.join(articleDir, fileName);

  // 正文优先级：渲染层给的当前稿件 > 目录里最新一版（保证「另存」不产出空稿）
  let content = payload.content;
  if (typeof content !== 'string') {
    const latest = existing
      .map((n) => parseDraftVersion(n))
      .filter((v): v is number => v !== null)
      .sort((a, b) => b - a)[0];
    if (latest !== undefined) {
      try {
        content = await readFile(path.join(articleDir, draftFileName(latest)), 'utf-8');
      } catch {
        content = '';
      }
    } else {
      content = '';
    }
  }

  await writeFile(target, content, 'utf-8');

  // manifest 里登记新稿（files + revisions），让「这一稿从哪来」可追溯
  let manifest: Record<string, unknown> | null = null;
  const manifestPath = path.join(dir, 'manifest.json');
  try {
    const parsed = JSON.parse(await readFile(manifestPath, 'utf-8')) as Record<string, unknown>;
    const files = Array.isArray(parsed['files']) ? (parsed['files'] as string[]) : [];
    const next = applyDraftToManifest(
      { ...parsed, files },
      draftRelativePath(version),
      createdAt,
      payload.seededFrom,
    );
    manifest = next;
    await writeFile(manifestPath, JSON.stringify(next, null, 2), 'utf-8');
  } catch {
    // 没有 manifest 的旧 bundle 照样能加稿：manifest 不是稿的前置条件
    manifest = null;
  }

  await appendAudit({ actor: 'human', action: 'draft.new', detail: `${target} v${version}` });
  return { ok: true, dir, path: target, content, version, manifest, as_of: createdAt };
});

handle('doc:draftList', draftListSchema, async (payload) => {
  const decision = await assertWritablePath(payload.dir, [artifactsDir()]);
  if (!decision.ok) return { ok: false, code: decision.code, error: decision.error };
  const articleDir = path.join(decision.path, '04-article');
  let names: string[] = [];
  try {
    names = await readdir(articleDir);
  } catch {
    return { ok: true, drafts: [] };
  }
  const drafts: Array<{ name: string; version: number; path: string; mtime: string; size: number }> = [];
  for (const name of names) {
    const version = parseDraftVersion(name);
    if (version === null) continue;
    const full = path.join(articleDir, name);
    try {
      const st = await stat(full);
      drafts.push({ name, version, path: full, mtime: st.mtime.toISOString(), size: st.size });
    } catch {
      // 读不到就跳过，不因为一份坏文件让整张列表挂掉
    }
  }
  drafts.sort((a, b) => a.version - b.version);
  return { ok: true, drafts };
});

// `/read` 不带路径时弹系统文件选择（渲染层只拿到路径，不碰文件内容）
handleVoid('dialog:pickFile', async (event) => {
  // 🔴 用发起调用的窗口，不用 getFocusedWindow：后者在窗口失焦时是 null，
  //    结果就是「点了选文件但什么都没发生」的静默失败（2026-12-10 实测踩到）。
  const win = BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow();
  if (!win) return { ok: false, error: '找不到可用窗口' };
  const res = await dialog.showOpenDialog(win, {
    title: '选择要读取的文件',
    properties: ['openFile'],
    filters: [{ name: '文本', extensions: ['md', 'markdown', 'txt', 'json', 'csv', 'log', 'yaml', 'yml'] }],
  });
  if (res.canceled || res.filePaths.length === 0) return { ok: false, canceled: true };
  const picked = res.filePaths[0];
  await appendAudit({ actor: 'human', action: 'dialog.pick_file', detail: picked });
  return { ok: true, path: picked };
});

// ── IPC：草稿恢复点（每 5s 快照 / 打开时检测 / 忽略时清除）──
handle('doc:recover', recoverWriteSchema, async (payload) => {
  const decision = await assertWritablePath(payload.path, [artifactsDir()]);
  if (!decision.ok) return { ok: false, code: decision.code, error: decision.error };
  await writeRecovery(decision.path, payload.content);
  return { ok: true, as_of: new Date().toISOString() };
});

handle('doc:recoverCheck', recoverPathSchema, async (payload) => {
  const decision = await assertWritablePath(payload.path, [artifactsDir()]);
  if (!decision.ok) return { ok: false, code: decision.code, error: decision.error };
  const found = await readRecovery(decision.path);
  if (!found) return { ok: true, exists: false };
  return { ok: true, exists: true, ...found };
});

handle('doc:recoverClear', recoverPathSchema, async (payload) => {
  const decision = await assertWritablePath(payload.path, [artifactsDir()]);
  if (!decision.ok) return { ok: false, code: decision.code, error: decision.error };
  await clearRecovery(decision.path);
  return { ok: true };
});

// 复制路径走主进程剪贴板：打包后是 file:// 页面，渲染层 navigator.clipboard 未必可用
handle('clipboard:write', clipboardWriteSchema, async (text) => {
  // Electron 45 的 clipboard.writeText 返回 Promise，await 一下保证写完再回执
  await Promise.resolve(clipboard.writeText(text) as unknown as void | Promise<void>);
  return { ok: true };
});

// ── IPC：工具 ──
handleVoid('tool:list', () => tools.list());

handle('tool:run', toolRunSchema, async (payload): Promise<ToolRunResponse> => {
  const cfg = loadConfig();
  return runTool(payload.name, payload.input, { allowedRoots: cfg.allowedRoots, actor: 'human' });
});

// ── IPC：场景包 ──
handleVoid('pack:list', (): PackSummary[] => {
  const cfg = loadConfig();
  return BUILTIN_PACKS.map((p) => ({
    id: p.id,
    name: p.name,
    version: p.version,
    tools: p.tools,
    active: p.id === cfg.packId,
  }));
});

// ── IPC：修改授权（M1c：三级 × 三范围 × 三时长；主进程唯一真源）──
handle('grant:check', grantCheckSchema, (payload) => {
  const cfg = loadConfig();
  const decision = grants().check({
    path: payload.path,
    level: payload.level,
    allowedRoots: [...cfg.writeRoots, ...(cfg.workspaceRoot ? [cfg.workspaceRoot] : [])],
  });
  return { ok: true, allowed: decision.ok, grant: decision.grant, reason: decision.reason };
});

handle('grant:save', grantSaveSchema, async (payload) => {
  const grant = grants().grant({ ...payload, source: 'ui' });
  await appendAudit({
    actor: 'human',
    action: 'grant.save',
    detail: `${grant.scope}/${grant.level}/${grant.duration} ${grant.path}`,
  });
  return { ok: true, grant };
});

handle('grant:revoke', grantRevokeSchema, async (payload) => {
  const removed = grants().revoke(payload.id);
  await appendAudit({ actor: 'human', action: 'grant.revoke', detail: `${payload.id} removed=${removed}` });
  return { ok: removed };
});

handleVoid('grant:list', () => ({ ok: true, grants: grants().list() }));

handleVoid('score:today', () => {
  // 每日首次访问触发一次（同日幂等）；失败返回 null，首页显示「基线积累中」而不是报错
  try {
    const db = openIndexDb();
    try {
      return { ok: true, snapshot: loadOrBuildSnapshot(db) };
    } finally {
      db.close();
    }
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
});

handleVoid('pack:current', () => {
  const cfg = loadConfig();
  const pack = getBuiltinPack(cfg.packId);
  return { id: cfg.packId, pack: pack ?? null, known: Boolean(pack) };
});

// ── IPC：账号（web_system auth；token 用 safeStorage 加密落盘）──
let accountService: AccountService | null = null;

function getAccountService(): AccountService {
  if (accountService) return accountService;
  const sessionFile = path.join(appDir(), 'auth-session.json');
  const store = createEncryptedSessionStore(
    () => {
      try {
        return readFileSync(sessionFile, 'utf-8') || null;
      } catch {
        return null;
      }
    },
    (text) => {
      if (!text) {
        rmSync(sessionFile, { force: true });
        return;
      }
      mkdirSync(path.dirname(sessionFile), { recursive: true });
      writeFileSync(sessionFile, text, { encoding: 'utf-8', mode: 0o600 });
      chmodSync(sessionFile, 0o600);
    },
    {
      available: () => safeStorage.isEncryptionAvailable(),
      encrypt: (plain) => safeStorage.encryptString(plain).toString('base64'),
      decrypt: (enc) => safeStorage.decryptString(Buffer.from(enc, 'base64')),
    },
  );
  accountService = createAccountService({
    baseUrl: process.env['FANGCUN_AUTH_BASE'] ?? 'https://local.kedouai.com/api',
    store,
    // gateway 6000 在 fetch blocked ports 里 → node:http；域名 HTTPS 用 Chromium 栈（信任本机证书/代理）
    requestJson: async (url, body) => {
      if (url.includes('127.0.0.1:6000') || url.includes('localhost:6000')) {
        return postJsonHttp(url, body);
      }
      const res = await net.fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      });
      return { status: res.status, text: await res.text() };
    },
  });
  return accountService;
}

handleVoid('auth:status', () => getAccountService().status());

handle('auth:register', authCredentialsSchema, async (payload) => {
  const res = await getAccountService().register(payload.username, payload.password);
  if (res.ok) await appendAudit({ actor: 'human', action: 'auth.register', detail: String(res.username ?? '') });
  return res;
});

handle('auth:login', authCredentialsSchema, async (payload) => {
  const res = await getAccountService().login(payload.username, payload.password);
  if (res.ok) await appendAudit({ actor: 'human', action: 'auth.login', detail: String(res.username ?? '') });
  return res;
});

handleVoid('auth:logout', async () => {
  getAccountService().logout();
  await appendAudit({ actor: 'human', action: 'auth.logout', detail: '' });
  return { ok: true };
});

// ── IPC：长期记忆（AI 只提议，用户确认/忽略/删除）──
handleVoid('memory:list', () => {
  const { active, pending } = listMemories();
  return { ok: true, active, pending };
});

handle('memory:confirm', memoryIdSchema, async (payload) => {
  const entry = confirmMemory(payload.id);
  if (entry) await appendAudit({ actor: 'human', action: 'memory.confirm', detail: payload.id });
  return { ok: Boolean(entry), entry };
});

handle('memory:reject', memoryIdSchema, async (payload) => {
  const ok = rejectMemory(payload.id);
  if (ok) await appendAudit({ actor: 'human', action: 'memory.reject', detail: payload.id });
  return { ok };
});

handle('memory:forget', memoryIdSchema, async (payload) => {
  const ok = forgetMemory(payload.id);
  if (ok) await appendAudit({ actor: 'human', action: 'memory.forget', detail: payload.id });
  return { ok };
});

// ── IPC：产物补丁（模型提议，用户应用/撤销）──
handle('artifact:apply', artifactApplySchema, async (payload) => {
  const cfg = loadConfig();
  const res = await applyArtifactToFile({
    path: payload.path,
    edits: payload.edits,
    roots: cfg.allowedRoots,
    level: 'ai-write',
    ...(cfg.workspaceRoot ? { spaceRoots: [cfg.workspaceRoot] } : {}),
  });
  if (res.ok) {
    await appendAudit({
      actor: 'human',
      action: 'artifact.apply',
      detail: `${payload.path} · ${payload.edits.length} 处`,
    });
  }
  return res;
});

handle('artifact:undo', artifactUndoSchema, async (payload) => {
  const cfg = loadConfig();
  const res = await undoArtifactApply({ path: payload.path, roots: cfg.allowedRoots });
  if (res.ok) {
    await appendAudit({ actor: 'human', action: 'artifact.undo', detail: payload.path });
  }
  return res;
});

handleVoid('workspace:tree', async () => {
  const cfg = loadConfig();
  if (!cfg.workspaceRoot) return { ok: true, spaceRoot: null, nodes: [] };
  const ws = await findWorkspace(cfg.workspaceRoot);
  if (!ws) return { ok: true, spaceRoot: null, nodes: [] };
  const nodes = await walkSpace(ws.spaceRoot, 0, { left: 500 });
  return { ok: true, spaceRoot: ws.spaceRoot, nodes };
});

// ── IPC：按路径打开（文件树点 md 用）──
handle('doc:openPath', docOpenPathSchema, async (payload) => {
  const cfg = loadConfig();
  const abs = path.resolve(payload.path);
  if (isSensitivePath(abs) || !isInsideRoots(abs, cfg.allowedRoots)) {
    return { ok: false, code: 'path_denied', error: '路径不在允许范围内' };
  }
  let real: string;
  try {
    real = await realpath(abs);
  } catch {
    return { ok: false, error: '文件不存在' };
  }
  if (isSensitivePath(real) || !isInsideRoots(real, cfg.allowedRoots)) {
    return { ok: false, code: 'path_denied', error: '路径不在允许范围内' };
  }
  const st = await stat(real);
  if (!st.isFile()) return { ok: false, error: '不是文件' };
  if (st.size > 2_000_000) return { ok: false, error: '文件过大（>2MB）' };
  const content = await readFile(real, 'utf-8');
  await appendAudit({ actor: 'human', action: 'doc.openPath', detail: real });
  return { ok: true, path: real, content };
});

// ── IPC：会话（P0：持久化 + 恢复最近一条）──
handleVoid('conversation:latest', async () => ({ ok: true, conversation: await latestConversation() }));
handle('conversation:new', conversationNewSchema, async (payload) => ({
  ok: true,
  conversation: await createConversation(payload.bundleId ? { bundleId: payload.bundleId } : {}),
}));
handle('conversation:for-scope', conversationScopeSchema, async (payload) => ({
  ok: true,
  conversation: await conversationForScope(payload.scope),
}));
handle('conversation:get', conversationGetSchema, async (payload) => ({
  ok: true,
  conversation: await getConversation(payload.id),
}));

interface TreeNode {
  name: string;
  path: string;
  type: 'dir' | 'file';
  children?: TreeNode[];
}

/** 文件树：3 层、最多 500 项，跳过 .fangcun/隐藏目录/node_modules；只收 md/txt */
async function walkSpace(dir: string, depth: number, budget: { left: number }): Promise<TreeNode[]> {
  if (depth > 3 || budget.left <= 0) return [];
  let names: string[] = [];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  names.sort((a, b) => a.localeCompare(b, 'zh-CN'));
  const dirs: TreeNode[] = [];
  const files: TreeNode[] = [];
  for (const name of names) {
    if (budget.left <= 0) break;
    if (name.startsWith('.') || name === 'node_modules') continue;
    const full = path.join(dir, name);
    try {
      const st = await lstat(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        budget.left -= 1;
        const children = await walkSpace(full, depth + 1, budget);
        dirs.push({ name, path: full, type: 'dir', children });
      } else if (/\.(md|txt)$/i.test(name)) {
        budget.left -= 1;
        files.push({ name, path: full, type: 'file' });
      }
    } catch {
      // 读不到就跳过
    }
  }
  return [...dirs, ...files];
}

// ── IPC：工作区（方寸空间）──
handleVoid('dialog:pickDirectory', async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow();
  if (!win) return { ok: false, error: '找不到可用窗口' };
  const res = await dialog.showOpenDialog(win, {
    title: '选择你的空间目录',
    message: '方寸会在这个目录里创建「方寸空间」并读写文件',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (res.canceled || res.filePaths.length === 0) return { ok: false, canceled: true };
  await appendAudit({ actor: 'human', action: 'workspace.pick', detail: res.filePaths[0] });
  return { ok: true, path: res.filePaths[0] };
});

handleVoid('workspace:get', async () => {
  const cfg = loadConfig();
  const workspace = cfg.workspaceRoot ? await findWorkspace(cfg.workspaceRoot) : null;
  const locale = workspace?.locale ?? cfg.locale;
  return { ok: true, workspace, locale, scaffold: resolveScaffold(locale) };
});

handle('workspace:init', workspaceInitSchema, async (payload) => {
  const res = await initWorkspace({
    root: payload.root,
    locale: payload.locale,
    ...(payload.name ? { name: payload.name } : {}),
  });
  const manifest = res.manifest;
  const creationsRel = manifest.paths['creations'] ?? '30-创作与产物';
  const legacyArtifacts = path.join(appDir(), 'artifacts');
  const target = path.join(manifest.spaceRoot, creationsRel);
  let migrated = { copied: [] as string[], skipped: [] as string[] };
  if (existsSync(legacyArtifacts) && path.resolve(legacyArtifacts) !== path.resolve(target)) {
    migrated = await migrateArtifacts(legacyArtifacts, target);
  }
  saveConfig({
    workspaceRoot: payload.root,
    workspaceId: manifest.id,
    workspaceName: manifest.name,
    locale: manifest.locale,
  });
  await appendAudit({
    actor: 'human',
    action: 'workspace.init',
    detail: `${manifest.spaceRoot} · ${manifest.locale} · created=${res.created.length} · moved=${migrated.copied.length}`,
  });
  return {
    ok: true,
    workspace: manifest,
    scaffold: resolveScaffold(manifest.locale),
    created: res.created,
    readmePath: res.readmePath,
    migrated,
  };
});

// ── IPC：设置 / 用量（A1：平台体验 vs 自己的 Token 账户）──
handleVoid('settings:get', () => ({ ok: true, settings: publicSettings(loadConfig()) }));

handle('settings:save', settingsSaveSchema, async (payload) => {
  const before = loadConfig();
  const res = saveConfig(payload);
  // 审计只记「改了什么模式 / 有没有换 key」，绝不记 token 值
  await appendAudit({
    actor: 'human',
    action: 'settings.save',
    detail: `mode=${payload.credentialMode ?? before.credentialMode} token=${payload.token ? 'replaced' : 'unchanged'} provider=${
      payload.provider ?? before.provider
    } evalModel=${payload.evalModel ? 'set' : 'unchanged'}`,
  });
  return { ok: true, path: res.path, settings: publicSettings(loadConfig()) };
});

handleVoid('usage:get', async () => {
  const cfg = loadConfig();
  const ledger = await readUsage();
  return {
    ok: true,
    ledger,
    quota: cfg.trialQuotaTokens,
    total: totalTokens(ledger),
    remaining: remainingTokens(ledger, cfg.trialQuotaTokens),
  };
});

handleVoid('usage:reset', async () => {
  const cfg = loadConfig();
  const ledger = await resetUsage();
  await appendAudit({ actor: 'human', action: 'usage.reset', detail: usagePath() });
  return { ok: true, ledger, quota: cfg.trialQuotaTokens, total: 0, remaining: cfg.trialQuotaTokens };
});

// ── IPC：审批 ──
handleVoid('approval:list', (): PendingApprovalInfo[] => listApprovals());

handle('approval:decide', approvalDecideSchema, async (payload) => {
  const cfg = loadConfig();
  return decideApproval(payload.id, payload.decision, {
    allowedRoots: cfg.allowedRoots,
    actor: 'human',
  });
});

// ── IPC：审计 / 状态 / 窗口 ──
handle('audit:append', auditAppendSchema, async (entry: Omit<AuditEntry, 'seq' | 'ts'>) => {
  await appendAudit(entry);
  return { ok: true };
});

handleVoid('app:status', (): AppStatus => {
  const cfg = loadConfig();
  return {
    appName: app.getName(),
    version: app.getVersion(),
    configPath: configPath(),
    aiSource: cfg.baseUrl,
    connected: 'unknown',
    tokenPresent: Boolean(cfg.token),
    packId: cfg.packId,
    sandboxed: SANDBOXED,
    provider: cfg.provider,
    ...(cfg.model ? { model: cfg.model } : {}),
    tokenSource: cfg.tokenSource,
    credentialPath: cfg.credentialPath,
    locale: cfg.locale,
    workspaceConfigured: Boolean(cfg.workspaceRoot),
    ...(cfg.workspaceRoot ? { workspaceRoot: cfg.workspaceRoot } : {}),
    ...(cfg.workspaceName ? { workspaceName: cfg.workspaceName } : {}),
    smoke: process.env['SCENARIO_SMOKE'] === '1',
  };
});

handleVoid('update:check', () => ({
  available: false,
  reason: '自动更新（electron-builder + updater）在 M2 接入，S1 未接线',
}));

on('win:minimize', () => {
  BrowserWindow.getFocusedWindow()?.minimize();
});

on('win:toggle-devtools', () => {
  const win = BrowserWindow.getFocusedWindow();
  if (!win) return;
  if (win.webContents.isDevToolsOpened()) win.webContents.closeDevTools();
  else win.webContents.openDevTools({ mode: 'detach' });
});

// 生命周期双钩子：退出/关窗回收 SSE，不残留连接
/** 增量索引（M1）：watcher 与它独占的库连接；退出时一起收 */
let indexWatcher: IndexWatcher | null = null;
let indexDb: DatabaseSync | null = null;
/** 评测调度：只跑免费判分（出题/Index Lift 必须显式触发） */
let evalScheduler: EvalScheduler | null = null;

function startIndexing(): void {
  try {
    const cfg = loadConfig();
    if (!cfg.indexWatch || cfg.indexRoots.length === 0) return;
    indexDb = openIndexDb();
    indexWatcher = startIndexWatcher({
      db: indexDb,
      roots: cfg.indexRoots,
      reconcileMs: cfg.indexReconcileMinutes * 60_000,
    });
    if (indexDb) {
      evalScheduler = startEvalScheduler({ db: indexDb });
    }
  } catch {
    // 索引是增强能力：起不来不阻断起窗，用户仍可手动 /index
    indexWatcher = null;
    indexDb?.close();
    indexDb = null;
  }
}

app.on('before-quit', () => {
  abortAgent();
  try {
    indexWatcher?.stop();
    evalScheduler?.stop();
    indexDb?.close();
  } catch {
    /* 退出路径不抛 */
  }
  indexWatcher = null;
  evalScheduler = null;
  indexDb = null;
});
app.on('window-all-closed', () => {
  abortAgent();
  if (process.platform !== 'darwin') app.quit();
});

void app.whenReady().then(() => {
  // macOS 菜单栏/关于面板的品牌名（开发态下系统菜单仍显示 Electron，属 Electron 运行时限制）
  app.setAboutPanelOptions({ applicationName: '方寸 Fangcun', applicationVersion: app.getVersion() });
  // 改名迁移：~/.scenariodesk → ~/.fangcun（复制不移动，旧目录保留）
  migrateLegacyAppDir();
  void migrateUnscopedConversations();
  syncMemoryLedger();
  // 🔴 dev 模式下 macOS 会用 Electron 默认图标（不是我们的），必须显式设置一次；
  //    打包后由 build/icon.icns 接管（electron-builder 约定路径）。
  if (process.platform === 'darwin' && !app.isPackaged && app.dock) {
    const iconPath = path.join(app.getAppPath(), 'resources', 'icon.png');
    try {
      app.dock.setIcon(iconPath);
    } catch {
      void appendAudit({ actor: 'system', action: 'icon.set_failed', detail: iconPath });
    }
  }
  // 权限默认全拒（07 §3.1）：摄像头/麦克风/通知/剪贴板读等一律不放行，
  // 要开必须由场景包显式声明（M1 接场景包权限表），不做"默认允许再收紧"。
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);

  createWindow();
  // 增量索引后台启动：不阻塞首屏；失败只影响自动更新，不影响手动 /index
  setTimeout(() => startIndexing(), 1500);
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});
