import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyArtifactToFile, clearUndo, undoArtifactApply } from './artifactEdit';

let dir = '';
let file = '';

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'fangcun-edit-'));
  file = path.join(dir, 'draft.md');
  await writeFile(file, '第一段：结论。\n\n第二段：证据在这里。\n', 'utf-8');
  clearUndo();
});
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe('产物补丁应用', () => {
  it('唯一匹配 → 写入 + .bak 为旧文', async () => {
    const res = await applyArtifactToFile({
      path: file,
      edits: [{ find: '第二段：证据在这里。', replace: '第二段：证据与来源。' }],
      roots: [dir],
    });
    expect(res.ok).toBe(true);
    expect((await readFile(file, 'utf-8')).includes('证据与来源')).toBe(true);
    expect((await readFile(`${file}.bak`, 'utf-8')).includes('证据在这里')).toBe(true);
  });

  it('撤销 → 回到应用前全文', async () => {
    await applyArtifactToFile({
      path: file,
      edits: [{ find: '第二段：证据在这里。', replace: '第二段：改过了。' }],
      roots: [dir],
    });
    const undo = await undoArtifactApply({ path: file, roots: [dir] });
    expect(undo.ok).toBe(true);
    expect(await readFile(file, 'utf-8')).toContain('第二段：证据在这里。');
  });

  it('find 不存在 → 拒绝且不改文件', async () => {
    const before = await readFile(file, 'utf-8');
    const res = await applyArtifactToFile({ path: file, edits: [{ find: '不存在的段落内容', replace: 'x' }], roots: [dir] });
    expect(res.ok).toBe(false);
    expect(await readFile(file, 'utf-8')).toBe(before);
  });

  it('路径越界 → path_denied', async () => {
    const res = await applyArtifactToFile({
      path: '/etc/hosts',
      edits: [{ find: 'anything at all', replace: 'x' }],
      roots: [dir],
    });
    expect(res.ok).toBe(false);
    expect(res.code).toBe('path_denied');
  });

  it('没有应用记录时撤销失败', async () => {
    const res = await undoArtifactApply({ path: file, roots: [dir] });
    expect(res.ok).toBe(false);
  });
});

describe('多段补丁落盘', () => {
  it('一次写多处，撤销回退全部', async () => {
    const target = path.join(dir, 'multi.md');
    await writeFile(target, '第一段：先给结论与判断。\n\n第二段：证据在这里。\n', 'utf-8');
    const res = await applyArtifactToFile({
      path: target,
      edits: [
        { find: '第一段：先给结论与判断。', replace: '第一段：先说结论。' },
        { find: '第二段：证据在这里。', replace: '第二段：证据与来源。' },
      ],
      roots: [dir],
    });
    expect(res.ok).toBe(true);
    const after = await readFile(target, 'utf-8');
    expect(after).toContain('先说结论');
    expect(after).toContain('证据与来源');
    const undo = await undoArtifactApply({ path: target, roots: [dir] });
    expect(undo.ok).toBe(true);
    const back = await readFile(target, 'utf-8');
    expect(back).toContain('第一段：先给结论与判断。');
    expect(back).toContain('第二段：证据在这里。');
  });
});
