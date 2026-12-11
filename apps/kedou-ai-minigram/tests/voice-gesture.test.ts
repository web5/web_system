/// <reference types="node" />
/// <reference types="jest" />
// tests/voice-gesture.test.ts
// B1 弧带手势（2026-12-11）：**阈值与判定只有一份**，ledger 与 chat 都引用它。
//
// 这组用例锁死三件事：
//   ① 左右不对称阈值（左 −56 / 右 +32，理由见 services/voice-gesture.ts 头注释）；
//   ② 中性区松手 = 接受（不许「滑一点点就什么都不发生」）；
//   ③ 脏值（NaN / undefined）不许把用户困死在中性态。
//
// ⚠️ `export {}` 不能删：TS 把无 import/export 的 .ts 当全局脚本 ⇒ TS2451。

import { decideVoiceSwipe, swipeDx, swipeCancels, VOICE_SWIPE } from '../services/voice-gesture';

describe('B1 · 手势判定（services/voice-gesture）', () => {
  it('阈值是不对称的：左 −56 / 右 +32（右手单手持机时右滑行程会被屏幕右缘截断）', () => {
    expect(VOICE_SWIPE.CANCEL_DX).toBe(-56);
    expect(VOICE_SWIPE.ACCEPT_DX).toBe(32);
  });

  it('左移过量 → cancel；右移过量 → accept；中间 → mid', () => {
    expect(decideVoiceSwipe(-56)).toBe('cancel');
    expect(decideVoiceSwipe(-200)).toBe('cancel');
    expect(decideVoiceSwipe(32)).toBe('accept');
    expect(decideVoiceSwipe(200)).toBe('accept');
    expect(decideVoiceSwipe(0)).toBe('mid');
    expect(decideVoiceSwipe(-55)).toBe('mid');
    expect(decideVoiceSwipe(31)).toBe('mid');
  });

  it('中性松手 = 接受（mid 不是「什么都不发生」）', () => {
    // 判定层只能表达「不是取消」；onVoiceEnd 用 swipeCancels 判，mid/accept 都走识别路径
    expect(swipeCancels(decideVoiceSwipe(0))).toBe(false);
    expect(swipeCancels(decideVoiceSwipe(-10))).toBe(false);
    expect(swipeCancels(decideVoiceSwipe(10))).toBe(false);
    expect(swipeCancels(decideVoiceSwipe(-56))).toBe(true);
  });

  it('位移计算右为正；脏值不把人困住（NaN 一律按 0 处理）', () => {
    expect(swipeDx(100, 140)).toBe(40);
    expect(swipeDx(100, 40)).toBe(-60);
    expect(decideVoiceSwipe(Number.NaN)).toBe('mid');
    expect(Number.isNaN(swipeDx(Number.NaN, Number.NaN))).toBe(false);
    expect(swipeDx(Number.NaN, 10)).toBe(10); // 按下点脏 ⇒ 退回以自身为基准
  });

  it('**纵向不再参与判定**：只有横向位移进函数（上滑取消已随 B1 删除）', () => {
    // 函数签名只有一个参数 —— 这条用「传第二个参数也不影响结果」表达语义边界
    expect((decideVoiceSwipe as any)(0, -300)).toBe('mid');
  });
});

