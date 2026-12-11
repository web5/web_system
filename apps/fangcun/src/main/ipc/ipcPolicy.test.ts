import { describe, expect, it } from 'vitest';
import { isAllowedSenderFrameUrl } from './senderPolicy';
import {
  aiRunSchema,
  approvalDecideSchema,
  auditAppendSchema,
  clipboardWriteSchema,
  describeIssues,
  docSaveSchema,
  toolRunSchema,
} from './schemas';

describe('IPC 发送方判定（F4）', () => {
  it('dev：同 origin 放行，不同端口/域名拒绝', () => {
    const dev = { devRendererUrl: 'http://localhost:5174' };
    expect(isAllowedSenderFrameUrl('http://localhost:5174/', dev)).toBe(true);
    expect(isAllowedSenderFrameUrl('http://localhost:5174/index.html?x=1', dev)).toBe(true);
    expect(isAllowedSenderFrameUrl('http://localhost:5173/', dev)).toBe(false);
    expect(isAllowedSenderFrameUrl('https://evil.example.com/', dev)).toBe(false);
  });

  it('打包：只认那一份 renderer 文档，任意本地文件都不行', () => {
    const packaged = { packagedRendererUrl: 'file:///Applications/ScenarioDesk.app/out/renderer/index.html' };
    expect(isAllowedSenderFrameUrl('file:///Applications/ScenarioDesk.app/out/renderer/index.html', packaged)).toBe(
      true,
    );
    expect(isAllowedSenderFrameUrl('file:///Applications/ScenarioDesk.app/out/renderer/index.html#/x', packaged)).toBe(
      true,
    );
    expect(isAllowedSenderFrameUrl('file:///etc/passwd', packaged)).toBe(false);
    expect(isAllowedSenderFrameUrl('file:///Users/x/evil/out/renderer/index.html', packaged)).toBe(false);
  });

  it('异常来源一律拒绝（devtools / about:blank / data: / javascript: / 空）', () => {
    for (const url of [
      'devtools://devtools/bundled/inspector.html',
      'about:blank',
      'data:text/html,<script>1</script>',
      'javascript:alert(1)',
      '',
      undefined,
      null,
    ]) {
      expect(isAllowedSenderFrameUrl(url, { devRendererUrl: 'http://localhost:5174' })).toBe(false);
      expect(isAllowedSenderFrameUrl(url, {})).toBe(false);
    }
  });
});

describe('IPC 参数 schema（F4）', () => {
  it('ai:run 接受合法请求，空指令与超长指令被拒', () => {
    expect(aiRunSchema.safeParse({ instruction: '你好' }).success).toBe(true);
    expect(aiRunSchema.safeParse({ instruction: '' }).success).toBe(false);
    expect(aiRunSchema.safeParse({ instruction: 'x'.repeat(20_001) }).success).toBe(false);
    expect(aiRunSchema.safeParse({}).success).toBe(false);
  });

  it('多传字段直接拒（.strict()，防契约漂移）', () => {
    expect(aiRunSchema.safeParse({ instruction: 'hi', extra: 'x' }).success).toBe(false);
    expect(toolRunSchema.safeParse({ name: 'file.read', input: {}, extra: 1 }).success).toBe(false);
  });

  it('tool:run 的 name 必须是字符串、input 任意', () => {
    expect(toolRunSchema.safeParse({ name: 'kb.search', input: { query: '净息差' } }).success).toBe(true);
    expect(toolRunSchema.safeParse({ name: 123, input: {} }).success).toBe(false);
    expect(toolRunSchema.safeParse({} as unknown).success).toBe(false);
  });

  it('approval:decide 只接受白名单 decision', () => {
    expect(approvalDecideSchema.safeParse({ id: 'ap_1', decision: 'approve' }).success).toBe(true);
    expect(approvalDecideSchema.safeParse({ id: 'ap_1', decision: 'maybe' }).success).toBe(false);
  });

  it('audit:append 不接受渲染层伪造 seq/ts', () => {
    expect(auditAppendSchema.safeParse({ actor: 'human', action: 'x', detail: 'y' }).success).toBe(true);
    expect(auditAppendSchema.safeParse({ actor: 'human', action: 'x', detail: 'y', seq: 1 }).success).toBe(false);
    expect(auditAppendSchema.safeParse({ actor: 'root', action: 'x', detail: 'y' }).success).toBe(false);
  });

  it('doc:save / clipboard:write 有体积上限', () => {
    expect(docSaveSchema.safeParse({ content: 'x'.repeat(5_000_001) }).success).toBe(false);
    expect(docSaveSchema.safeParse({ content: 'ok', path: '/Users/x/a.md' }).success).toBe(true);
    expect(clipboardWriteSchema.safeParse('x'.repeat(200_001)).success).toBe(false);
    expect(clipboardWriteSchema.safeParse(123).success).toBe(false);
  });

  it('错误信息是人话（带字段路径）', () => {
    const parsed = aiRunSchema.safeParse({ instruction: '' });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(describeIssues(parsed.error)).toContain('instruction');
    }
  });
});
