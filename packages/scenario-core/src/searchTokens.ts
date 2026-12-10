// 检索分词（纯 TS）—— 决定「中文能不能被搜到」的那一层。
//
// 为什么不用 FTS5 默认的 unicode61：它按「字母/数字连续段」切词，而中文没有空格，
// 一整句「平安银行2024年净息差」会变成一个 token → 搜「净息差」命中不了。
// trigram 分词器要求查询 ≥3 字，2 字词（息差 / 毛利 / 估值）直接失效。
//
// 本文件的口径：**中日韩连续段切重叠二元组（bigram），拉丁/数字按词切**。
//   - 「净息差」→ `净息 息差`；查「息差」→ 命中。
//   - 「平安银行」→ `平安 安银 银行`；查「平安银行」→ 两个 bigram 的 OR 查询照样排第一。
// 索引与查询必须用同一份 tokenizer，否则召回一定坏；所以两边都从这里出。

/** CJK 统一表意 + 扩展 A + 兼容表意 + 假名 + 谚文 */
const CJK_RANGES: Array<[number, number]> = [
  [0x3040, 0x30ff], // 平假名 / 片假名
  [0x3400, 0x4dbf], // 扩展 A
  [0x4e00, 0x9fff], // 基本区
  [0xf900, 0xfaff], // 兼容表意
  [0xac00, 0xd7af], // 谚文音节
];

function isCjk(ch: string): boolean {
  const cp = ch.codePointAt(0) ?? 0;
  return CJK_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi);
}

/** 拉丁字母 / 数字 / 下划线算「词内字符」；其余（空格、标点、emoji）都是分隔符 */
function isWordChar(ch: string): boolean {
  if (/[0-9A-Za-z_]/.test(ch)) return true;
  if (isCjk(ch)) return false;
  return /\p{L}|\p{N}/u.test(ch);
}

const MAX_WORD_LEN = 40;

/** 把一段文本切成索引用 token（顺序保留，可能有重复） */
export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  let cjkRun = '';
  let wordRun = '';

  const flushCjk = (): void => {
    if (cjkRun.length === 0) return;
    if (cjkRun.length === 1) {
      // 单字也入索引：否则「房」「债」这类单字查询永远打不中
      tokens.push(cjkRun);
    } else {
      for (let i = 0; i + 1 < cjkRun.length; i += 1) tokens.push(cjkRun.slice(i, i + 2));
    }
    cjkRun = '';
  };
  const flushWord = (): void => {
    if (wordRun.length === 0) return;
    tokens.push(wordRun.slice(0, MAX_WORD_LEN).toLowerCase());
    wordRun = '';
  };

  for (const ch of text) {
    if (isCjk(ch)) {
      flushWord();
      cjkRun += ch;
    } else if (isWordChar(ch)) {
      flushCjk();
      wordRun += ch;
    } else {
      flushCjk();
      flushWord();
    }
  }
  flushCjk();
  flushWord();
  return tokens;
}

/** 索引侧：把原文变成空格分隔的 token 串（存进 FTS5 的 tokens 列） */
export function tokensForIndex(text: string): string {
  return tokenize(text).join(' ');
}

export interface QueryPlan {
  /** 归一化后的 token（去重、保序） */
  tokens: string[]
  /** 可直接喂给 FTS5 的 MATCH 表达式；空串表示没有可用 token */
  match: string
  /** 只能靠 LIKE 兜底的单字 CJK 词（bigram 索引搜不到） */
  singleChars: string[]
}

/**
 * 查询侧：token → FTS5 MATCH 表达式。
 * 用 OR 而不是 AND：AND 会让「平安银行的净息差」这种长问题因为缺一个词就 0 结果；
 * bm25 会把命中词多的块排前面，等价于软 AND。
 */
export function planQuery(query: string): QueryPlan {
  const raw = tokenize(query);
  const seen = new Set<string>();
  const tokens: string[] = [];
  const singleChars: string[] = [];
  for (const t of raw) {
    if (seen.has(t)) continue;
    seen.add(t);
    tokens.push(t);
    if (t.length === 1 && isCjk(t)) singleChars.push(t);
  }
  const ftsTokens = tokens.filter((t) => !(t.length === 1 && isCjk(t)));
  return {
    tokens,
    match: ftsTokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR '),
    singleChars,
  };
}

/** 判断哪些 token 出现在原文里（用于「为什么命中」与摘要高亮） */
export function findTerms(text: string, tokens: string[]): string[] {
  const lower = text.toLowerCase();
  const hit: string[] = [];
  for (const t of tokens) {
    if (!t) continue;
    if (text.includes(t) || lower.includes(t)) hit.push(t);
  }
  return hit;
}