// ═══════════════════════════════════════════════════════════════
// 接线锁：阈值**只有一份**，两页都引用它，谁都不许再写第二套数字
// ═══════════════════════════════════════════════════════════════
describe('B1 · 共用阈值的接线（ledger + chat 引用同一份）', () => {
  const fs = require('fs') as typeof import('fs');
  const path = require('path') as typeof import('path');
  const read = (rel: string) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  /** 去注释后再判「活的代码」——注释里允许写 `dy > 60` 讲历史，代码里不许 */
  const code = (src: string) =>
    src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
  const ledgerTs = () => read('packageLedger/pages/ledger/index/index.ts');
  const chatTs = () => read('pages/chat/index/index.ts');

  it('两页都 import services/voice-gesture，且都真的调了判定函数', () => {
    for (const ts of [ledgerTs(), chatTs()]) {
      expect(ts).toMatch(/from '[^']*services\/voice-gesture'/);
      expect(ts).toMatch(/decideVoiceSwipe\(/);
      expect(ts).toMatch(/swipeDx\(/);
      expect(ts).toMatch(/swipeCancels\(/);
    }
  });

  it('没有任何一侧再写死阈值（旧 CANCEL_DY / chat 的 dy > 60 必须都消失）', () => {
    for (const raw of [ledgerTs(), chatTs()]) {
      const ts = code(raw);
      // 只允许注释里提历史，不允许出现活的数字阈值
      expect(ts).not.toMatch(/const CANCEL_DY\s*=\s*\d+/);
      expect(ts).not.toMatch(/\bdy\s*>\s*\d+/);
      // 注意用 \b：否则 `copyIdx < 0` 这类无关比较会被误判（首版就是这么红的）
      expect(ts).not.toMatch(/\bdx\s*[<>]=?\s*-?\d+/);
      expect(ts).not.toMatch(/asrCancelling\s*[:=]/);
    }
  });

  // 🔴 补守护（2026-12-11，依据 rd-tester 复验 §2 延伸 #2b）：
  //   `const CANCEL_U = -56; dx <= CANCEL_U ? 'cancel' : decideVoiceSwipe(dx)` 这种绕法里
  //   既没有 `dx <= 数字`（逃过上一条正则），也没有删掉 `decideVoiceSwipe` 调用 ⇒ 旧锁全绿。
  //   现在把口径从「不许写死数字」升级为「阈值只许来自 `VOICE_SWIPE`」：
  //   ① 位移量只能跟 `VOICE_SWIPE.CANCEL_DX` / `VOICE_SWIPE.ACCEPT_DX` 比较；
  //   ② 页面里不许出现 −56 / +32 这两个阈值数字（32 只在 capsule 几何处豁免）；
  //   ③ 不许自建带 CANCEL/ACCEPT/THRESH/SWIPE 语义的阈值常量；
  //   ④ 弧态必须**直接**取自 `decideVoiceSwipe(...)` 的返回值。
  it('阈值只许来自 `VOICE_SWIPE`：裸数字、局部常量、别名比较三条绕法都要红', () => {
    for (const [name, raw] of [['ledger', ledgerTs()], ['chat', chatTs()]] as const) {
      const ts = code(raw);

      // ① 位移量跟谁比？核心约束是「**不许出现裸阈值数字**」，不是「必须写成 `VOICE_SWIPE.X`」。
      //     🔴 第三轮订正（2026-12-11，A3）：上一版只认 `VOICE_SWIPE.CANCEL_DX` 字面写法，
      //     `const { CANCEL_DX } = VOICE_SWIPE; dx <= CANCEL_DX` 这种**解构后别名比较**
      //     （更干净、语义完全等价）却被判红 ⇒ 假红。现在放行「`VOICE_SWIPE` 及其本页解构别名」这一族，
      //     仍然拦住「裸数字」与「页内自建常量」（那两条由 ②③④ 兜）。
      const sweepIdents = new Set(['VOICE_SWIPE.CANCEL_DX', 'VOICE_SWIPE.ACCEPT_DX']);
      for (const d of [...ts.matchAll(/\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*VOICE_SWIPE\b/g)]) {
        for (const piece of d[1].split(',')) {
          const [key, alias] = piece.split(':').map((s) => s.trim());
          if (key && /^[A-Za-z_$][\w$]*$/.test(key)) sweepIdents.add(key);
          if (alias && /^[A-Za-z_$][\w$]*$/.test(alias)) sweepIdents.add(alias);
        }
      }
      const cmps = [
        ...ts.matchAll(/\b(?:dx|dy|offsetX|offset|swipeDx)\s*[<>]=?\s*([A-Za-z_$][\w$.]*|[-+]?\d+)/g),
      ];
      for (const c of cmps) {
        const rhs = c[1];
        // 数字一律红（-56 / 32 不许直接进比较）；标识符必须是 VOICE_SWIPE 一族
        const ok = !/^[-+]?\d/.test(rhs) && sweepIdents.has(rhs);
        expect({ page: name, rhs, ok }).toEqual({ page: name, rhs, ok: true });
      }

      // ② −56 是手势独占阈值，页面代码里一次都不该出现（注释里讲历史不算，已剥）
      expect(ts).not.toMatch(/(?:^|[^\w.$])-?56(?![\w.])/);
      // ③ +32 同理，但 capsule / nav 几何里合法出现 —— 只豁免这些行
      const bad32 = ts
        .split('\n')
        .filter((l) => /(?:^|[^\w.$])\+?32(?![\w.])/.test(l))
        .filter((l) => !/capsule|statusBar|navHeight|safeArea/i.test(l));
      expect(bad32).toEqual([]);
      // ④ 不许自建阈值常量（`const CANCEL_U = -56` / `const ACCEPT_DX = 32` 之类）
      expect(ts).not.toMatch(
        /\b(?:const|let|var)\s+\w*(?:CANCEL|ACCEPT|THRESH|TRIGGER|SWIPE|_DX)\w*\s*(?::\s*[^=;]+)?=\s*[-+]?\d/,
      );
      // ⑤ 判定函数必须是从那个模块**导入**的（不是页内自己再实现一份）
      expect(ts).toMatch(
        /import\s*\{[^}]*\bdecideVoiceSwipe\b[^}]*\}\s*from\s*'[^']*\/services\/voice-gesture'/,
      );
      // ⑥ 若页面要用 VOICE_SWIPE 常量，必须同样从该模块导入（不许本地造一份同形状常量）
      if (/\bVOICE_SWIPE\b/.test(ts)) {
        expect(ts).toMatch(
          /import\s*\{[^}]*\bVOICE_SWIPE\b[^}]*\}\s*from\s*'[^']*\/services\/voice-gesture'/,
        );
      }
      // ⑦ 弧态必须直供：`const X = decideVoiceSwipe(dx)` 的 X 原样进 `asrArc: X`
      const assign = ts.match(/\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*decideVoiceSwipe\(/);
      expect({ page: name, assign: !!assign }).toEqual({ page: name, assign: true });
      expect(ts).toMatch(new RegExp('asrArc:\\s*' + assign![1] + '\\b'));
    }
  });

  it('两页的 WXML 文案口径都已改成左右（不再有「上滑取消」这种活文案）', () => {
    const ledgerWxml = read('packageLedger/pages/ledger/index/index.wxml');
    const chatWxml = read('pages/chat/index/index.wxml');
    // 注释里允许写「上滑」讲历史，但绑定/文案里不许
    expect(ledgerWxml).not.toMatch(/松手识别，上滑取消/);
    expect(chatWxml).not.toMatch(/松手识别，上滑取消/);
    // 两页都必须有「取消 / 接受」两个方向的可发现性提示
    expect(ledgerWxml).toMatch(/class="arc-lbl l">取消</);
    expect(ledgerWxml).toMatch(/class="arc-lbl r">接受</);
    expect(chatWxml).toMatch(/class="vm-side l/);
    expect(chatWxml).toMatch(/class="vm-side r/);
  });
});
