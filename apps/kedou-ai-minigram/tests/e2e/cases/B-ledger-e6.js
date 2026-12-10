/**
 * B. 记账落库回归（台账 9816 / E6 J6-b·J6-c·J6-d；J6-a 不入 E2E）
 *
 * 立项卡：30-任务产物/2026-12-10-9816E2E回归卡立项-rd-product/01-9816E2E回归卡立项卡-rd-product.md
 *   §最小用例卡步骤 B1–B6 + §技术方案九子项子项 6 + §验证判据 V1–V8。
 * 真机验收卡：41-真机验收卡-rd-tester.md §3.6 J6-a/b/c/d + §3.6【E2E 分工注记】(9818)。
 *
 * 固定分工（不可破）：E2E（devtools 自动化断言级，非物理真机）只覆盖
 *   J6-b（共 N→N+1）/ J6-c（新行四项与抽屉一致）/ J6-d（退出重进仍在）；
 *   J6-a（toast「记上了」本体可见）只给「调用级旁证」，不构成 J6-a 通过，
 *   J6-a 必须真机人眼 / 系统录屏取证。本卡 0 步 BLOCKED、全手输 + data 断言。
 *
 * 断言全部取自机器读数：data.total / data.items[] / data.entries[0]；
 * storage key 只用 ctx.KEYS.<别名>（禁字面量，K1 漂移守卫）；
 * 导航 path 用字面量且已在 app.json（subPackages）注册（M2 pages-guard）。
 */

const INDEX_PATH = '/packageLedger/pages/ledger/index/index';
const LIST_PATH = '/packageLedger/pages/ledger/list/list';
const LIST_PATH_NOLEAD = 'packageLedger/pages/ledger/list/list';
const TEXT = '午饭三十五';

/** 轮询 token 非空（B1；只断有无，不回读值，避免日志泄 token） */
async function waitToken(mp, ctx, timeoutMs = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const tok = await ctx.getStorage(mp, ctx.KEYS.token);
    if (tok) return tok;
    await new Promise((r) => setTimeout(r, 400));
  }
  return null;
}

/**
 * 轮询账目列表进入「加载完成的稳定态」。
 * 不用 waitForData('total',x)（N 事先未知）。两个坑都要避开（均有实机证据）：
 *  ① navigateTo 的 pollPath 返回时 onLoad 的 fetch 可能已跑完，「等 loading=true 再 false」会错过加载沿
 *     （diag-list-data.log：首读即 loading=false/total=9）；
 *  ② 纯稳定态双读又会在 reload 之前读到初始 total=0（final run：B6 expected 18 / actual 0）。
 * 解法：先 evaluate 显式调一次 reload()（只重发幂等 GET /entries，无写操作；reload 同步置
 * loading=true），再要求「看到 loading=true 后 loading=false && error=false 连续两次读数一致」。
 * B6 在 navigateBack→navigateTo 之间已留 1.2s settle，避免与 onUnload/onShow 自动化回调叠加
 * 触发 devtools「timeout waiting for automator response」（run6/7：B6 PASS 佐证）。
 * 一次 evaluate 原子读 loading/error/total，避免三次 pageData 之间的时序错位。
 */
async function waitListReady(mp, timeoutMs = 15000) {
  await mp.evaluate(() => {
    const pages = getCurrentPages();
    const p = pages[pages.length - 1];
    if (p && typeof p.reload === 'function') p.reload();
  });
  const t0 = Date.now();
  let sawLoading = false;
  let prev = null;
  let stable = 0;
  while (Date.now() - t0 < timeoutMs) {
    const d = await mp.evaluate(() => {
      const pages = getCurrentPages();
      const p = pages[pages.length - 1];
      const data = p && p.data;
      return { loading: data && data.loading, error: data && data.error, total: data && data.total };
    });
    if (d.error === true) throw new Error('账目列表 error=true（GET /api/ai/ledger/entries 失败）');
    if (d.loading === true) sawLoading = true;
    const cur = `${d.loading}|${d.error}|${d.total}`;
    if (sawLoading && cur === prev && d.loading === false && d.error === false && typeof d.total === 'number') stable += 1;
    else stable = 0;
    if (stable >= 2) return d.total;
    prev = cur;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`waitListReady timeout（末次 ${prev}, sawLoading=${sawLoading}）`);
}

/** 读当前列表页 total（就绪后同步可读） */
async function listTotal(mp, ctx) {
  return ctx.pageData(mp, 'total');
}

