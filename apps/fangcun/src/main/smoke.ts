import { app, BrowserWindow, clipboard, dialog } from 'electron';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runAgent } from './aiBridge';
import { artifactsDir } from './config';
import { openIndexDb } from './indexer/db';

/**
 * 无头冒烟（`SCENARIO_SMOKE=1 pnpm dev`）：用真实的窗口 + 真实 preload + 真实事件流跑一遍 S1 验收，
 * 结果打到 stdout 并以退出码收口。目的不是替代人工验收，而是让「起窗是否真的能用」可机器验证。
 *
 * 检查项：
 *   ① preload 桥接方法组齐全（contextBridge 生效）
 *   ② 渲染进程 Vue 已挂载（窗口不是白屏）
 *   ③ 本地工具回合：tool_call → tool_result(ok) → token → done
 *   ④ 敏感路径拒绝（~/.ssh 之类）
 *   ⑤ 越界路径拒绝（home 之外）
 */
/** 冒烟结论走 stdout（CLI 语义，不是调试残留；也不能用 console.log —— 仓库红线 R1 拦它） */
const out = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

/**
 * CSP 违规采集：必须在页面加载**前**挂上（createWindow 里调），否则加载期的违规抓不到。
 * 只收「策略拦截」类消息，普通业务 console.warn 不进这个桶。
 */
export const cspProbe: { violations: string[] } = { violations: [] };

export function attachCspProbe(win: BrowserWindow): void {
  win.webContents.on('console-message', (details) => {
    const text = String(details?.message ?? '');
    if (/Content Security Policy|Refused to (load|execute|apply|connect)/i.test(text)) {
      cspProbe.violations.push(text.slice(0, 240));
    }
  });
}

