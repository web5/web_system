import { describe, expect, it } from 'vitest';
import { ALLOWED_HTTP_HOSTS, assertAllowedHttpUrl } from './netGuard';

describe('出网白名单（F2 网络面）', () => {
  it('放行腾讯行情快照地址', () => {
    const r = assertAllowedHttpUrl('https://qt.gtimg.cn/q=sh600309');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.url.hostname).toBe('qt.gtimg.cn');
  });

  it('拒绝非 https / 非白名单 host / 带账号密码 / 非默认端口', () => {
    for (const url of [
      'http://qt.gtimg.cn/q=sh600309',
      'https://evil.example.com/x',
      'https://qt.gtimg.cn.evil.com/q=x',
      'https://user:pass@qt.gtimg.cn/q=x',
      'https://qt.gtimg.cn:8443/q=x',
      'not-a-url',
    ]) {
      expect(assertAllowedHttpUrl(url).ok).toBe(false);
    }
  });

  it('后缀相似的域名不能借白名单混进来', () => {
    expect(assertAllowedHttpUrl('https://eviltimg.cn/q=x').ok).toBe(false);
    expect(assertAllowedHttpUrl('https://gtimg.cn/q=x').ok).toBe(false);
  });

  it('白名单只有行情一个域（新增域名必须改这里，让评审看得见）', () => {
    expect([...ALLOWED_HTTP_HOSTS]).toEqual(['qt.gtimg.cn']);
  });
});