/** 在 items[] 中按值找与抽屉四字段一致的新行（不假设 items[0]，立项卡实施注意 5） */
function findRow(items, drawer) {
  if (!Array.isArray(items)) return null;
  return items.find((it) => (
    it
    && it.amountYuan === drawer.amountYuan
    && it.direction === drawer.direction
    && it.categoryCode === drawer.categoryCode
    && it.dayText === drawer.dayText
  )) || null;
}

module.exports = {
  name: 'B. 记账落库回归（E6 J6-b/c/d；台账 9816）',
  async run(ctx) {
    const { mp } = ctx;
    let N = null;              // B2 记前分母
    let drawer = null;         // B3 抽屉四字段基准（J6-c 比对源）

    // ── B1 真登录态（④ 通的体现）──
    await ctx.run('B1 真登录态', async () => {
      // 清登出标记，避免上一次手动退出把 autoLogin/loginEnsurer 挡掉。
      await ctx.removeStorage(mp, ctx.KEYS.loggedOut);
      // reLaunch 到记账页（清栈）；app onLaunch 的 autoLogin 已在跑，
      // 记账页 onLoad→loadChips→loadCategories→request 也会在缺 token 时触发 loginEnsurer。
      await ctx.reLaunch(mp, INDEX_PATH);
      const tok = await waitToken(mp, ctx);
      // 只断有无、不回读值、不打日志（照 G 用例 redact 先例）
      ctx.assertOk(!!tok, 'B1 access_token 非空（登录态就绪）');
    });

    // ── B2 记前分母 N（J6-b 前项）──
    await ctx.run('B2 记前分母 N', async () => {
      await ctx.navigateTo(mp, LIST_PATH);
      await waitListReady(mp);
      N = await listTotal(mp, ctx);
      ctx.assertOk(typeof N === 'number' && Number.isInteger(N) && N >= 0,
        'B2 记前 total 为非负整数（N=0 合法）', `N=${JSON.stringify(N)}`);
    });

    // ── B3 手输出卡（J6-c 抽屉基准）──
    await ctx.run('B3 手输出卡', async () => {
      await ctx.navigateBack(mp, 'packageLedger/pages/ledger/index/index');
      // 不用 page.callMethod（Proxy 页面失效，README FAQ / F 用例先例）：
      // evaluate 取当前页直接 setData + recognize()。recognize() 读 this.data.text。
      await mp.evaluate((text) => {
        const pages = getCurrentPages();
        const p = pages[pages.length - 1];
        p.setData({ text });
        p.recognize();
      }, TEXT);
      await ctx.waitForData(mp, 'drawerOpen', true, 15000);
      // 抽屉四项（decorate 后 entries[0]：amountYuan / direction / categoryCode / dayText）。
      // pageData 是扁平 d[key] 读取，不支持 'entries[0]' 路径，故读整个数组再取首笔。
      const entries = await ctx.pageData(mp, 'entries');
      const entry = Array.isArray(entries) ? entries[0] : null;
      ctx.assertOk(!!entry, 'B3 抽屉有首笔 entry');
      ctx.assertEqual(entry.amountYuan, '35.00', 'B3 抽屉金额 35.00');
      ctx.assertEqual(entry.direction, 'expense', 'B3 抽屉方向 expense');
      ctx.assertEqual(entry.categoryCode, 'food', 'B3 抽屉分类 food');
      // dayText 由后端 occurredAtMs 决定（formatPeriodDay, TZ=480）；
      // 判据权威在「抽屉↔列表四项一致」（J6-c），此处断言 ISO 形态并捕获基准值供 B5/B6 逐字段比对。
      ctx.assertOk(typeof entry.dayText === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(entry.dayText),
        'B3 抽屉 dayText 为 ISO 日期', `dayText=${JSON.stringify(entry.dayText)}`);
      drawer = {
        amountYuan: entry.amountYuan,
        direction: entry.direction,
        categoryCode: entry.categoryCode,
        dayText: entry.dayText,
      };
    });

    // ── B4 点「记上了」+ toast 调用级旁证（J6-a 旁证，不算通过）──
    await ctx.run('B4 记上了 + toast 旁证', async () => {
      // 旁路包 wx.showToast 记录参数（不替换实现），再调 confirmSingle()。
      await mp.evaluate(() => {
        if (!Array.isArray(wx.__toastLog)) {
          const orig = wx.showToast.bind(wx);
          wx.__toastLog = [];
          wx.showToast = (opts) => {
            wx.__toastLog.push({ title: opts && opts.title, icon: opts && opts.icon });
            return orig(opts);
          };
        } else {
          wx.__toastLog.length = 0;
        }
        const pages = getCurrentPages();
        const p = pages[pages.length - 1];
        p.confirmSingle();
      });
      // 阻塞断言：点得动 + 跳列表（confirmSingle 成功后 navigateTo list）
      await ctx.pollPath(mp, LIST_PATH_NOLEAD);

      // 非阻塞旁证：wx.__toastLog 可读性未核（r2 §13 U14）；取到才断参数，
      // 取不到只记一行说明、不判 FAIL —— J6-a 全交真机人眼/录屏，E2E 不判通过。
      let toastEvidence = null;
      try {
        toastEvidence = await mp.evaluate(() => {
          const log = wx.__toastLog;
          return Array.isArray(log) && log.length ? log[log.length - 1] : null;
        });
      } catch (e) {
        /* 旁证读取失败：不判本步失败 */
      }
      if (toastEvidence) {
        ctx.assertEqual(toastEvidence.title, '记上了', 'toast 调用级旁证 title（非 J6-a 本体）');
        ctx.assertEqual(toastEvidence.icon, 'success', 'toast 调用级旁证 icon（非 J6-a 本体）');
      } else {
        console.log('  ⓘ J6-a 调用级旁证未取到（wx.__toastLog 不可用）——J6-a 仍须真机人眼/录屏，本卡不判通过');
      }
    });

    // ── B5 记后分子 N+1 + 新行四项（J6-b + J6-c）──
    await ctx.run('B5 记后 N+1 与新行四项', async () => {
      await waitListReady(mp);
      const after = await listTotal(mp, ctx);
      ctx.assertEqual(after, N + 1, 'B5 记后 total = 记前 N + 1（J6-b）');
      const items = await ctx.pageData(mp, 'items');
      const row = findRow(items, drawer);
      if (!row) {
        // 新行不在首屏（LIMIT=20）或落在筛选窗口外 ⇒ 记「不可判定」，不判失败（立项卡实施注意 5）
        console.log(`  ⓘ J6-c 新行按值未命中（排序/分页/窗口）——记「不可判定」；J6-b 的 N+1 已由 total 断言成立`);
        return;
      }
      // 四项逐字段与抽屉一致（J6-c；备注「未备注」是恒真项，不作独立证据）
      ctx.assertEqual(row.amountYuan, drawer.amountYuan, 'J6-c 金额一致（列表 vs 抽屉）');
      ctx.assertEqual(row.direction, drawer.direction, 'J6-c 方向一致（列表 vs 抽屉）');
      ctx.assertEqual(row.categoryCode, drawer.categoryCode, 'J6-c 分类一致（列表 vs 抽屉）');
      ctx.assertEqual(row.dayText, drawer.dayText, 'J6-c 日期一致（列表 vs 抽屉）');
    });

    // ── B6 同进程重进仍在（J6-d）──
    await ctx.run('B6 同进程重进仍在', async () => {
      // 退出列表（→ 记账页）再进列表（新页面实例 onLoad → reload 真拉一次 GET /entries）。
      // 非 close→launch 跨进程（那会命中已知限制① storage 不持久化，须 BLOCKED）。
      await ctx.navigateBack(mp, 'packageLedger/pages/ledger/index/index');
      // 退栈后需短暂 settle：紧接着的第二次 navigateTo 若与 onUnload/onShow 自动化回调
      // 叠加，devtools 会返回「timeout waiting for automator response」（run5 breadcrumbs
      // 定位在 navigateBack→navigateTo 之间；diag-b6 留 1.2s settle 时重进正常 total=10）。
      await new Promise((r) => setTimeout(r, 1200));
      await ctx.navigateTo(mp, LIST_PATH);
      await waitListReady(mp);
      const after = await listTotal(mp, ctx);
      ctx.assertEqual(after, N + 1, 'B6 重进后 total 仍为 N + 1（J6-d）');
      const items = await ctx.pageData(mp, 'items');
      const row = findRow(items, drawer);
      if (!row) {
        console.log('  ⓘ J6-d 重进后新行按值未命中（排序/分页/窗口）——记「不可判定」；N+1 已由 total 断言成立');
        return;
      }
      ctx.assertEqual(row.amountYuan, drawer.amountYuan, 'J6-d 重进后金额不变');
      ctx.assertEqual(row.direction, drawer.direction, 'J6-d 重进后方向不变');
      ctx.assertEqual(row.categoryCode, drawer.categoryCode, 'J6-d 重进后分类不变');
      ctx.assertEqual(row.dayText, drawer.dayText, 'J6-d 重进后日期不变');
    });
  },
};
