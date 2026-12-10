import { describe, expect, it } from 'vitest';
import { applyArtifactPatch } from './artifactPatch';

const text = '第一段：结论先行。\n\n第二段：证据在这里。\n\n第三段：风险提示。';

describe('产物补丁', () => {
  it('唯一匹配 → 替换成功', () => {
    const r = applyArtifactPatch(text, { find: '第二段：证据在这里。', replace: '第二段：证据与来源。' });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.content).toContain('第二段：证据与来源。');
      expect(r.content).not.toContain('证据在这里');
      expect(r.content).toContain('第一段');
      expect(r.content).toContain('第三段');
    }
  });

  it('找不到 → 拒绝并提示重新生成', () => {
    const r = applyArtifactPatch(text, { find: '不存在的第八段内容', replace: 'x' });
    expect(r.ok).toBe(false);
  });

  it('出现多次 → 拒绝（歧义）', () => {
    const r = applyArtifactPatch('重复的句子在这里。\n重复的句子在这里。', {
      find: '重复的句子在这里。',
      replace: 'x',
    });
    expect(r.ok).toBe(false);
  });

  it('find 太短 → 拒绝', () => {
    const r = applyArtifactPatch(text, { find: '结论', replace: 'x' });
    expect(r.ok).toBe(false);
  });

  it('允许整段删除（replace 为空），但 find 仍需唯一', () => {
    const r = applyArtifactPatch(text, { find: '第三段：风险提示。', replace: '' });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.content).not.toContain('第三段：风险提示。');
  });
});
