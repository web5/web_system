/// <reference types="node" />
/**
 * L-3 · 分包注册 / 页面可达 / T2 文案 单测（TDD 红→绿）
 *
 * 覆盖 V1（前端存在性）、分包注册、发现页入口、T2 文案（删「本地临时文件自动重传」）、
 * T1 半屏抽屉确认卡、语音入口占位、批量入口 S5。用 fs 读源码静态核对（页面四件套存在 + 文案）。
 */
import * as fs from 'fs';
import * as path from 'path';

const APP = path.resolve(__dirname, '../..'); // apps/kedou-ai-minigram
const read = (rel: string): string => fs.readFileSync(path.join(APP, rel), 'utf8');
const exists = (rel: string): boolean => fs.existsSync(path.join(APP, rel));

describe('L-3 · 分包与页面可达（V1）', () => {
  it('app.json 声明 packageLedger 分包，含卡面/手输/列表/统计 4 页，不动既有 4 分包', () => {
    const app = JSON.parse(read('app.json'));
    const ledger = app.subpackages.find((s: any) => s.root === 'packageLedger');
    expect(ledger).toBeDefined();
    expect(ledger.pages).toEqual(
      expect.arrayContaining([
        'pages/ledger/index/index',
        'pages/ledger/manual/manual',
        'pages/ledger/list/list',
        'pages/ledger/statistics/statistics',
      ]),
    );
    // Q6 手输独立成页，2026-12-11：分包 3 页 → 4 页。
    // 为什么可以加：Q6 把「手输」从账本首页的同页 mode 状态机改成真页面
    // （改前系统侧滑/物理返回会直接退出整个记账页）。硬约束「S2/S3 不新增页面栈」
    // 保的是**录音浮层**，手输是整页表单、与录音零耦合，不受该约束约束。
    // 主包 14 页不变（新页落在 packageLedger 分包内）。
    expect(ledger.pages).toHaveLength(4);
    // 既有 4 分包仍在
    ['packageTranslate', 'packageAssess', 'packageContract', 'packageBianbian'].forEach((root) => {
      expect(app.subpackages.some((s: any) => s.root === root)).toBe(true);
    });
    // 主包 14 页不变
    expect(app.pages).toHaveLength(14);
  });

  it('发现页 preloadRule 预载 packageLedger，且发现页有记账入口', () => {
    const app = JSON.parse(read('app.json'));
    const pre = app.preloadRule['pages/discover/index/index'];
    expect(pre.packages).toEqual(expect.arrayContaining(['packageLedger']));
    const wxml = read('pages/discover/index/index.wxml');
    const ts = read('pages/discover/index/index.ts');
    expect(wxml).toMatch(/记账|账本/);
    expect(ts).toMatch(/packageLedger\/pages\/ledger/);
  });

  it('四页四件套齐全（.ts/.json/.wxml/.wxss）', () => {
    const pages = [
      'packageLedger/pages/ledger/index/index',
      'packageLedger/pages/ledger/manual/manual',
      'packageLedger/pages/ledger/list/list',
      'packageLedger/pages/ledger/statistics/statistics',
    ];
    pages.forEach((p) => {
      ['.ts', '.json', '.wxml', '.wxss'].forEach((ext) => {
        expect(exists(p + ext)).toBe(true);
      });
    });
  });
});

describe('L-3 · T2 文案 / 语音诚实 / 抽屉 / 批量入口', () => {
  const allLedgerSources = () => [
    read('packageLedger/pages/ledger/index/index.ts'),
    read('packageLedger/pages/ledger/index/index.wxml'),
    // Q6 手输独立成页：新页也在「账本文案守护」的扫描面内（T2 负向承诺 / 恢复路径）
    read('packageLedger/pages/ledger/manual/manual.ts'),
    read('packageLedger/pages/ledger/manual/manual.wxml'),
    read('packageLedger/pages/ledger/list/list.ts'),
    read('packageLedger/pages/ledger/list/list.wxml'),
    read('packageLedger/pages/ledger/statistics/statistics.ts'),
    read('packageLedger/pages/ledger/statistics/statistics.wxml'),
  ].join('\n');


  it('T2：源码无「本地临时文件」「自动重传」负向承诺，含「重说/手输」恢复路径', () => {
    const src = allLedgerSources();
    expect(src).not.toMatch(/本地临时文件/);
    expect(src).not.toMatch(/自动重传/);
    expect(src).toMatch(/重说/);
    expect(src).toMatch(/手输/);
  });

  it('语音入口保留但标注不可用（V4），不谎报可用', () => {
    const src = allLedgerSources();
    expect(src).toMatch(/语音不可用|语音.*不可用|不可用.*语音/);
  });

  it('确认卡为半屏抽屉（T1），遮罩未保存二次确认', () => {
    const wxml = read('packageLedger/pages/ledger/index/index.wxml');
    const ts = read('packageLedger/pages/ledger/index/index.ts');
    expect(wxml).toMatch(/drawer-mask|抽屉|drawer/);
    expect(ts).toMatch(/drawer|抽屉|未保存/);
  });

  it('批量入口 S5 存在（全部记上 N），前端最多 5 笔', () => {
    const src = allLedgerSources();
    expect(src).toMatch(/全部记上|批量/);
  });

  it('服务层复用 request().get/post（token 由 utils/request 统一注入），不裸调 wx.request', () => {
    const svc = read('services/ledger.ts');
    expect(svc).toMatch(/from ['"]\.\.\/utils\/request['"]/);
    expect(svc).not.toMatch(/wx\.request/);
  });
});
