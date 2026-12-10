import { app, BrowserWindow } from 'electron';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runAgent } from './aiBridge';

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

export async function runSmoke(win: BrowserWindow): Promise<void> {
  const checks: Array<{ name: string; ok: boolean; note: string }> = [];
  const record = (name: string, ok: boolean, note: string): void => {
    checks.push({ name, ok, note });
    out(`[smoke] ${ok ? 'PASS' : 'FAIL'} ${name} — ${note}`);
  };

  try {
    // 样例文件必须落在 home 内：file.read 的白名单默认只有 home（/var/folders 下的 tmpdir 会被正确拒绝）
    const dir = await mkdtemp(path.join(os.homedir(), '.scenariodesk-smoke-'));
    const file = path.join(dir, 'sample.md');
    await writeFile(file, '# 冒烟样例\n第一行\n第二行\n第三行\n', 'utf-8');

    // ① preload 桥接
    const groups = (await win.webContents.executeJavaScript(
      'Object.keys(window.desktopAPI || {})',
    )) as string[];
    record('preload 桥接', groups.length >= 8, `分组=${groups.join(',')}`);

    // ② 渲染进程挂载
    const logo = (await win.webContents.executeJavaScript(
      'document.querySelector(".brand .logo")?.textContent ?? "(none)"',
    )) as string;
    record('渲染进程挂载', logo.includes('场景舱'), `标题元素=${logo}`);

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
    await rm(dir, { recursive: true, force: true });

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

    // 沙箱模式实测结论（07 §3.2 待验项）
    record(
      'sandbox 模式',
      true,
      `SANDBOXED=${process.env['SCENARIO_SANDBOX'] === '1'} · preload 桥接${groups.length >= 8 ? '正常' : '异常'}`,
    );
  } catch (err) {
    record('冒烟执行异常', false, (err as Error).message);
  }

  const failed = checks.filter((c) => !c.ok);
  out(
    `[smoke] 结果：${checks.length - failed.length}/${checks.length} 通过${failed.length > 0 ? ' → ' + failed.map((f) => f.name).join(',') : ''}`,
  );
  app.exit(failed.length === 0 ? 0 : 1);
}