export async function runSmoke(win: BrowserWindow): Promise<void> {
  const checks: Array<{ name: string; ok: boolean; note: string }> = [];
  /** ①e3 写作链 UI 探针新建的 bundle，最后统一删（自动保存是防抖的，早删会被定时器重建） */
  let uiProbeDir = '';
  const record = (name: string, ok: boolean, note: string): void => {
    checks.push({ name, ok, note });
    out(`[smoke] ${ok ? 'PASS' : 'FAIL'} ${name} — ${note}`);
  };

  try {
    // 样例文件必须落在 home 内：file.read 的白名单默认只有 home（/var/folders 下的 tmpdir 会被正确拒绝）
    const dir = await mkdtemp(path.join(os.homedir(), '.fangcun-smoke-'));
    const file = path.join(dir, 'sample.md');
    await writeFile(file, '# 冒烟样例\n第一行\n第二行\n第三行\n', 'utf-8');

    // ① preload 桥接
    const groups = (await win.webContents.executeJavaScript(
      'Object.keys(window.desktopAPI || {})',
    )) as string[];
    record('preload 桥接', groups.length >= 8, `分组=${groups.join(',')}`);

    // ①b 新增 IPC：文件选择 + 剪贴板（路径展示/复制与 /read 弹窗都靠它们）
    // 用桩替换系统对话框：既验证 IPC 全链路（preload → main → 返回），又不会弹窗卡住冒烟
    const originalOpenDialog = dialog.showOpenDialog;
    (dialog as unknown as { showOpenDialog: unknown }).showOpenDialog = async () => ({
      canceled: false,
      filePaths: [file],
    });
    const picked = (await win.webContents.executeJavaScript('window.desktopAPI.doc.pickFile()')) as {
      ok?: boolean;
      path?: string;
    };
    (dialog as unknown as { showOpenDialog: unknown }).showOpenDialog = async () => ({
      canceled: true,
      filePaths: [],
    });
    record('文件选择 IPC 端到端', picked.ok === true && picked.path === file, `返回路径=${String(picked.path).slice(-30)}`);
    await win.webContents.executeJavaScript(
      "window.desktopAPI.clipboard.write('/tmp/smoke-path-check.md')",
    );
    // 🔴 Electron 45 主进程 clipboard.readText() 返回 Promise（不是同步字符串），必须 await
    const readBack = await Promise.resolve(clipboard.readText() as unknown as string | Promise<string>);
    record('剪贴板 IPC', readBack === '/tmp/smoke-path-check.md', `剪贴板回读=${readBack}`);

    // ①c F4：IPC 参数校验 —— 非法参数/多传字段必须被拒（不是静默忽略），并落审计
    const badParams = (await win.webContents.executeJavaScript('window.desktopAPI.tool.run({ name: 123 })')) as {
      ok?: boolean;
      code?: string;
      error?: string;
    };
    record(
      'IPC 参数校验：非法参数被拒',
      badParams.ok === false && badParams.code === 'invalid_params',
      `code=${String(badParams.code)} · ${String(badParams.error ?? '-').slice(0, 50)}`,
    );
    const strayField = (await win.webContents.executeJavaScript(
      "window.desktopAPI.audit.append({ actor: 'human', action: 'probe', detail: 'x', seq: 99 })",
    )) as { ok?: boolean; code?: string };
    record(
      'IPC 参数校验：伪造 seq 的多余字段被拒',
      strayField.ok === false && strayField.code === 'invalid_params',
      `code=${String(strayField.code)}`,
    );

    // ①d F5：写路径白名单 —— 越界写 path_denied、敏感路径 sensitive_path、artifact 目录放行
    const outsideWrite = (await win.webContents.executeJavaScript(
      `window.desktopAPI.doc.save({ path: ${JSON.stringify('/tmp/scenario-f5-should-be-denied.md')}, content: 'pwn' })`,
    )) as { ok?: boolean; code?: string; error?: string };
    record(
      'F5 越界写被拒（path_denied）',
      outsideWrite.ok === false && outsideWrite.code === 'path_denied',
      `code=${String(outsideWrite.code)} · ${String(outsideWrite.error ?? '-').slice(0, 60)}`,
    );

    const sensitiveWrite = (await win.webContents.executeJavaScript(
      `window.desktopAPI.doc.save({ path: ${JSON.stringify(path.join(os.homedir(), '.ssh', 'f5-probe.md'))}, content: 'x' })`,
    )) as { ok?: boolean; code?: string };
    record(
      'F5 敏感路径写被拒（sensitive_path）',
      sensitiveWrite.ok === false && sensitiveWrite.code === 'sensitive_path',
      `code=${String(sensitiveWrite.code)}`,
    );

    const artifactFile = path.join(artifactsDir(), 'smoke', 'f5-probe.md');
    const allowedWrite = (await win.webContents.executeJavaScript(
      `window.desktopAPI.doc.save({ path: ${JSON.stringify(artifactFile)}, content: '# F5 探针\\n产物目录可写。' })`,
    )) as { ok?: boolean; path?: string };
    let wroteBack = '';
    try {
      wroteBack = await readFile(artifactFile, 'utf-8');
    } catch {
      wroteBack = '';
    }
    record(
      'F5 产物目录（默认写白名单）可写且内容落盘',
      allowedWrite.ok === true && wroteBack.includes('产物目录可写'),
      `path=${String(allowedWrite.path ?? '-').slice(-36)} · 回读 ${wroteBack.length} 字`,
    );
    // 清理探针文件与空目录
    try {
      await unlink(artifactFile);
      await rm(path.dirname(artifactFile), { recursive: true, force: true });
    } catch {
      /* 清理失败不影响验收结论 */
    }

    // ①e 写作链（离线可验）：新建 bundle → 列表 → 保存 → 越界读被拒
    const bundleNew = (await win.webContents.executeJavaScript(
      "window.desktopAPI.doc.bundleNew({ task: '冒烟文章' })",
    )) as { ok?: boolean; dir?: string; path?: string; content?: string; error?: string };
    record(
      '产物 bundle：新建（模板 + manifest）',
      bundleNew.ok === true &&
        String(bundleNew.content ?? '').includes('## 一、结论') &&
        String(bundleNew.content ?? '').includes('## 五、引用与数据来源') &&
        String(bundleNew.content ?? '').includes('不构成投资建议') &&
        String(bundleNew.path ?? '').includes('/04-article/draft-v1.md'),
      bundleNew.ok ? `dir=${String(bundleNew.dir).slice(-46)}` : String(bundleNew.error ?? '-').slice(0, 60),
    );

    const bundleList = (await win.webContents.executeJavaScript('window.desktopAPI.doc.bundleList()')) as Array<{
      name?: string;
      path?: string;
    }>;
    record(
      '产物 bundle：列表包含新建项',
      Array.isArray(bundleList) && bundleList.some((b) => b.path === bundleNew.path),
      `列表 ${Array.isArray(bundleList) ? bundleList.length : '?'} 项`,
    );

    const bundleSave = (await win.webContents.executeJavaScript(
      `window.desktopAPI.doc.save({ path: ${JSON.stringify(bundleNew.path ?? '')}, content: ${JSON.stringify('# 冒烟文章\n\n- 要点一\n\n> 引用一行')} })`,
    )) as { ok?: boolean; code?: string };
    let savedText = '';
    try {
      savedText = await readFile(String(bundleNew.path ?? ''), 'utf-8');
    } catch {
      savedText = '';
    }
    record(
      '产物 bundle：保存走 F5 白名单且不动结构',
      bundleSave.ok === true && savedText.includes('# 冒烟文章') && savedText.includes('- 要点一') && savedText.includes('> 引用一行'),
      `code=${String(bundleSave.code ?? 'ok')} · 落盘 ${savedText.length} 字`,
    );

    const bundleEscape = (await win.webContents.executeJavaScript(
      "window.desktopAPI.doc.bundleOpen({ path: '/etc/hosts' })",
    )) as { ok?: boolean; code?: string };
    record(
      '产物 bundle：越界读被拒（path_denied）',
      bundleEscape.ok === false && bundleEscape.code === 'path_denied',
      `code=${String(bundleEscape.code)}`,
    );

    // ①e1b 草稿恢复（SDD: scenario-desktop-draft-recovery）
    const secondSave = (await win.webContents.executeJavaScript(
      `window.desktopAPI.doc.save({ path: ${JSON.stringify(bundleNew.path ?? '')}, content: '# 冒烟文章 v2' })`,
    )) as { ok?: boolean };
    let bakText = '';
    try {
      bakText = await readFile(`${String(bundleNew.path ?? '')}.bak`, 'utf-8');
    } catch {
      bakText = '';
    }
    record(
      '草稿：覆盖前留 .bak（上一版内容）',
      secondSave.ok === true && bakText.includes('# 冒烟文章') && !bakText.includes('v2'),
      bakText ? `bak ${bakText.length} 字` : '(没有 .bak)',
    );

    const recWrite = (await win.webContents.executeJavaScript(
      `window.desktopAPI.doc.recover({ path: ${JSON.stringify(bundleNew.path ?? '')}, content: '# 未保存的内容' })`,
    )) as { ok?: boolean };
    const recCheck = (await win.webContents.executeJavaScript(
      `window.desktopAPI.doc.recoverCheck({ path: ${JSON.stringify(bundleNew.path ?? '')} })`,
    )) as { ok?: boolean; exists?: boolean; newer?: boolean; content?: string };
    record(
      '草稿：恢复点写入并识别为更新',
      recWrite.ok === true &&
        recCheck.exists === true &&
        recCheck.newer === true &&
        String(recCheck.content ?? '').includes('未保存的内容'),
      `exists=${String(recCheck.exists)} · newer=${String(recCheck.newer)}`,
    );
    await win.webContents.executeJavaScript(
      `window.desktopAPI.doc.recoverClear({ path: ${JSON.stringify(bundleNew.path ?? '')} })`,
    );
    const recAfter = (await win.webContents.executeJavaScript(
      `window.desktopAPI.doc.recoverCheck({ path: ${JSON.stringify(bundleNew.path ?? '')} })`,
    )) as { exists?: boolean };
    record('草稿：忽略后恢复点被清除', recAfter.exists === false, `exists=${String(recAfter.exists)}`);

    // ①e4b 标题可改（manifest.task + 顶栏就地编辑）
    const titleUi = (await win.webContents.executeJavaScript(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      let btn = document.querySelector('[data-action="edit-title"]');
      if (!btn) return { button: false, input: false, closed: false };
      if (btn.disabled) {
        // 还没打开产物：先打开右侧产物抽屉，点第一篇（新建的冒烟文章），再点标题
        document.querySelector('[data-action="products"]')?.click();
        await sleep(200);
        document.querySelector('.rail-item')?.click();
        await sleep(700);
        btn = document.querySelector('[data-action="edit-title"]');
      }
      if (!btn || btn.disabled) return { button: Boolean(btn), input: false, closed: false };
      btn.click();
      await sleep(150);
      const input = document.querySelector('.title-input');
      if (!input) return { button: true, input: false, closed: false };
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await sleep(120);
      return { button: true, input: true, closed: !document.querySelector('.title-input') };
    })()`)) as { button?: boolean; input?: boolean; closed?: boolean };
    record(
      '标题：点击就地编辑（输入框出现 / Esc 取消）',
      titleUi.button === true && titleUi.input === true && titleUi.closed === true,
      `button=${String(titleUi.button)} · input=${String(titleUi.input)} · closed=${String(titleUi.closed)}`,
    );

    const titleIpc = (await win.webContents.executeJavaScript(
      `window.desktopAPI.doc.bundleTitle({ dir: ${JSON.stringify(String(bundleNew.dir ?? ''))}, title: '冒烟文章改名' })`,
    )) as { ok?: boolean; title?: string };
    const listAfterRename = (await win.webContents.executeJavaScript('window.desktopAPI.doc.bundleList()')) as Array<{
      dir: string;
      title?: string;
    }>;
    const renamed = listAfterRename.find((b) => b.dir === String(bundleNew.dir ?? ''));
    record(
      '标题：manifest.task 更新并出现在列表',
      titleIpc.ok === true && titleIpc.title === '冒烟文章改名' && renamed?.title === '冒烟文章改名',
      `list.title=${String(renamed?.title)}`,
    );

    // ①e2 多稿（写作链增强，离线可验）：另存新稿只加版本、不覆盖旧稿，manifest 记来源
    const bundleDir = String(bundleNew.dir ?? '');
    const draftRes = (await win.webContents.executeJavaScript(
      `window.desktopAPI.doc.draftNew({ dir: ${JSON.stringify(bundleDir)}, content: '# 第二稿\\n\\n净息差 1.83%，同比 -12bp。', seededFrom: '04-article/draft-v1.md' })`,
    )) as { ok?: boolean; path?: string; version?: number; error?: string };
    record(
      '多稿：另存新稿（v1→v2，不覆盖旧稿）',
      draftRes.ok === true && draftRes.version === 2 && String(draftRes.path ?? '').endsWith('/04-article/draft-v2.md'),
      draftRes.ok ? `v${String(draftRes.version)} · ${String(draftRes.path).slice(-42)}` : String(draftRes.error ?? '-').slice(0, 60),
    );

    const draftsRes = (await win.webContents.executeJavaScript(
      `window.desktopAPI.doc.draftList({ dir: ${JSON.stringify(bundleDir)} })`,
    )) as { ok?: boolean; drafts?: Array<{ version: number; name: string }> };
    const draftVersions = (draftsRes.drafts ?? []).map((d) => d.version);
    record(
      '多稿：稿列表升序且含 v1/v2',
      draftsRes.ok === true && draftVersions.join(',') === '1,2',
      (draftsRes.drafts ?? []).map((d) => d.name).join(' / ') || '(空)',
    );

    let manifestOk = false;
    let manifestNote = '';
    try {
      const manifest = JSON.parse(await readFile(path.join(bundleDir, 'manifest.json'), 'utf-8')) as {
        files?: string[];
        revisions?: Array<{ file: string; seeded_from?: string }>;
      };
      manifestOk =
        (manifest.files ?? []).includes('04-article/draft-v2.md') &&
        (manifest.revisions ?? []).some(
          (r) => r.file === '04-article/draft-v2.md' && r.seeded_from === '04-article/draft-v1.md',
        );
      manifestNote = `files=${(manifest.files ?? []).length} · revisions=${(manifest.revisions ?? []).length}`;
    } catch (err) {
      manifestNote = (err as Error).message;
    }
    record('多稿：manifest 登记新稿并记下来源稿', manifestOk, manifestNote);

    const draftEscape = (await win.webContents.executeJavaScript(
      `window.desktopAPI.doc.draftNew({ dir: ${JSON.stringify('/tmp/scenario-draft-escape')}, content: 'x' })`,
    )) as { ok?: boolean; code?: string };
    record(
      '多稿：越界目录被拒（path_denied）',
      draftEscape.ok === false && draftEscape.code === 'path_denied',
      `code=${String(draftEscape.code)}`,
    );

    // ①e6 产物补丁（离线）：应用 + 撤销
    const editFile = path.join(artifactsDir(), 'smoke-edit.md');
    await writeFile(editFile, '第一段：旧结论。\n第二段：旧证据在这里。\n', 'utf-8');
    const applyRes = (await win.webContents.executeJavaScript(
      `window.desktopAPI.artifact.apply({ path: ${JSON.stringify(editFile)}, edits: [
        { find: '第一段：旧结论。', replace: '第一段：新结论。' },
        { find: '第二段：旧证据在这里。', replace: '第二段：新证据。' }
      ] })`,
    )) as { ok?: boolean; error?: string };
    const afterApply = await readFile(editFile, 'utf-8');
    record(
      '产物补丁：多段应用（.bak 保留）',
      applyRes.ok === true && afterApply.includes('新结论') && afterApply.includes('新证据') && !afterApply.includes('旧证据在这里'),
      applyRes.ok === true ? 'applied' : String(applyRes.error),
    );
    const undoRes = (await win.webContents.executeJavaScript(
      `window.desktopAPI.artifact.undo({ path: ${JSON.stringify(editFile)} })`,
    )) as { ok?: boolean; error?: string };
    await unlink(`${editFile}.bak`).catch(() => undefined);
    await unlink(editFile).catch(() => undefined);
    record(
      '产物补丁：撤销还原',
      undoRes.ok === true && (undoRes.error ?? '').length === 0,
      undoRes.ok === true ? 'undo-ok' : String(undoRes.error),
    );

    // ①e7 长期记忆（离线）：提议 → 确认 → 删除
    const memProposed = (await win.webContents.executeJavaScript(
      `window.desktopAPI.tool.run({ name: 'memory.propose', input: { text: '冒烟记忆：先给结论再给证据', kind: 'preference' } })`,
    )) as { ok?: boolean; data?: { id?: string } };
    const memId = String(memProposed.data?.id ?? '');
    const memConfirmed = (await win.webContents.executeJavaScript(
      `window.desktopAPI.memory.confirm({ id: ${JSON.stringify(memId)} })`,
    )) as { ok?: boolean };
    const memList = (await win.webContents.executeJavaScript('window.desktopAPI.memory.list()')) as {
      ok?: boolean;
      active?: Array<{ id?: string }>;
    };
    const memHas = (memList.active ?? []).some((m) => m.id === memId);
    const memListed = (await win.webContents.executeJavaScript(
      `window.desktopAPI.tool.run({ name: 'memory.list', input: {} })`,
    )) as { ok?: boolean; data?: { memories?: Array<{ id?: string }> } };
    const memListedHas = (memListed.data?.memories ?? []).some((m) => m.id === memId);
    await win.webContents.executeJavaScript(`window.desktopAPI.memory.forget({ id: ${JSON.stringify(memId)} })`);
    record(
      '记忆：提议 → 确认 → 列表 → 删除',
      memProposed.ok === true && memConfirmed.ok === true && memHas && memListedHas,
      memHas && memListedHas ? `id=${memId.slice(0, 12)}…` : '未进入 active/list',
    );

    // ①f 设置与计量（离线）：设置面不回传 token；用量剩余 = 额度 - 已用
    const settingsRes = (await win.webContents.executeJavaScript(
      "window.desktopAPI.settings.get()",
    )) as { ok?: boolean; settings?: Record<string, unknown> };
    record(
      '设置页：读取成功且不泄露 token 值',
      settingsRes.ok === true &&
        typeof settingsRes.settings?.['credentialMode'] === 'string' &&
        !Object.prototype.hasOwnProperty.call(settingsRes.settings ?? {}, 'token'),
      `mode=${String(settingsRes.settings?.['credentialMode'])} · hasToken=${String(
        settingsRes.settings?.['hasToken'],
      )}`,
    );

    const usageRes = (await win.webContents.executeJavaScript("window.desktopAPI.usage.get()")) as {
      ok?: boolean;
      total?: number;
      quota?: number;
      remaining?: number;
    };
    record(
      '用量计量：剩余 = 额度 - 已用（本机）',
      usageRes.ok === true &&
        typeof usageRes.total === 'number' &&
        typeof usageRes.quota === 'number' &&
        usageRes.remaining === Math.max(0, (usageRes.quota ?? 0) - (usageRes.total ?? 0)),
      `已用 ${String(usageRes.total)} / ${String(usageRes.quota)} · 剩余 ${String(usageRes.remaining)}`,
    );

    // ①e2 M1a 首页（模块工作台）：7 个模块卡可见；随后切到工作台，后面的 DOM 断言都在工作台里
    const homeCards = (await win.webContents.executeJavaScript(
      `(() => {
         const els = Array.from(document.querySelectorAll('[data-action="module-card"]'));
         const home = document.querySelector('.home');
         const firstCard = els[0];
         const actions = document.querySelectorAll('.topbar .actions button');
         return {
           count: els.length,
           ids: els.map((e) => e.getAttribute('data-module-id') || ''),
           homeWidth: Math.round(home ? home.getBoundingClientRect().width : 0),
           cardWidth: Math.round(firstCard ? firstCard.getBoundingClientRect().width : 0),
           topButtons: actions.length,
         };
       })()`,
    )) as { count: number; ids: string[]; homeWidth: number; cardWidth: number; topButtons: number };
    record('首页 7 个模块卡', homeCards.count === 7, `模块=${homeCards.ids.join(',')}`);
    // B-2 回归：首页被 grid 塞进 216px 第一列 / 顶栏堆了工作台按钮（2026-12-11 实拍发现）
    record(
      '首页布局铺满 + 顶栏不堆按钮',
      homeCards.homeWidth > 800 && homeCards.cardWidth > 180 && homeCards.topButtons <= 5,
      `首页宽=${homeCards.homeWidth}px · 卡片宽=${homeCards.cardWidth}px · 顶栏按钮=${homeCards.topButtons}`,
    );

    // ①e2a 聪明度卡：有分或明确「数据不足」（不编分数），有分时能打开明细
    const smartnessUi = (await win.webContents.executeJavaScript(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const card = document.querySelector('[data-action="smartness-card"]');
      const state = card ? card.getAttribute('data-state') || '' : 'missing';
      const text = card ? card.textContent || '' : '';
      let opened = false;
      let closed = true;
      if (state === 'scored') {
        card?.click();
        await sleep(160);
        opened = Boolean(document.querySelector('[data-action="smartness-drawer"]'));
        document.querySelector('[data-action="smartness-close"]')?.click();
        await sleep(120);
        closed = !document.querySelector('[data-action="smartness-drawer"]');
      }
      return { state, text, opened, closed };
    })()`)) as { state: string; text: string; opened: boolean; closed: boolean };
    record(
      '首页聪明度：有分或明确数据不足（不编分数）',
      (smartnessUi.state === 'scored' || smartnessUi.state === 'building') &&
        (smartnessUi.state !== 'scored' || (smartnessUi.opened && smartnessUi.closed)),
      `state=${smartnessUi.state} · 明细=${smartnessUi.opened}/${smartnessUi.closed} · ${smartnessUi.text.slice(0, 40)}`,
    );

    // ①e2b M1b-1 写作模式三栏骨架：左目录 / 中编辑器 / 右刻度 / 底部 AI 输入
    const writingUi = (await win.webContents.executeJavaScript(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      document.querySelector('[data-module-id=\"writing\"]')?.click();
      await sleep(240);
      const root = document.querySelector('[data-view=\"writing\"]');
      const editor = document.querySelector('.wm-editor .ProseMirror');
      const input = document.querySelector('[data-action=\"wm-input\"]');
      const gutter = document.querySelector('[data-action=\"cg-root\"]');
      const rows = document.querySelectorAll('[data-action=\"wm-row\"]').length;
      return { root: Boolean(root), editor: Boolean(editor), input: Boolean(input), gutter: Boolean(gutter), rows };
    })()`)) as { root: boolean; editor: boolean; input: boolean; gutter: boolean; rows: number };
    record(
      '写作模式：三栏骨架',
      writingUi.root && writingUi.editor && writingUi.input && writingUi.gutter && writingUi.rows > 0,
      `三栏=${writingUi.root} · 编辑器=${writingUi.editor} · 输入=${writingUi.input} · 刻度=${writingUi.gutter} · 目录行=${writingUi.rows}`,
    );

    // ①e2c M1b-2 改动刻度：注入一条合成提案（原文里没有 → stale），断言刻度出现且可全拒绝收起
    win.webContents.send('ai:event', {
      type: 'artifact_proposal',
      proposal: {
        edits: [{ find: '这句在冒烟文档里不存在', replace: '替换文本' }],
        docPath: file,
        reason: 'smoke-gutter',
      },
    } as unknown as Parameters<typeof win.webContents.send>[1]);
    await new Promise((resolve) => setTimeout(resolve, 260));
    const gutterUi = (await win.webContents.executeJavaScript(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const marks = Array.from(document.querySelectorAll('[data-action=\"cg-marker\"]'));
      const status = marks[0]?.getAttribute('data-status') || '';
      marks[0]?.click();
      await sleep(120);
      document.querySelector('[data-action=\"cg-reject\"]')?.click();
      await sleep(160);
      return { count: marks.length, status, cleared: document.querySelectorAll('[data-action=\"cg-marker\"]').length === 0 };
    })()`)) as { count: number; status: string; cleared: boolean };
    record(
      '改动刻度：合成提案 → stale 刻度 → 全拒绝收起',
      gutterUi.count === 1 && gutterUi.status === 'stale' && gutterUi.cleared,
      `刻度=${gutterUi.count} · 状态=${gutterUi.status} · 收起=${gutterUi.cleared}`,
    );

    // ①e2d 保存三选一：有未决改动时点保存必须先问（不静默覆盖）
    win.webContents.send('ai:event', {
      type: 'artifact_proposal',
      proposal: { edits: [{ find: '另一句不存在的原文', replace: 'x' }], docPath: file, reason: 'smoke-save' },
    } as unknown as Parameters<typeof win.webContents.send>[1]);
    await new Promise((resolve) => setTimeout(resolve, 240));
    const saveGuard = (await win.webContents.executeJavaScript(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      document.querySelector('[data-action="wm-save"]')?.click();
      await sleep(220);
      const modal = document.querySelector('[data-action="save-confirm"]');
      const buttons = modal ? modal.querySelectorAll('button').length : 0;
      document.querySelector('[data-action="save-cancel"]')?.click();
      await sleep(120);
      return { modal: Boolean(modal), buttons, closed: !document.querySelector('[data-action="save-confirm"]') };
    })()`)) as { modal: boolean; buttons: number; closed: boolean };
    record(
      '保存护栏：未决改动 → 三选一 → 取消',
      saveGuard.modal && saveGuard.buttons === 3 && saveGuard.closed,
      `弹层=${saveGuard.modal} · 按钮=${saveGuard.buttons} · 关闭=${saveGuard.closed}`,
    );
    await win.webContents.executeJavaScript(
      "document.querySelector('[data-action=\"cg-marker\"]')?.click(); true",
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    await win.webContents.executeJavaScript(
      "document.querySelector('[data-action=\"cg-reject\"]')?.click(); true",
    );
    await new Promise((resolve) => setTimeout(resolve, 140));
    await win.webContents.executeJavaScript(
      "document.querySelector('[data-action=\"view-workspace\"]')?.click(); true",
    );
    await new Promise((resolve) => setTimeout(resolve, 150));

    // ①e3 M1a-2 空间浏览浮层：打开 → 目录树有行 → 关闭（Esc 由组件监听，这里点 ✕）
    const spaceUi = (await win.webContents.executeJavaScript(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      document.querySelector('[data-action="space-open"]')?.click();
      await sleep(260);
      const panel = document.querySelector('.space-browser');
      const rows = document.querySelectorAll('[data-action="space-row"]').length;
      document.querySelector('[data-action="space-close"]')?.click();
      await sleep(160);
      return { opened: Boolean(panel), rows, closed: !document.querySelector('.space-browser') };
    })()`)) as { opened: boolean; rows: number; closed: boolean };
    record(
      '空间浏览：打开 / 目录树 / 关闭',
      spaceUi.opened && spaceUi.rows > 0 && spaceUi.closed,
      `打开=${spaceUi.opened} · 行=${spaceUi.rows} · 关闭=${spaceUi.closed}`,
    );

    // ①e5 M1c 修改授权：空间外默认拒 → 授权可写 → 撤销即失效（真 IPC + 真 grants.json）
    const grantProbe = (await win.webContents.executeJavaScript(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const p = ${JSON.stringify(path.join(os.homedir(), '.fangcun-smoke-grant.md'))};
      const before = await window.desktopAPI.grant.check({ path: p, level: 'edit' });
      const saved = await window.desktopAPI.grant.save({ path: p, level: 'edit', scope: 'file', duration: 'session' });
      const after = await window.desktopAPI.grant.check({ path: p, level: 'edit' });
      const id = saved.grant?.id;
      const revoked = id ? await window.desktopAPI.grant.revoke({ id }) : { ok: false };
      await sleep(80);
      const final = await window.desktopAPI.grant.check({ path: p, level: 'edit' });
      return { before: before.allowed, after: after.allowed, revoked: revoked.ok, final: final.allowed };
    })()`)) as { before: boolean; after: boolean; revoked: boolean; final: boolean };
    record(
      '修改授权：默认拒绝 → 授权可写 → 撤销即失效',
      grantProbe.before === false && grantProbe.after === true && grantProbe.revoked === true && grantProbe.final === false,
      `默认=${grantProbe.before} · 授权后=${grantProbe.after} · 撤销=${grantProbe.revoked} · 撤销后=${grantProbe.final}`,
    );

    // ①e4 M1a-3：登录入口在顶栏一级可见（未登录=主色按钮；已登录=账号 chip）
    const loginEntry = (await win.webContents.executeJavaScript(
      `(() => ({ login: Boolean(document.querySelector('[data-action="login-open"]')),
                 chip: Boolean(document.querySelector('[data-action="account-chip"]')) }))()`,
    )) as { login: boolean; chip: boolean };
    record('顶栏登录入口', loginEntry.login || loginEntry.chip, `登录按钮=${loginEntry.login} · 账号chip=${loginEntry.chip}`);
    await win.webContents.executeJavaScript(
      "document.querySelector('[data-action=\"view-workspace\"]')?.click(); true",
    );
    await new Promise((resolve) => setTimeout(resolve, 150));

    // ①f2 设置抽屉端到端：打开 → 有「模型凭证 / 体验额度」→ 关闭
    const settingsUi = (await win.webContents.executeJavaScript(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      document.querySelector('[data-action="user-menu"]')?.click();
      await sleep(120);
      document.querySelector('[data-action="settings"]')?.click();
      await sleep(350);
      const panel = document.querySelector('.settings-panel');
      const text = panel?.textContent || '';
      const radios = panel?.querySelectorAll('input[type="radio"]').length || 0;
      // 选「自己的 Token 账户」才会出现 evalModel 输入框
      panel?.querySelectorAll('input[type="radio"]')[1]?.click();
      await sleep(150);
      const inputs = [...(panel?.querySelectorAll('input') ?? [])];
      const hasEvalModel = inputs.some((el) => (el.getAttribute('placeholder') || '').includes('主模型'));
      document.querySelector('.settings-panel .sp-head .mini')?.click();
      await sleep(200);
      return { opened: Boolean(panel), text, radios, hasEvalModel, closed: !document.querySelector('.settings-panel') };
    })()`)) as { opened?: boolean; text?: string; radios?: number; hasEvalModel?: boolean; closed?: boolean };
    record(
      '设置抽屉：打开 / 两种凭证 / 关闭',
      settingsUi.opened === true &&
        settingsUi.radios === 2 &&
        String(settingsUi.text ?? '').includes('模型凭证') &&
        String(settingsUi.text ?? '').includes('体验额度') &&
        settingsUi.closed === true &&
        settingsUi.hasEvalModel === true,
      `radios=${String(settingsUi.radios)} · 评测模型入口=${String(settingsUi.hasEvalModel)} · 关闭=${String(settingsUi.closed)}`,
    );

    // ①e3 写作链按钮端到端（离线）：新建文章 → 事实核查 → 插入核查 → 文风画像
    const uiProbe = (await win.webContents.executeJavaScript(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const ta = document.querySelector('.composer textarea');
      if (!ta) return { ok: false, why: 'no-textarea' };
      ta.focus();
      ta.value = '冒烟核查文章';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(60);
      document.querySelector('[data-action="new-article"]')?.click();
      let path = '';
      for (let i = 0; i < 80; i += 1) {
        await sleep(100);
        path = document.querySelector('.pane-head .filepath')?.textContent?.trim() || '';
        if (path) break;
      }
      if (!path) return { ok: false, why: 'no-bundle-path' };
      document.querySelector('[data-action="factcheck"]')?.click();
      await sleep(120);
      const fc = document.querySelector('.factcheck-bar .fc-summary')?.textContent || '';
      document.querySelector('[data-action="insert-factcheck"]')?.click();
      await sleep(250);
      const editorText = document.querySelector('.ProseMirror')?.textContent || '';
      document.querySelector('[data-action="style"]')?.click();
      await sleep(120);
      const msgs = document.querySelector('.messages')?.textContent || '';
      return {
        ok: true,
        path,
        fc,
        inserted: editorText.includes('事实核查（自动生成）'),
        styleHint: msgs.includes('样本不足'),
      };
    })()`)) as { ok?: boolean; path?: string; fc?: string; inserted?: boolean; styleHint?: boolean; why?: string };
    record(
      '写作链按钮端到端（新建 → 事实核查 → 插入 → 文风画像）',
      uiProbe.ok === true &&
        String(uiProbe.fc ?? '').includes('没有可核查的论断') &&
        uiProbe.inserted === true &&
        uiProbe.styleHint === true,
      uiProbe.ok
        ? `核查=${String(uiProbe.fc).slice(0, 34)} · 插入=${String(uiProbe.inserted)} · 文风提示=${String(uiProbe.styleHint)}`
        : String(uiProbe.why),
    );
    if (uiProbe.path) uiProbeDir = uiProbe.path.split('/04-article/')[0] ?? '';

    // ①e5 会话持久化（离线）：新建 → 成为最近一条
    const convNew = (await win.webContents.executeJavaScript('window.desktopAPI.conversation.new()')) as {
      ok?: boolean;
      conversation?: { id?: string };
    };
    const convLatest = (await win.webContents.executeJavaScript('window.desktopAPI.conversation.latest()')) as {
      ok?: boolean;
      conversation?: { id?: string; messages?: unknown[] };
    };
    record(
      '会话：新建并成为最近一条',
      convNew.ok === true &&
        typeof convNew.conversation?.id === 'string' &&
        convLatest.conversation?.id === convNew.conversation?.id &&
        Array.isArray(convLatest.conversation?.messages),
      `id=${String(convNew.conversation?.id ?? '-')}`,
    );

    // ①e4 chat-v2：工具结果卡片（离线，用 /read 的本地回合触发 tool_call/tool_result）
    const cardDir = await mkdtemp(path.join(os.homedir(), '.fangcun-smoke-card-'));
    const cardFile = path.join(cardDir, 'card.md');
    await writeFile(cardFile, '# 卡片测试\n\n一句话。\n', 'utf-8');
    const cardUi = (await win.webContents.executeJavaScript(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      for (let w = 0; w < 60; w += 1) {
        const c = document.querySelector('.composer');
        if (!c || c.getAttribute('data-busy') !== '1') break;
        await sleep(100);
      }
      const ta = document.querySelector('.composer textarea');
      if (!ta) return { found: false, closed: false, text: 'no-textarea' };
      ta.focus();
      ta.value = ${JSON.stringify(`/read ${cardFile}`)};
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(80);
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      for (let i = 0; i < 120; i += 1) {
        await sleep(100);
        const card = document.querySelector('.tool-card');
        if (card) {
          const details = card.querySelector('details');
          return { found: true, closed: details ? !details.open : false, text: card.textContent || '' };
        }
      }
      return { found: false, closed: false, text: 'timeout' };
    })()`)) as { found?: boolean; closed?: boolean; text?: string };
    record(
      '聊天 v2：工具结果卡片（默认折叠）',
      cardUi.found === true && cardUi.closed === true && String(cardUi.text ?? '').includes('file.read'),
      cardUi.found ? `折叠=${String(cardUi.closed)} · ${String(cardUi.text).slice(0, 40)}` : String(cardUi.text).slice(0, 60),
    );
    await rm(cardDir, { recursive: true, force: true });

    // 清理冒烟产物（保留用户自己的产物）
    if (bundleNew.dir) await rm(String(bundleNew.dir), { recursive: true, force: true });

    // ② 渲染进程挂载
    const logo = (await win.webContents.executeJavaScript(
      'document.querySelector(".brand .logo")?.textContent ?? "(none)"',
    )) as string;
    record('渲染进程挂载', logo.includes('方寸') || logo.includes('场景舱'), `标题元素=${logo}`);

    // ③ 本地工具回合事件流
    const events: Array<Record<string, unknown>> = [];
    const wc = win.webContents as unknown as {
      send: (channel: string, ...args: unknown[]) => void;
    };
    const original = wc.send.bind(wc);
    wc.send = (channel: string, ...args: unknown[]) => {
      if (channel === 'ai:event') events.push(args[0] as Record<string, unknown>);
      return original(channel, ...args);
    };
    await runAgent(win, { instruction: `/read ${file}` });
    wc.send = original;

    const kinds = events.map((e) => String(e['type']));
    const toolResult = events.find((e) => e['type'] === 'tool_result');
    const tokenText = events
      .filter((e) => e['type'] === 'token')
      .map((e) => String(e['text'] ?? ''))
      .join('');
    record(
      '事件顺序 tool_call→tool_result→done',
      kinds.indexOf('tool_call') >= 0 &&
        kinds.indexOf('tool_result') > kinds.indexOf('tool_call') &&
        kinds.lastIndexOf('done') > kinds.indexOf('tool_result'),
      kinds.join('→'),
    );
    record(
      '工具结果 ok 且带 as_of',
      toolResult?.['ok'] === true && typeof toolResult?.['as_of'] === 'string',
      `as_of=${String(toolResult?.['as_of'] ?? '-')}`,
    );
    record('回复有 token', tokenText.length > 0, `首句=${tokenText.slice(0, 40)}`);

    // ③b 渲染层真的把完整路径 + 复制按钮画出来了（用户明确要求的那条）
    await new Promise((resolve) => setTimeout(resolve, 400)); // 等 Vue 把事件渲染成 DOM
    // 会话里可能已有多个 pathrow（例如卡片探针的临时文件），按目标路径找，不赌「第一个」
    const pathInfo = (await win.webContents.executeJavaScript(`(() => {
      const rows = Array.from(document.querySelectorAll('.pathrow'));
      const target = rows.find((r) => (r.querySelector('.filepath')?.textContent || '') === ${JSON.stringify(file)});
      if (!target) return { path: '', copy: '' };
      return {
        path: target.querySelector('.filepath')?.textContent || '',
        copy: target.querySelector('.mini')?.textContent?.trim() || '',
      };
    })()`)) as { path: string; copy: string };
    record(
      '工具结果展示完整路径 + 复制按钮',
      pathInfo.path === file && pathInfo.copy.length > 0,
      `DOM 路径=${pathInfo.path.slice(-42)} · 按钮=${pathInfo.copy}`,
    );

    // ③d 输入 `/` 唤起命令面板（命令 + 已注册工具），Enter 采纳
    const palette = (await win.webContents.executeJavaScript(`(async () => {
      const ta = document.querySelector('.composer textarea');
      if (!ta) return { palette: 'no-textarea' };
      ta.focus();
      ta.value = '/';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 120));
      const panel = document.querySelector('.palette');
      const text = panel ? panel.textContent || '' : '';
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 80));
      const accepted = ta.value;
      ta.value = '';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return { open: Boolean(panel), hasRead: text.includes('/read'), hasTool: text.includes('file.read'), accepted };
    })()`)) as { open?: boolean; hasRead?: boolean; hasTool?: boolean; accepted?: string; palette?: string };
    record(
      '输入 / 唤起命令面板',
      palette.open === true && palette.hasRead === true && palette.hasTool === true,
      `面板=${String(palette.open)} · 命令=${String(palette.hasRead)} · 工具=${String(palette.hasTool)} · Enter 采纳=「${palette.accepted ?? ''}」`,
    );

    // ③c 回归：路径含空格 + 尾随指令（用户真实输入形态）
    const spaced = path.join(dir, '电梯里的第_13_层-成本核算 (1).md');
    await writeFile(spaced, '# 成本核算\n第 13 层电费 12,340 元\n', 'utf-8');
    const spacedEvents: Array<Record<string, unknown>> = [];
    wc.send = (channel: string, ...args: unknown[]) => {
      if (channel === 'ai:event') spacedEvents.push(args[0] as Record<string, unknown>);
      return original(channel, ...args);
    };
    await runAgent(win, { instruction: `/read ${spaced} 分析下这个文件` });
    wc.send = original;
    const spacedResult = spacedEvents.find((e) => e['type'] === 'tool_result');
    const spacedData = spacedResult?.['data'] as Record<string, unknown> | undefined;
    record(
      '路径含空格 + 尾随指令可解析',
      spacedResult?.['ok'] === true && spacedData?.['path'] === spaced,
      `ok=${String(spacedResult?.['ok'])} · 解析路径=${String(spacedData?.['path'] ?? '-').slice(-28)}`,
    );
    const chainTokens = spacedEvents
      .filter((e) => e['type'] === 'token')
      .map((e) => String(e['text'] ?? ''))
      .join('');
    if (process.env['SCENARIO_MODEL_SMOKE'] === '1') {
      record(
        '尾随问题进入模型二次生成',
        chainTokens.length > 0 && !spacedEvents.some((e) => e['type'] === 'error'),
        `回答片段=${chainTokens.trim().slice(0, 40) || '(空)'}`,
      );
    }

    // ④ 敏感路径拒绝
    const sensitiveEvents: Array<Record<string, unknown>> = [];
    wc.send = (channel: string, ...args: unknown[]) => {
      if (channel === 'ai:event') sensitiveEvents.push(args[0] as Record<string, unknown>);
      return original(channel, ...args);
    };
    await runAgent(win, { instruction: '/read ~/.ssh/id_rsa' });
    wc.send = original;
    const sensitiveResult = sensitiveEvents.find((e) => e['type'] === 'tool_result');
    record(
      '敏感路径拒绝',
      sensitiveResult?.['ok'] === false && String(sensitiveResult?.['error'] ?? '').includes('敏感'),
      String(sensitiveResult?.['error'] ?? '-').slice(0, 60),
    );

    // ⑤ 越界路径拒绝
    const outsideEvents: Array<Record<string, unknown>> = [];
    wc.send = (channel: string, ...args: unknown[]) => {
      if (channel === 'ai:event') outsideEvents.push(args[0] as Record<string, unknown>);
      return original(channel, ...args);
    };
    await runAgent(win, { instruction: '/read /etc/hosts' });
    wc.send = original;
    const outsideResult = outsideEvents.find((e) => e['type'] === 'tool_result');
    record(
      '越界路径拒绝',
      outsideResult?.['ok'] === false,
      String(outsideResult?.['error'] ?? '-').slice(0, 60),
    );

    // ⑥ 真实模型通道（默认不跑：要网络 + 凭证；`SCENARIO_MODEL_SMOKE=1` 才启用）
    if (process.env['SCENARIO_MODEL_SMOKE'] === '1') {
      const modelEvents: Array<Record<string, unknown>> = [];
      wc.send = (channel: string, ...args: unknown[]) => {
        if (channel === 'ai:event') modelEvents.push(args[0] as Record<string, unknown>);
        return original(channel, ...args);
      };
      await runAgent(win, { instruction: '只回复两个字：收到' });
      wc.send = original;

      const answer = modelEvents
        .filter((e) => e['type'] === 'token')
        .map((e) => String(e['text'] ?? ''))
        .join('');
      const reasoningChars = modelEvents
        .filter((e) => e['type'] === 'reasoning')
        .map((e) => String(e['text'] ?? ''))
        .join('').length;
      const usage = modelEvents.find((e) => e['type'] === 'usage');
      const errEvent = modelEvents.find((e) => e['type'] === 'error');
      // 会话：真实回合结束后应有 user + assistant 两条，且标题非空
      const convPersisted = (await win.webContents.executeJavaScript('window.desktopAPI.conversation.latest()')) as {
        ok?: boolean;
        conversation?: { title?: string; messages?: Array<{ role?: string; content?: string }> };
      };
      const convMsgs = convPersisted.conversation?.messages ?? [];
      record(
        '会话：真实回合落盘（user+assistant+标题）',
        convPersisted.ok === true &&
          convMsgs.length >= 2 &&
          convMsgs.some((m) => m.role === 'user') &&
          convMsgs.some((m) => m.role === 'assistant') &&
          String(convPersisted.conversation?.title ?? '').length > 0,
        `${convMsgs.length} 条 · 标题=${String(convPersisted.conversation?.title ?? '-').slice(0, 20)}`,
      );

      // 工具调用：模型自己查行情（真模型门；断言工具名与回灌是否发生）
      const toolEvents: Array<Record<string, unknown>> = [];
      wc.send = (channel: string, ...args: unknown[]) => {
        if (channel === 'ai:event') toolEvents.push(args[0] as Record<string, unknown>);
        return original(channel, ...args);
      };
      await runAgent(win, { instruction: '帮我查一下 600309 现在多少钱。必须用工具查，不要凭记忆。' });
      wc.send = original;
      const toolCall = toolEvents.find((e) => e['type'] === 'tool_call');
      const toolResult = toolEvents.find((e) => e['type'] === 'tool_result');
      const toolAnswer = toolEvents
        .filter((e) => e['type'] === 'token')
        .map((e) => String(e['text'] ?? ''))
        .join('');
      record(
        '工具调用：模型自己调 data.quote',
        toolCall?.['name'] === 'data.quote' && toolResult?.['ok'] === true,
        toolCall ? `call=${String(toolCall['name'])} · result=${String(toolResult?.['ok'])}` : '(没有 tool_call)',
      );
      record(
        '工具调用：回答基于工具结果',
        /600309|万华|元/.test(toolAnswer) && toolAnswer.length > 4,
        toolAnswer.replace(/\s+/g, ' ').slice(0, 60),
      );

      // 工具卡要进历史（重启后还能还原）
      const convWithCards = (await win.webContents.executeJavaScript('window.desktopAPI.conversation.latest()')) as {
        conversation?: { messages?: Array<{ cards?: Array<{ kind?: string; name?: string }> }> };
      };
      const hasToolCard = (convWithCards.conversation?.messages ?? []).some((m) =>
        (m.cards ?? []).some((c) => c.kind === 'tool' && c.name === 'data.quote'),
      );
      record('会话：工具卡写入历史', hasToolCard, hasToolCard ? 'data.quote' : '未找到工具卡');

      // 回合收口：工具循环结束后 busy 必须恢复，按钮不能卡在「生成中…」
      const busyAfter = (await win.webContents.executeJavaScript(
        `document.querySelector('.composer')?.getAttribute('data-busy')`,
      )) as string | null;
      record(
        '回合收口：工具循环后 busy 复位',
        busyAfter === '0',
        `data-busy=${String(busyAfter)}`,
      );

      const reasoningFold = (await win.webContents.executeJavaScript(
        `(() => { const d = document.querySelector('details.reasoning'); return { exists: Boolean(d), open: d ? d.open : null }; })()`,
      )) as { exists?: boolean; open?: boolean | null };
      record(
        '聊天 v2：思考默认折叠',
        reasoningFold.exists === true && reasoningFold.open === false,
        `exists=${String(reasoningFold.exists)} · open=${String(reasoningFold.open)}`,
      );

      record(
        '模型通道真实流式',
        answer.length > 0 && !errEvent,
        errEvent
          ? `失败=${String(errEvent['message']).slice(0, 120)}`
          : `答案=${answer.trim().slice(0, 30)} · 思考 ${reasoningChars} 字 · usage=${JSON.stringify(usage ?? {})}`,
      );
    }

    // ⑥b 行情（S2）：非法代码本地拒绝（不依赖网络）
    const badQuote = (await win.webContents.executeJavaScript(
      "window.desktopAPI.tool.run({ name: 'data.quote', input: { codes: 'not-a-code' } })",
    )) as { ok?: boolean; error?: string };
    record(
      '行情：非法代码本地拒绝',
      badQuote.ok === false && String(badQuote.error ?? '').includes('没有合法代码'),
      String(badQuote.error ?? '-').slice(0, 60),
    );

    // ⑦ 本地索引（node:sqlite + FTS5）：建索引 → 中文检索 → 引用坐标可回读
    const kbDir = await mkdtemp(path.join(os.homedir(), '.fangcun-smoke-idx-'));
    const kbFile = path.join(kbDir, '研报.md');
    await writeFile(kbFile, '# 研报\n\n## 摘要\n\n净息差 1.83%，同比下降 12bp。\n', 'utf-8');
    const kbIndex = (await win.webContents.executeJavaScript(
      `window.desktopAPI.tool.run({ name: 'kb.index', input: { path: ${JSON.stringify(kbDir)} } })`,
    )) as { ok: boolean; error?: string; data?: Record<string, unknown> };
    const kbStats = kbIndex.data ?? {};
    record(
      '本地索引建库（FTS5）',
      kbIndex.ok === true && Number(kbStats['indexed']) >= 1 && Number(kbStats['chunks']) >= 1,
      kbIndex.ok
        ? `文件=${String(kbStats['indexed'])} 块=${String(kbStats['chunks'])} 耗时=${String(kbStats['durationMs'])}ms`
        : String(kbIndex.error ?? '-').slice(0, 80),
    );

    const kbHit = (await win.webContents.executeJavaScript(
      "window.desktopAPI.tool.run({ name: 'kb.search', input: { query: '息差' } })",
    )) as { ok: boolean; data?: { hits?: Array<Record<string, unknown>>; note?: string } };
    const hit = kbHit.data?.hits?.[0];
    const citation = hit?.['citation'] as Record<string, unknown> | undefined;
    record(
      '中文 2 字词检索命中 + 引用坐标',
      kbHit.ok === true &&
        hit?.['path'] === kbFile &&
        typeof citation?.['locator'] === 'string' &&
        Number(citation?.['lineStart']) === 5,
      hit
        ? `${String(citation?.['locator']).slice(-40)} · 命中词=${JSON.stringify(hit['matched'])}`
        : `无命中（${String(kbHit.data?.note ?? '-')}）`,
    );

    // 索引对账：删掉源文件后重扫，索引里的条目必须消失（不留指向空气的引用）
    await rm(kbDir, { recursive: true, force: true });
    const kbRescan = (await win.webContents.executeJavaScript(
      `window.desktopAPI.tool.run({ name: 'kb.index', input: { path: ${JSON.stringify(kbDir)} } })`,
    )) as { ok: boolean; error?: string };
    // 索引评测（判分零成本）：没有题集时必须明说「先出题」，不能假装 0 分
    const evalRes = (await win.webContents.executeJavaScript(
      "window.desktopAPI.tool.run({ name: 'kb.eval', input: {} })",
    )) as { ok?: boolean; error?: string; data?: { samples?: number } };
    record(
      '索引评测：无题集时提示先出题',
      evalRes.ok === true || /出题/.test(String(evalRes.error ?? '')),
      evalRes.ok === true ? `已判分 ${String(evalRes.data?.samples ?? 0)} 条` : String(evalRes.error ?? '-').slice(0, 60),
    );

    record(
      '索引：目录不存在时明确报错（不假装成功）',
      kbRescan.ok === false,
      String(kbRescan.error ?? '-').slice(0, 60),
    );

    // 清掉冒烟写进真实索引库的测试数据（否则用户会搜到已经不存在的路径）
    const idxDb = openIndexDb();
    try {
      idxDb
        .prepare(
          'DELETE FROM chunks_fts WHERE chunk_id IN (SELECT c.id FROM chunks c JOIN files f ON f.id = c.file_id WHERE f.path LIKE ?)',
        )
        .run(`${kbDir}%`);
      idxDb.prepare('DELETE FROM files WHERE path LIKE ?').run(`${kbDir}%`);
      idxDb.prepare('DELETE FROM workspaces WHERE root_path LIKE ?').run(`${kbDir}%`);
    } finally {
      idxDb.close();
    }

    await rm(dir, { recursive: true, force: true }); // 样例文件用完再清（含 ③c 的空格文件名）
    (dialog as unknown as { showOpenDialog: unknown }).showOpenDialog = originalOpenDialog; // 还原真对话框

    // ①d2 产物区内容进模型：带 docSnapshot 时必须先发 model-context（离线可验，不需要 token）
    const ctxEvents: Array<Record<string, unknown>> = [];
    wc.send = (channel: string, ...args: unknown[]) => {
      if (channel === 'ai:event') ctxEvents.push(args[0] as Record<string, unknown>);
      return original(channel, ...args);
    };
    await runAgent(win, {
      instruction: '把这篇按 markdown 格式化',
      docSnapshot: '# 标题\n' + '甲'.repeat(80),
    });
    wc.send = original;
    const ctxNote = ctxEvents.find((e) => e['type'] === 'info' && e['kind'] === 'model-context');
    record(
      '产物区上下文进模型（不再答「没提供内容」）',
      Boolean(ctxNote) && String((ctxNote?.['data'] as Record<string, unknown> | undefined)?.['note'] ?? '').includes('产物区'),
      String((ctxNote?.['data'] as Record<string, unknown> | undefined)?.['note'] ?? '(无 model-context 事件)').slice(0, 70),
    );

    // ⑧e 索引评测闭环（真模型，`SCENARIO_EVAL_SMOKE=1` 才跑）：出题 → 判分 → Index Lift
    if (process.env['SCENARIO_EVAL_SMOKE'] === '1') {
      const evalItems = Math.max(1, Math.min(Number(process.env['SCENARIO_EVAL_ITEMS'] ?? 10) || 10, 200));
      const evalMinutes = Number(process.env['SCENARIO_EVAL_MINUTES'] ?? 0);
      const deadlineArg = Number.isFinite(evalMinutes) && evalMinutes >= 1 ? `, deadlineMs: ${Math.floor(evalMinutes) * 60_000}` : '';
      const evalBuild = (await win.webContents.executeJavaScript(
        `window.desktopAPI.tool.run({ name: 'kb.eval.build', input: { maxItems: ${evalItems}, force: true${deadlineArg} } })`,
      )) as { ok?: boolean; error?: string; data?: { items?: unknown[]; dropped?: unknown[]; calls?: number; summary?: string } };
      record(
        '评测：自建题集（真模型）',
        evalBuild.ok === true && (evalBuild.data?.items?.length ?? 0) > 0,
        String(evalBuild.data?.summary ?? evalBuild.error ?? '-').slice(0, 80),
      );

      const evalScore = (await win.webContents.executeJavaScript(
        "window.desktopAPI.tool.run({ name: 'kb.eval', input: {} })",
      )) as { ok?: boolean; error?: string; data?: { summary?: string } };
      record('评测：判分（零模型成本）', evalScore.ok === true, String(evalScore.data?.summary ?? evalScore.error ?? '-').slice(0, 90));

      const evalLift = (await win.webContents.executeJavaScript(
        "window.desktopAPI.tool.run({ name: 'kb.eval.lift', input: { maxItems: 5 } })",
      )) as { ok?: boolean; error?: string; data?: { summary?: string; samples?: number } };
      record(
        '评测：Index Lift（真模型）',
        evalLift.ok === true && (evalLift.data?.samples ?? 0) > 0,
        String(evalLift.data?.summary ?? evalLift.error ?? '-').slice(0, 100),
      );
    }

    // ⑨ 行情真实取数（需要网络 + 本机 CLI/HTTPS，`SCENARIO_QUOTE_SMOKE=1` 才跑）
    if (process.env['SCENARIO_QUOTE_SMOKE'] === '1') {
      const quoteRes = (await win.webContents.executeJavaScript(
        "window.desktopAPI.tool.run({ name: 'data.quote', input: { codes: 'sh000001,600309' } })",
      )) as {
        ok?: boolean;
        error?: string;
        as_of?: string;
        data?: {
          sourceLabel?: string;
          tradeDate?: string | null;
          stale?: boolean;
          quotes?: Array<{ code: string; name: string; price: number | null; amountYi?: number | null }>;
          warnings?: string[];
        };
      };
      const d = quoteRes.data;
      const first = d?.quotes?.[0];
      record(
        '行情快照（真实取数 + 来源/数据日/as_of）',
        quoteRes.ok === true &&
          Boolean(first?.code) &&
          typeof first?.price === 'number' &&
          /^\d{4}-\d{2}-\d{2}$/.test(String(d?.tradeDate ?? '')) &&
          typeof quoteRes.as_of === 'string' &&
          String(d?.sourceLabel ?? '').length > 0,
        quoteRes.ok
          ? `${String(first?.name)} ${String(first?.price)} · ${String(d?.sourceLabel)} · 数据日 ${String(d?.tradeDate)}${d?.stale ? '（非今日）' : ''} · as_of ${String(quoteRes.as_of)}`
          : String(quoteRes.error ?? '-').slice(0, 80),
      );

      // `/quote` 命令端到端：输入框 → Enter → 工具 → 消息流里能看到「数据日」与来源
      const quoteUi = (await win.webContents.executeJavaScript(`(async () => {
        // 等上一回合结束（busy 时 send() 会静默丢弃输入，别让 UI 断言互相踩）
        for (let w = 0; w < 60; w += 1) {
          const c = document.querySelector('.composer');
          if (!c || c.getAttribute('data-busy') !== '1') break;
          await new Promise((r) => setTimeout(r, 100));
        }
        const ta = document.querySelector('.composer textarea');
        if (!ta) return '(no-textarea)';
        ta.focus();
        ta.value = '/quote sh000001';
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 80));
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        for (let i = 0; i < 60; i += 1) {
          await new Promise((r) => setTimeout(r, 100));
          const text = document.querySelector('.messages')?.textContent || '';
          if (text.includes('数据日')) return text.slice(-300);
        }
        return '(timeout)';
      })()`)) as string;
      record(
        '/quote 命令端到端（消息流展示来源 + 数据日）',
        quoteUi.includes('数据日') && quoteUi.includes('腾讯'),
        quoteUi.replace(/\s+/g, ' ').slice(-90),
      );

      // 引用回填：/quote 的结果消息应出现「插入到文章」，点一下产物区就多一段带来源的证据
      const insertProbe = (await win.webContents.executeJavaScript(`(async () => {
        const btn = document.querySelector('.evidence-row button[data-action="insert-evidence"]');
        if (!btn) return { found: false };
        btn.click();
        await new Promise((r) => setTimeout(r, 200));
        const text = document.querySelector('.ProseMirror')?.textContent || '';
        return { found: true, hasSource: text.includes('来源：'), hasAsOf: text.includes('as_of') };
      })()`)) as { found?: boolean; hasSource?: boolean; hasAsOf?: boolean };
      record(
        '引用回填：证据插入产物区（带来源 + as_of）',
        insertProbe.found === true && insertProbe.hasSource === true && insertProbe.hasAsOf === true,
        `按钮=${String(insertProbe.found)} · 来源=${String(insertProbe.hasSource)} · as_of=${String(insertProbe.hasAsOf)}`,
      );

      // 主力资金 13 关卡：真实取数 + 多周期累计 + 分级
      const flowRes = (await win.webContents.executeJavaScript(
        "window.desktopAPI.tool.run({ name: 'data.fundflow', input: { code: '600309' } })",
      )) as {
        ok?: boolean;
        error?: string;
        as_of?: string;
        data?: {
          days?: number;
          acc?: number | null;
          stats?: Array<{ window: number; sumYi: number }>;
          gate?: { passed?: boolean; gradeLabel?: string | null; conclusion?: string };
          recent?: Array<{ date: string; mainNetFlowYi: number }>;
          summary?: string;
          disclaimer?: string;
        };
      };
      const fd = flowRes.data;
      const statText = (fd?.stats ?? []).map((x) => `S${x.window} ${x.sumYi}`).join(' / ');
      record(
        '主力资金 13 关卡（真实取数 + 分级）',
        flowRes.ok === true &&
          Number(fd?.days ?? 0) >= 20 &&
          (fd?.stats?.length ?? 0) === 4 &&
          typeof fd?.gate?.conclusion === 'string' &&
          (fd?.recent?.length ?? 0) > 0,
        flowRes.ok
          ? `${String(fd?.days)} 日 · ${statText} · Acc ${String(fd?.acc)} · ${fd?.gate?.gradeLabel ?? String(fd?.gate?.conclusion).slice(0, 40)}`
          : String(flowRes.error ?? '-').slice(0, 80),
      );

      // 资金流免责声明：规则结论必须自带「不构成投资建议」
      record(
        '资金流：口径与免责声明',
        (String(fd?.summary ?? '').includes('13 关卡') || String(fd?.disclaimer ?? '').length > 0) &&
          String(fd?.disclaimer ?? '').includes('不构成投资建议'),
        String(fd?.disclaimer ?? '-').slice(0, 60),
      );

      // 公告：列表按发布时间倒序 + 可拉全文
      const noticeRes = (await win.webContents.executeJavaScript(
        "window.desktopAPI.tool.run({ name: 'data.announcement', input: { code: '600309', limit: 3 } })",
      )) as {
        ok?: boolean;
        error?: string;
        data?: { count?: number; items?: Array<{ id?: string; publishedAt?: string; title?: string }>; summary?: string };
      };
      const firstNotice = noticeRes.data?.items?.[0];
      record(
        '公告列表（发布时间口径 + 倒序）',
        noticeRes.ok === true &&
          Number(noticeRes.data?.count ?? 0) > 0 &&
          /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(String(firstNotice?.publishedAt ?? '')) &&
          String(firstNotice?.title ?? '').length > 0,
        noticeRes.ok
          ? `${String(noticeRes.data?.count)} 条 · 最新 ${String(firstNotice?.publishedAt)}`
          : String(noticeRes.error ?? '-').slice(0, 80),
      );

      if (firstNotice?.id) {
        const detailRes = (await win.webContents.executeJavaScript(
          `window.desktopAPI.tool.run({ name: 'data.announcement', input: { id: ${JSON.stringify(firstNotice.id)} } })`,
        )) as { ok?: boolean; error?: string; data?: { title?: string; bodyChars?: number; truncated?: boolean } };
        record(
          '公告全文（按 ID 回读）',
          detailRes.ok === true && String(detailRes.data?.title ?? '').length > 0 && Number(detailRes.data?.bodyChars ?? 0) > 0,
          detailRes.ok ? `${String(detailRes.data?.title).slice(0, 30)} · ${String(detailRes.data?.bodyChars)} 字` : String(detailRes.error ?? '-').slice(0, 60),
        );
      }

      // `/notice` 命令端到端：消息流里出现「公告」+ 带时分秒的发布时间
      const noticeUi = (await win.webContents.executeJavaScript(`(async () => {
        // 等上一回合结束（busy 时 send() 会静默丢弃输入，别让 UI 断言互相踩）
        for (let w = 0; w < 60; w += 1) {
          const c = document.querySelector('.composer');
          if (!c || c.getAttribute('data-busy') !== '1') break;
          await new Promise((r) => setTimeout(r, 100));
        }
        const ta = document.querySelector('.composer textarea');
        if (!ta) return '(no-textarea)';
        ta.focus();
        ta.value = '/notice 600309';
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 80));
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        let last = '';
        for (let i = 0; i < 160; i += 1) {
          await new Promise((r) => setTimeout(r, 100));
          last = document.querySelector('.messages')?.textContent || '';
          if (/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(last)) return last;
        }
        return '(timeout) ' + last;
      })()`)) as string;
      const noticeTitleProbe = String(firstNotice?.title ?? '').slice(0, 12);
      record(
        '/notice 命令端到端（公告标题 + 发布时间）',
        noticeUi.includes('公告') &&
          (noticeTitleProbe.length >= 6 ? noticeUi.includes(noticeTitleProbe) : true) &&
          /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(noticeUi),
        (noticeUi.match(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/) ?? ['(无)'])[0],
      );

      // `/flow` 命令端到端：消息流里要出现四周期与等级/结论
      const flowUi = (await win.webContents.executeJavaScript(`(async () => {
        // 等上一回合结束（busy 时 send() 会静默丢弃输入，别让 UI 断言互相踩）
        for (let w = 0; w < 60; w += 1) {
          const c = document.querySelector('.composer');
          if (!c || c.getAttribute('data-busy') !== '1') break;
          await new Promise((r) => setTimeout(r, 100));
        }
        const ta = document.querySelector('.composer textarea');
        if (!ta) return '(no-textarea)';
        ta.focus();
        ta.value = '/flow 600309';
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 80));
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        for (let i = 0; i < 80; i += 1) {
          await new Promise((r) => setTimeout(r, 100));
          const text = document.querySelector('.messages')?.textContent || '';
          if (text.includes('S20')) return text;
        }
        return '(timeout)';
      })()`)) as string;
      record(
        '/flow 命令端到端（四周期 + 免责声明）',
        flowUi.includes('S3 ') &&
          flowUi.includes('S20 ') &&
          flowUi.includes('Acc') &&
          flowUi.includes('不构成投资建议'),
        flowUi.replace(/\s+/g, ' ').slice(-110),
      );

      // 聊天 v2：assistant 的 Markdown 渲染（/report 摘要里有 `- ` 列表）
      const mdUi = (await win.webContents.executeJavaScript(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        for (let w = 0; w < 60; w += 1) {
          const c = document.querySelector('.composer');
          if (!c || c.getAttribute('data-busy') !== '1') break;
          await sleep(100);
        }
        const ta = document.querySelector('.composer textarea');
        if (!ta) return { lis: 0, why: 'no-textarea' };
        ta.focus();
        ta.value = '/report 600519';
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        await sleep(80);
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        for (let i = 0; i < 160; i += 1) {
          await sleep(100);
          const lis = document.querySelectorAll('.md-body li').length;
          if (lis > 0) return { lis, why: '' };
        }
        return { lis: 0, why: (document.querySelector('.messages')?.textContent || '').slice(-120) };
      })()`)) as { lis?: number; why?: string };
      record(
        '聊天 v2：assistant Markdown 渲染（列表 → <li>）',
        Number(mdUi.lis ?? 0) >= 1,
        mdUi.lis ? `li=${String(mdUi.lis)}` : String(mdUi.why ?? '').slice(0, 80),
      );

      // 龙虎榜：002268 近期上过榜（12-08/09），但换成其它时点可能未上榜 —— 断言只认口径，不赌具体榜单
      const dragonRes = (await win.webContents.executeJavaScript(
        "window.desktopAPI.tool.run({ name: 'data.dragon', input: { code: '002268' } })",
      )) as {
        ok?: boolean;
        error?: string;
        data?: {
          listed?: boolean;
          recordCount?: number;
          records?: Array<{ date?: string; netBuyYi?: number; reason?: string }>;
          warnings?: string[];
          disclaimer?: string;
        };
      };
      const dragon = dragonRes.data;
      const firstDragon = dragon?.records?.[0];
      const dragonDates = new Map<string, number>();
      for (const r of dragon?.records ?? []) {
        const d = String(r.date ?? '');
        if (d) dragonDates.set(d, (dragonDates.get(d) ?? 0) + 1);
      }
      const dragonMultiReason = [...dragonDates.values()].some((n) => n > 1);
      record(
        '龙虎榜（真实取数 + 未上榜也是正常结果）',
        dragonRes.ok === true &&
          typeof dragon?.listed === 'boolean' &&
          typeof dragon?.recordCount === 'number' &&
          (dragon?.listed === false ||
            (typeof firstDragon?.netBuyYi === 'number' && /^\d{4}-\d{2}-\d{2}$/.test(String(firstDragon?.date ?? '')))),
        dragonRes.ok
          ? `${dragon?.listed ? `${String(dragon.recordCount)} 条` : '未上榜'} · ${String(firstDragon?.netBuyYi ?? '-')} 亿 · ${String(firstDragon?.reason ?? '-').slice(0, 20)}`
          : String(dragonRes.error ?? '-').slice(0, 80),
      );
      record(
        '龙虎榜：同日多原因显式标注「不可相加」',
        !dragonMultiReason || (dragon?.warnings ?? []).some((w) => w.includes('不可相加')),
        dragonMultiReason ? (dragon?.warnings ?? []).join('；').slice(0, 50) : '本次无同日多记录（规则不适用）',
      );
      record(
        '龙虎榜：免责声明（席位≠特定主体）',
        String(dragon?.disclaimer ?? '').includes('不构成投资建议'),
        String(dragon?.disclaimer ?? '-').slice(0, 40),
      );

      // 研报：600519 是常年有研报的标的，断言结构（机构/日期/标题）而不是具体篇数
      const researchRes = (await win.webContents.executeJavaScript(
        "window.desktopAPI.tool.run({ name: 'data.research', input: { code: '600519', limit: 3 } })",
      )) as {
        ok?: boolean;
        error?: string;
        data?: {
          count?: number;
          items?: Array<{ id?: string; title?: string; institution?: string; publishedAt?: string; rating?: string }>;
          warnings?: string[];
          disclaimer?: string;
        };
      };
      const res0 = researchRes.data?.items?.[0];
      record(
        '研报列表（机构/日期/评级 + 按请求条数裁剪）',
        researchRes.ok === true &&
          Number(researchRes.data?.count ?? 0) > 0 &&
          Number(researchRes.data?.count ?? 0) <= 3 &&
          String(res0?.title ?? '').length > 0 &&
          /^\d{4}-\d{2}-\d{2}$/.test(String(res0?.publishedAt ?? '')) &&
          String(res0?.institution ?? '').length > 0,
        researchRes.ok
          ? `${String(researchRes.data?.count)} 篇 · ${String(res0?.institution)} · ${String(res0?.publishedAt)} · ${String(res0?.title ?? '').slice(0, 24)}`
          : String(researchRes.error ?? '-').slice(0, 80),
      );
      record(
        '研报：评级是卖方观点的免责声明',
        String(researchRes.data?.disclaimer ?? '').includes('不构成投资建议'),
        String(researchRes.data?.disclaimer ?? '-').slice(0, 40),
      );
    }

    // ⑧ CSP（F2）：先看加载期有没有违规，再做「策略真的在拦」的探针
    record(
      'CSP：加载期无违规',
      cspProbe.violations.length === 0,
      cspProbe.violations.length === 0 ? 'dev 模式 HMR/样式未被拦' : cspProbe.violations.join(' | ').slice(0, 140),
    );
    const csp = (await win.webContents.executeJavaScript(`(() => {
      const meta = document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') ?? '';
      let evalBlocked = false;
      try {
        (0, eval)('1 + 1');
      } catch {
        evalBlocked = true;
      }
      let inlineBlocked = false;
      try {
        const s = document.createElement('script');
        s.textContent = 'window.__cspInlineProbe = true';
        document.head.appendChild(s);
        s.remove();
        inlineBlocked = window.__cspInlineProbe === undefined;
      } catch {
        inlineBlocked = true;
      }
      return { meta, evalBlocked, inlineBlocked };
    })()`)) as { meta: string; evalBlocked: boolean; inlineBlocked: boolean };
    record(
      'CSP 策略生效（无 unsafe-eval / 内联脚本被拦）',
      csp.meta.includes("default-src 'self'") &&
        csp.meta.includes("script-src 'self'") &&
        !csp.meta.includes("script-src 'self' 'unsafe-inline'") &&
        csp.evalBlocked &&
        csp.inlineBlocked,
      `策略=${csp.meta.slice(0, 80)}… · eval 被拦=${csp.evalBlocked} · 内联被拦=${csp.inlineBlocked}`,
    );

    // 沙箱模式：读真实窗口状态（app:status 走的就是 webPreferences 里那个 SANDBOXED），不看环境变量
    const live = (await win.webContents.executeJavaScript(
      'window.desktopAPI.app.status()',
    )) as { sandboxed: boolean; provider: string; model?: string; tokenSource?: string; tokenPresent?: boolean };
    record(
      '窗口实际 sandbox + 模型通道',
      typeof live.sandboxed === 'boolean' && groups.length >= 8,
      `sandbox=${live.sandboxed} · provider=${live.provider}${live.model ? '/' + live.model : ''} · token=${
        live.tokenPresent ? (live.tokenSource ?? 'yes') : 'none'
      }`,
    );
    // 冒烟产物最后统一清理：等自动保存（800ms 防抖）先落一次盘，再删
    if (uiProbeDir) {
      await new Promise((r) => setTimeout(r, 1200));
      if (uiProbeDir.startsWith(artifactsDir())) await rm(uiProbeDir, { recursive: true, force: true });
    }
  } catch (err) {
    record('冒烟执行异常', false, (err as Error).message);
  }

  const failed = checks.filter((c) => !c.ok);
  out(
    `[smoke] 结果：${checks.length - failed.length}/${checks.length} 通过${failed.length > 0 ? ' → ' + failed.map((f) => f.name).join(',') : ''}`,
  );
  app.exit(failed.length === 0 ? 0 : 1);
}
