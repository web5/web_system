#!/usr/bin/env node
/**
 * gate.ts — 红线门禁执行引擎（S5 起是唯一执行者）
 *
 *   node scripts/redline/gate.ts cached                       本地 pre-commit：扫暂存区
 *   node scripts/redline/gate.ts diff <range>                 CI / 采集：扫一段 commit
 *   node scripts/redline/gate.ts files <path...>              指定文件（排障用）
 *   node scripts/redline/gate.ts tree [dir]                   全仓静态扫描
 *   node scripts/redline/gate.ts commit-msg <msgfile> [merge] commit-msg 钩子：判据不变，只是
 *                                                            把「还没有 commit」伪装成一个 commit
 * 选项：--strict / --no-color / --max-commits <N> / --obs-json
 *
 * ★ 本文件解决的两个结构问题
 *
 *  1)「加一门要改 13 处」。8 道 commit 级凭证门在 bash 里是同一个骨架抄了 8 遍
 *     （取 commits → 遍历 name-status 匹配 glob → 取 body → 豁免判定 → 校验 trailer）。
 *     这里只有**一个** runCredentialGates()，门的差异全部来自 gates.yaml 的
 *     trigger / credential / message —— 加一门 = 加一条 YAML，不动这里。
 *
 *  2)「每道门各自遍历一遍 commit」。bash 实测 1517 commit 要 17m27s，其中 commit 门占
 *     704s（67%）。根因不是哪一门写得慢，是 8 道门 × N 个 commit × 2~6 次 git 子进程。
 *     这里一次快照（一条 git log 拿全部 commit 的元数据与改动文件），门与门共用。
 *
 * ★ 行为权威仍是 bash（gates.yaml 的 status=declared）
 *   影子期的判据 = 对同一输入，两个引擎的 stdout 必须逐字节一致。
 *   所以本文件里凡是"看起来可以更优雅"的地方，都先问一句：改了会不会动输出。
 *   有意保留的差异只有一处，见 render() 上方关于 echo -e 的说明。
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseYaml, YamlError } from "./lib/yaml-mini.ts";
import type { YamlMap, YamlValue } from "./lib/yaml-mini.ts";

// ============================================================
// 0. 运行环境
// ============================================================

const HERE = dirname(fileURLToPath(import.meta.url));

function resolveTop(): string {
  const r = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" });
  if (r.status === 0) return r.stdout.trim();
  return resolve(HERE, "../..");
}

const TOP = resolveTop();
process.chdir(TOP);

// ============================================================
// 1. 违规收集与渲染
// ============================================================

type Level = "error" | "warning" | "notice";

interface Finding {
  level: Level;
  rule: string;
  desc: string;
  loc: string;
  content: string;
  /**
   * 该条命中属于哪个门条目（`sub ?? id`）。
   *
   * 为什么不能直接用 `rule` 统计：`rule` 是**展示用的门号**，一号两义的门会撞在一起
   * —— R2.secret-file 与 R2.cred 都打印 `[R2]`，按 rule 计数会把两门合成一个数。
   * 采集口径（collect-gate-observations.sh）要回答「哪一道门命中几次」，必须按条目算。
   */
  key: string;
}

const errors: Finding[] = [];
const warnings: Finding[] = [];
const notices: Finding[] = [];

/**
 * 当前正在执行的门条目 key，由各门入口设置，emitRule 自动读取。
 *
 * 为什么用上下文变量而不是给 emitRule 加参数：29 个调用点分散在 23 个门函数里，
 * 逐个补参数既容易漏（漏的那个门在采集口径里被算到上一道门头上），也把 diff 摊得到处都是。
 * 门是**串行**执行的（一次只跑一道），所以上下文变量不会串味。
 */
let CUR_KEY = "";

function emitRule(level: Level, rule: string, desc: string, loc: string, content: string): void {
  const f: Finding = { level, rule, desc, loc, content, key: CUR_KEY === "" ? rule : CUR_KEY };
  if (level === "error") errors.push(f);
  else if (level === "warning") warnings.push(f);
  else notices.push(f);
}

const C = { G: "\u001b[0;32m", Y: "\u001b[1;33m", R: "\u001b[0;31m", B: "\u001b[1m", N: "\u001b[0m" };
let color = true;
let strict = false;

/**
 * bash 用 `echo -e` 输出每一条，文案里出现 `\t` `\n` 会被解释成控制字符。
 * 引擎不复制这个行为（它让"源码里的一行"能改写报告结构），改为原样输出。
 * 这是**唯一**的有意差异：黄金用例里没有任何反斜杠文案，故影子比对不受影响；
 * 差别只在"某行源码恰好含 \t"时出现 —— 那种情况下 bash 的输出本身是坏的。
 */
function render(): number {
  const g = color ? C.G : "";
  const y = color ? C.Y : "";
  const r = color ? C.R : "";
  const b = color ? C.B : "";
  const n = color ? C.N : "";
  const out: string[] = [];

  if (errors.length > 0) {
    out.push(`${b}══ 红线违规（error）══${n}`);
    for (const f of errors) {
      out.push(`  ${r}[${f.rule}]${n} ${b}${f.desc}${n}`);
      out.push(`       ${b}${f.loc}${n}`);
      if (f.content !== "") out.push(`       ${y}${f.content}${n}`);
    }
  }
  if (warnings.length > 0) {
    out.push(`${b}══ 红线提示（warning）══${n}`);
    for (const f of warnings) {
      out.push(`  ${y}[${f.rule}]${n} ${f.desc}`);
      out.push(`       ${b}${f.loc}${n}`);
      if (f.content !== "") out.push(`       ${f.content}`);
    }
  }
  if (notices.length > 0) {
    out.push(`${b}══ 门禁提示（notice）══${n}`);
    for (const f of notices) {
      out.push(`  ${b}[${f.rule}]${n} ${f.desc}`);
      if (f.loc !== "") out.push(`       ${b}${f.loc}${n}`);
      if (f.content !== "") out.push(`       ${y}${f.content}${n}`);
    }
  }

  const code = exitCode();

  out.push(
    code === 0
      ? `${g}✓ 红线扫描通过（${errors.length} error / ${warnings.length} warning）${n}`
      : `${r}✗ 红线扫描未通过（${errors.length} error / ${warnings.length} warning）${n}`,
  );
  process.stdout.write(out.join("\n") + "\n");
  return code;
}

/** 退出码契约：0=通过，1=有 error（或 --strict 下有 warning）。与 legacy bash 完全一致。 */
function exitCode(): number {
  if (errors.length > 0) return 1;
  if (warnings.length > 0 && strict) return 1;
  return 0;
}

/**
 * 结构化观察输出（`--obs-json`），供 collect-gate-observations.sh 消费。
 *
 * 🔴 为什么必须由引擎直接给结构化数据，而不是让采集端 grep 输出文本：
 *   文本是给人看的，措辞为可读性随时会改（2026-11-11 切主时就改过一次）。
 *   采集端如果靠 `grep -cE "^[[:space:]]+\[R13\]"` 反解，改一次文案就静默数错 ——
 *   不报错、不崩溃，只是数字慢慢偏离真相，而观察期数据正是用来判断「该不该升 error」的。
 *
 * 键用「门条目」（`sub ?? id`）而不是展示门号：R2.secret-file 与 R2.cred 都打印 `[R2]`，
 * 按门号统计会把两门合成一个数，采集口径就不是「每道门命中几次」了。
 *
 * 全部条目都出现在结果里（没命中记 0），采集端不需要自己补零；
 * 也能直接看出「哪道门一次都没报」，这是「该不该退场」的信号之一。
 */
/**
 * 解析 `observations` 段。缺失时返回 null（采集脚本会据此报错，而不是偷偷采一批空数据）。
 *
 * 这里刻意不设默认值：观察指标是「升 error 的判断依据」，配错了应当立刻发现，
 * 而不是回落到某个内置清单 —— 那样日志列序会静默错位，数据看起来正常但列是错的。
 */
function parseObservations(raw: YamlValue | undefined): ObsSpec | null {
  const m = asMapOrNull(raw);
  if (m === null) return null;
  const pick = (v: YamlValue | undefined): ObsMetric[] => {
    if (!Array.isArray(v)) return [];
    return v.map((item) => {
      const im = asMap(item, "observations[]");
      return { key: asStr(im.key, "observations[].key"), title: asStr(im.title, "observations[].title") };
    });
  };
  return {
    doc: asStr(m.doc, "observations.doc"),
    upgradeCandidates: pick(m.upgrade_candidates),
    reference: pick(m.reference),
  };
}

function buildObs(range: string): string {
  const gates: Record<string, number> = {};
  for (const g of SPEC.gates) gates[g.key] = 0;
  for (const f of [...errors, ...warnings, ...notices]) {
    gates[f.key] = (gates[f.key] ?? 0) + 1;
  }
  return JSON.stringify(
    {
      range,
      totals: { error: errors.length, warning: warnings.length, notice: notices.length },
      gates,
      observations: SPEC.observations,
    },
    null,
    2,
  );
}

// ============================================================
// 2. glob / 正则辅助
// ============================================================

/**
 * 判据比对用的**路径归一**（2026-12-10 R1 加固，堵 `..` 穿越绕过白名单）。
 *
 * 为什么必须有：下面 caseGlob 的 `*` 译成 `.*`（bash `case` 语义，`*` 跨 `/`），
 * 于是路径 `apps/x/tests/e2e/cases/../../../src/y.js` 会**整体**命中白名单
 * `apps/x/tests/e2e/cases/*.js` —— 白名单被 `..` 绕过，明文 `console.log`
 * 照样 exit 0。这不是某条白名单写错，是 glob 语义 + 未归一的组合缺陷。
 *
 * 归一口径：绝对路径先转仓库根相对（TOP 由 `git rev-parse --show-toplevel` 给出，
 * 且本进程已 `chdir(TOP)`），再 `posix.normalize` 压掉 `.`/`..`。
 * 归一后上例变成 `apps/x/src/y.js`，不再命中 `cases/*.js` ⇒ 回到正常扫描并报错。
 *
 * 只用于**判据比对**，不用于 IO：读文件仍用调用方原始路径（`..`、绝对路径都能读，
 * 换成归一后路径在其他 cwd 下反而可能读不到）。
 */
const normPathCache = new Map<string, string>();
let topRealCache: string | null = null;
function topReal(): string {
  if (topRealCache !== null) return topRealCache;
  try {
    topRealCache = realpathSync(TOP).replace(/\\/g, "/");
  } catch {
    topRealCache = TOP.replace(/\\/g, "/");
  }
  return topRealCache;
}

function normMatchPath(file: string): string {
  const cached = normPathCache.get(file);
  if (cached !== undefined) return cached;
  let p = file.replace(/\\/g, "/");
  let real = "";
  try {
    real = realpathSync(p.startsWith("/") ? p : join(TOP, p)).replace(/\\/g, "/");
  } catch {
    real = "";
  }
  const top = topReal();
  if (real !== "") {
    if (real === top) p = "";
    else if (real.startsWith(top + "/")) p = real.slice(top.length + 1);
    else p = real;
  } else {
    for (const t of [TOP.replace(/\\/g, "/"), top]) {
      if (p === t) { p = ""; break; }
      if (p.startsWith(t + "/")) { p = p.slice(t.length + 1); break; }
    }
    if (p.startsWith("./")) p = p.slice(2);
  }
  const out = p === "" ? "" : posix.normalize(p);
  normPathCache.set(file, out);
  return out;
}

/**
 * bash `case` 的 glob：`*` 跨 `/`（与 gitignore / minimatch 都不同，必须自己实现），
 * `?` 单字符，`[...]` 字符类。
 *
 * ⚠️ `*` 跨 `/` 的**实际语义**（2026-12-10 rd-tester 盲审测清，写死在此免得后人误读）：
 *   一条 `dir/*.js` 的白名单 = 「dir **子树任意深度**的 .js」，不是「dir 的直接子文件」。
 *   实测 `cases/sub/deep.js`、`apps/ke/scripts/a/b/tool.js` 都被对应白名单豁免。
 *   所以加白名单时要按「整棵子树」评估影响面；也正因如此，光靠路径字符串判据不足以
 *   闭合所有绕过面（软链指向白名单外文件时路径串仍在白名单内，见残留风险 R-2）。
 *
 * 🔴 比对前一律先 normMatchPath：所有调用点传进来的 `s` 都是**路径**
 * （R1 白名单 / scope include / match_path / R9 页面路径 …），归一在唯一的
 * 匹配原语里做，新增调用方自动获得「`..` 穿越打不穿白名单」这个保护。
 */
function caseGlob(pattern: string): RegExp {
  let re = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") re += ".*";
    else if (ch === "?") re += ".";
    else if (ch === "[") {
      const j = pattern.indexOf("]", i + 1);
      if (j < 0) re += "\\[";
      else {
        re += pattern.slice(i, j + 1);
        i = j;
      }
    } else re += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(re + "$");
}

const globCache = new Map<string, RegExp>();
function matchGlob(pattern: string, s: string): boolean {
  let re = globCache.get(pattern);
  if (re === undefined) {
    re = caseGlob(pattern);
    globCache.set(pattern, re);
  }
  return re.test(normMatchPath(s));
}

function matchAnyGlob(patterns: string[], s: string): boolean {
  for (const p of patterns) if (matchGlob(p, s)) return true;
  return false;
}

const POSIX_CLASS: Record<string, string> = {
  space: "\\s",
  blank: "\\s",
  alnum: "A-Za-z0-9",
  digit: "0-9",
  alpha: "A-Za-z",
  upper: "A-Z",
  lower: "a-z",
  xdigit: "0-9A-Fa-f",
  punct: "!-/:-@\\[-`{-~",
};

/**
 * POSIX ERE → JS RegExp。bash 的 `[[ =~ ]]` 用 POSIX 字符类（`[[:space:]]`），
 * JS 不支持 —— 直接 new RegExp 会**静默不匹配**，那是最坏的一种失败：
 * 门禁不报，且看起来一切正常。所以遇到不认识的类直接抛错。
 */
function posixToJs(re: string): string {
  return re.replace(/\[(\^?)\[:([a-z]+):\]\]/g, (whole: string, neg: string, name: string) => {
    const ch = POSIX_CLASS[name];
    if (ch === undefined) throw new Error(`不支持的 POSIX 字符类 ${whole}（gates.yaml 的 match）`);
    return neg === "^" ? `[^${ch}]` : ch;
  });
}

const reCache = new Map<string, RegExp>();
function cachedRe(src: string, flags: string): RegExp {
  const key = `${flags}\u0000${src}`;
  let re = reCache.get(key);
  if (re === undefined) {
    re = new RegExp(posixToJs(src), flags);
    reCache.set(key, re);
  }
  return re;
}

function lstrip(s: string): string {
  return s.replace(/^[ \t]+/, "");
}
function isCommentLine(s: string): boolean {
  return (
    s.startsWith("//") || s.startsWith("/*") || s.startsWith("*") || s.startsWith("#") || s.startsWith("<!--")
  );
}

// ============================================================
// 3. gates.yaml
// ============================================================

interface GateSpec {
  id: string;
  sub: string | null;
  /** 唯一键：无 sub 用 id，有 sub 用 sub（如 R3.placeholder） */
  key: string;
  level: Level;
  stage: string;
  trigger: YamlMap;
  credential: YamlMap | null;
  /** 是否接受 Micro-exempt。🔴 必须真读（2026-11-11 #8722）：此前引擎从不读它，
   *  YAML 写 false 也照豁免 —— 「声明冒充判据」（同 #8602 的教训） */
  exempt: boolean;
  message: string;
  raw: YamlMap;
}

interface ObsMetric {
  key: string;
  title: string;
}

/**
 * 观察期指标声明（gates.yaml 的 `observations` 段）。
 * 采集脚本 grep 输出去反解门号的时代结束了：要采哪些门、按什么顺序、落在哪个文件，
 * 全在这一份声明里，`--obs-json` 直接把它连同计数一起输出。
 */
interface ObsSpec {
  doc: string;
  upgradeCandidates: ObsMetric[];
  reference: ObsMetric[];
}

interface Spec {
  gates: GateSpec[];
  byKey: Map<string, GateSpec>;
  scopes: Map<string, string[]>;
  observations: ObsSpec | null;
  /** commit-msg 阶段（commit 还没生成）能判的门，见 gates.yaml local_commit_msg */
  localCommitMsg: string[];
}

function asMap(v: YamlValue, ctx: string): YamlMap {
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error(`${ctx} 应为映射`);
  return v;
}
function asMapOrNull(v: YamlValue | undefined): YamlMap | null {
  if (v === null || v === undefined || typeof v !== "object" || Array.isArray(v)) return null;
  return v;
}
function asStr(v: YamlValue, ctx: string): string {
  if (typeof v !== "string") throw new Error(`${ctx} 应为字符串，实际 ${String(v)}`);
  return v;
}
function strOr(v: YamlValue | undefined, dflt: string): string {
  return typeof v === "string" ? v : dflt;
}
function strList(v: YamlValue | undefined): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === "string");
}
function numOr(v: YamlValue | undefined, dflt: number): number {
  return typeof v === "number" ? v : dflt;
}

let SPEC: Spec;
// 以下常量都由 gates.yaml 派生（可由环境变量覆盖，语义与 bash 同名变量一致）
let MIN_REASON = 10;
let BATCH_MIN = 5;
let STRICT_FROM = 0;
let R9B_LINES = 5;
let R13_LINES = 5;

function envNum(name: string): number | null {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return null;
  const n = Number(raw);
  return Number.isNaN(n) ? null : n;
}

function loadSpec(): void {
  const raw = readFileSync(join(HERE, "gates.yaml"), "utf8");
  const doc = asMap(parseYaml(raw, "gates.yaml"), "顶层");

  const gates: GateSpec[] = [];
  const byKey = new Map<string, GateSpec>();
  for (const g of asList(doc.gates, "gates")) {
    const gm = asMap(g, "gates[]");
    const id = asStr(gm.id, "gates[].id");
    const sub = gm.sub === null || gm.sub === undefined ? null : asStr(gm.sub, "sub");
    const spec: GateSpec = {
      id,
      sub,
      key: sub === null ? id : sub,
      level: asStr(gm.level, `${id}.level`) as Level,
      stage: asStr(gm.stage, `${id}.stage`),
      trigger: asMapOrNull(gm.trigger) ?? {},
      credential: asMapOrNull(gm.credential),
      exempt: gm.exempt === true,
      message: asStr(gm.message, `${id}.message`),
      raw: gm,
    };
    gates.push(spec);
    byKey.set(spec.key, spec);
  }

  const scopes = new Map<string, string[]>();
  for (const [name, v] of Object.entries(asMap(doc.scopes, "scopes"))) {
    scopes.set(name, strList(asMap(v, `scopes.${name}`).include));
  }

  SPEC = {
    gates,
    byKey,
    scopes,
    observations: parseObservations(doc.observations),
    localCommitMsg: strList(asMapOrNull(doc.local_commit_msg)?.gates),
  };

  const ex = asMap(doc.exemption, "exemption");
  const q = asMap(ex.quality, "exemption.quality");
  const batch = asMap(q.batch, "exemption.quality.batch");

  MIN_REASON = envNum("EXEMPT_MIN_REASON_LEN") ?? numOr(q.min_reason_chars, 10);
  BATCH_MIN = envNum("EXEMPT_BATCH_MIN_FILES") ?? numOr(batch.min_ui_files, 5);
  STRICT_FROM = envNum("EXEMPT_QUALITY_STRICT_FROM") ?? numOr(q.strict_from, 0);
  R9B_LINES = envNum("R9B_LINE_THRESHOLD") ?? thresholdOf("R9b", 5);
  R13_LINES = envNum("R13_LINE_THRESHOLD") ?? thresholdOf("R13", 5);
}

function asList(v: YamlValue, ctx: string): YamlValue[] {
  if (!Array.isArray(v)) throw new Error(`${ctx} 应为数组`);
  return v;
}

function gate(key: string): GateSpec {
  const g = SPEC.byKey.get(key);
  if (g === undefined) throw new Error(`gates.yaml 里没有 ${key}`);
  return g;
}

function thresholdOf(key: string, dflt: number): number {
  const g = SPEC.byKey.get(key);
  if (g === undefined) return dflt;
  const m = asMapOrNull(g.trigger.threshold);
  if (m === null) return dflt;
  return typeof m.lines === "number" ? m.lines : dflt;
}

// ============================================================
// 4. git 快照（一次取全，门与门共用）
// ============================================================

interface ChangedFile {
  status: string; // A / M / D / R100 …
  path: string;
}

interface CommitInfo {
  sha: string;
  ct: number;
  parents: string[];
  subject: string;
  body: string;
  files: ChangedFile[];
  isMerge: boolean;
}

interface Snapshot {
  range: string;
  commits: CommitInfo[];
  /** range 级 diff（等价 git diff --name-status --no-renames <range>） */
  rangeFiles: ChangedFile[];
}

let gitCalls = 0;
function git(args: string[]): { status: number; out: string } {
  gitCalls++;
  const r = spawnSync("git", args, { cwd: TOP, encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });
  return { status: r.status ?? 1, out: r.stdout ?? "" };
}

function splitRecords(out: string): string[] {
  return out.split("\u001e").filter((s) => s.length > 0);
}

/** 解析 name-status 行：模式 + 路径（重命名时 bash 的 `read -r st f` 会把 old/new 拼进 f，这里保持一致） */
function parseStatusLine(line: string): ChangedFile | null {
  const parts = line.split("\t");
  if (parts.length < 2) return null;
  return { status: parts[0], path: parts.slice(1).join("\t") };
}

function buildSnapshot(range: string): Snapshot {
  const commits: CommitInfo[] = [];
  const filesOf = new Map<string, ChangedFile[]>();

  // ---- 一条 git log 拿全部 commit 元数据 ----
  const meta = git(["log", "--reverse", "--no-color", "--format=%H%x1f%ct%x1f%P%x1f%s%x1f%B%x1e", range]);
  if (meta.status === 0) {
    for (const chunk of splitRecords(meta.out)) {
      const s = chunk.startsWith("\n") ? chunk.slice(1) : chunk;
      const f = s.split("\u001f");
      if (f.length < 5) continue;
      const sha = f[0];
      const ct = Number(f[1]) || 0;
      const parents = f[2].trim() === "" ? [] : f[2].trim().split(/\s+/);
      const subject = f[3];
      // 第 5 段起是 body；`$(...)` 会剥掉尾部所有换行，这里保持一致
      const body = f.slice(4).join("\u001f").replace(/\n+$/, "");
      commits.push({ sha, ct, parents, subject, body, files: [], isMerge: parents.length > 1 });
      filesOf.set(sha, []);
    }
  }

  // ---- 一条 git log 拿全部 commit 的改动文件（等价 git show --name-status --format=）----
  const names = git(["log", "--reverse", "--no-color", "--format=%x1e%H", "--name-status", range]);
  if (names.status === 0) {
    for (const chunk of splitRecords(names.out)) {
      const lines = chunk.split("\n");
      const sha = lines[0].trim();
      const list: ChangedFile[] = [];
      for (let i = 1; i < lines.length; i++) {
        if (lines[i] === "") continue;
        const cf = parseStatusLine(lines[i]);
        if (cf !== null) list.push(cf);
      }
      if (filesOf.has(sha)) filesOf.set(sha, list);
    }
  }
  for (const c of commits) c.files = filesOf.get(c.sha) ?? [];

  // ---- range 级 name-status（R9/R9b 用；--no-renames 与 bash 一致）----
  const rangeFiles: ChangedFile[] = [];
  const rd = git(["diff", "--name-status", "--no-renames", range, "--"]);
  if (rd.status === 0) {
    for (const line of rd.out.split("\n")) {
      if (line === "") continue;
      const cf = parseStatusLine(line);
      if (cf !== null) rangeFiles.push(cf);
    }
  }

  return { range, commits, rangeFiles };
}

/**
 * commit-msg 阶段的快照：staged 改动 + 尚未落库的 message。
 *
 * 🔴 为什么必须造一个「合成 commit」而不是直接跳过 commit 门：
 *   旧实现是一份独立的 bash 脚本（check-commit-msg.sh）重写了 is_ui / is_passport /
 *   exempt_parse / exempt_quality —— 同一套判据两份实现，本地认、CI 不认的摩擦就是这样来的。
 *   现在把它变成「同一个引擎的另一个入口」：判据仍然只从 gates.yaml 读，
 *   这里只负责把「还没有 commit」这件事伪装成一个 commit。
 *
 * sha 用 "HEAD"：R10 的祖先校验需要它（见 PRE_COMMIT 注释），其余字段都是占位。
 */
function buildStagedSnapshot(msgFile: string, isMerge: boolean): Snapshot {
  const files: ChangedFile[] = [];
  const st = git(["diff", "--cached", "--name-status", "--no-renames", "--"]);
  if (st.status === 0) {
    for (const line of st.out.split("\n")) {
      if (line === "") continue;
      const cf = parseStatusLine(line);
      if (cf !== null) files.push(cf);
    }
  }

  let text = "";
  try {
    text = readFileSync(msgFile, "utf8");
  } catch {
    text = "";
  }
  const body = text.replace(/\n+$/, "");
  const subject = body.split("\n").find((l) => l.trim() !== "") ?? "";

  const commit: CommitInfo = {
    sha: "HEAD",
    ct: Math.floor(Date.now() / 1000),
    parents: ["HEAD"],
    subject,
    body,
    files,
    // 合并提交在 commit-msg 阶段直接放行：合并进来的改动早就在各自分支走过凭证流程，
    // 把「合并结果」当「本次改动」判定会稳定误报（2026-09-24 实测）。
    isMerge,
  };
  return { range: "--cached", commits: [commit], rangeFiles: files };
}

// ---- 懒加载 numstat：只有需要行数阈值时才付这个成本 ----
let numstatLoaded = false;
const numstatByCommit = new Map<string, { add: string; del: string; path: string }[]>();

function loadNumstat(range: string): void {
  if (numstatLoaded) return;
  numstatLoaded = true;
  const r = git(["log", "--reverse", "--no-color", "--format=%x1e%H", "--numstat", range]);
  if (r.status !== 0) return;
  for (const chunk of splitRecords(r.out)) {
    const lines = chunk.split("\n");
    const sha = lines[0].trim();
    const list: { add: string; del: string; path: string }[] = [];
    for (let i = 1; i < lines.length; i++) {
      if (lines[i] === "") continue;
      const parts = lines[i].split("\t");
      if (parts.length < 3) continue;
      list.push({ add: parts[0], del: parts[1], path: parts.slice(2).join("\t") });
    }
    numstatByCommit.set(sha, list);
  }
}

function commitLineCount(range: string, sha: string, filter: (p: string) => boolean): number {
  loadNumstat(range);
  let n = 0;
  for (const e of numstatByCommit.get(sha) ?? []) {
    if (!filter(e.path)) continue;
    if (!/^[0-9]+$/.test(e.add) || !/^[0-9]+$/.test(e.del)) continue; // 二进制为 `-`
    n += Number(e.add) + Number(e.del);
  }
  return n;
}

// ============================================================
// 5. 判定辅助（与 bash 同名函数一一对应）
// ============================================================

function scopeMatch(scope: string, path: string): boolean {
  const inc = SPEC.scopes.get(scope);
  if (inc === undefined) throw new Error(`gates.yaml 引用了不存在的 scope ${scope}`);
  return matchAnyGlob(inc, path);
}

function isUiFile(path: string): boolean {
  return scopeMatch("ui_file", path);
}

/** 卡 2.6 规格书识别（gate-shared.sh is_spec_doc） */
function isSpecDoc(p: string): boolean {
  if (!(p.startsWith("docs/ui/page-specs/") || p.startsWith("specs/"))) return false;
  const slash = p.lastIndexOf("/");
  const base = slash < 0 ? p : p.slice(slash + 1);
  const dir = slash < 0 ? "" : p.slice(0, slash);
  const has = (s: string): boolean => s.includes("page-spec") || s.includes("prototype") || s.includes("原型");
  if (has(base)) return true;
  for (const seg of dir.split("/")) if (seg !== "" && has(seg)) return true;
  return false;
}

// 与 bash 的 passport 四个 glob + is_spec_doc 逐条对齐（不用块注释：glob 里含 `/`+`*` 会截断注释）
function isPassportPath(p: string): boolean {
  if (matchGlob("*/prototype/*", p)) return true;
  if (matchGlob("docs/ui/prototypes/*", p)) return true;
  if (matchGlob("*/page-spec*.md", p)) return true;
  return isSpecDoc(p);
}

// ============================================================
// 6. 豁免机制（gate-shared.sh §1）
// ============================================================

interface ExemptState {
  legacy: boolean;
  gates: string[];
  reason: string;
}

function charLen(s: string): number {
  return [...s].length;
}

function exemptSplit(rest0: string): ExemptState {
  const rest = rest0.replace(/^\s+/, "");
  // 门号列表后必须紧跟冒号才是分类豁免；否则按旧格式（一票否决）
  const m = /^(R\d+[a-z]?(?:\s*,\s*R\d+[a-z]?)*):([\s\S]*)$/.exec(rest);
  if (m !== null) {
    const gates = m[1].replace(/\s+/g, "").split(",").filter((x) => x !== "");
    return { legacy: false, gates, reason: m[2].replace(/^\s+/, "") };
  }
  return { legacy: true, gates: [], reason: rest };
}

function exemptParse(body: string): ExemptState | null {
  for (const line of body.split("\n")) {
    if (line.startsWith("Micro-exempt:")) return exemptSplit(line.slice("Micro-exempt:".length));
  }
  return null;
}

function exemptCovers(st: ExemptState, gateId: string): boolean {
  // 旧格式 = 全门豁免（向后兼容）。这条曾写错过一次：旧格式下 gates 恒为空，
  // 若再比 gateId 就恒假 → 豁免全线失效，存量 R11 被追溯翻红（2026-10-30 实测 11 error）。
  if (st.legacy) return true;
  return st.gates.includes(gateId);
}

interface QualityResult {
  ok: boolean;
  msg: string;
}

function exemptQuality(reason: string, uiN: number, totN: number): QualityResult {
  const len = charLen(reason);
  if (len < MIN_REASON) return { ok: false, msg: `豁免理由过短（${len} 字 < ${MIN_REASON} 字）` };

  const trimmed = reason.toLowerCase().replace(/^\s+/, "").replace(/\s+$/, "");
  if (empties().includes(trimmed)) return { ok: false, msg: `豁免理由无信息量（取值「${trimmed}」）` };

  if (uiN >= BATCH_MIN) {
    const hasNum = (n: number): boolean => new RegExp(`(^|[^0-9])${n}([^0-9]|$)`).test(reason);
    if (!hasNum(uiN) && !(totN !== uiN && hasNum(totN))) {
      return { ok: false, msg: `批量豁免（UI 改动 ${uiN} 个文件）未在理由中标注文件数` };
    }
    if (!rootcauseKeywords().some((k) => reason.includes(k))) {
      return { ok: false, msg: `批量豁免（UI 改动 ${uiN} 个文件）未在理由中说明统一根因` };
    }
  }
  return { ok: true, msg: "" };
}

let emptiesCache: string[] | null = null;
let kwCache: string[] | null = null;
function empties(): string[] {
  return emptiesCache ?? [];
}
function rootcauseKeywords(): string[] {
  return kwCache ?? [];
}

const exemptReported = new Set<string>();
const hinted = new Set<string>();
let legacyCount = 0;

function countsOf(c: CommitInfo): { uiN: number; totN: number } {
  let ui = 0;
  for (const f of c.files) if (isUiFile(f.path)) ui++;
  return { uiN: ui, totN: c.files.length };
}

/**
 * bash: exempt_for_gate <commit> <body> <GATE>
 *   返回 true = 被豁免（跳过该门）；false = 未豁免（该门照常判定，可能已报 R20）
 * `suffix` 是 R20「存量不追溯」文案的尾句差异：exempt_for_gate 与 R9b 的内联循环
 * 两处文案不完全相同，必须各自保留（逐字节比对会抓）。
 */
function exemptForGate(c: CommitInfo, gateId: string, suffix: string): boolean {
  // 🔴 exempt: false 的门不接受任何豁免。这个检查曾长期缺失 —— 引擎不读 exempt 字段，
  //    变异「exempt: true → false」因此无观测差异（38 条 baseline 里有 8 条是这个）。
  const g = SPEC.byKey.get(gateId);
  if (g !== undefined && !g.exempt) return false;
  const st = exemptParse(c.body);
  if (st === null) return false;
  if (!exemptCovers(st, gateId)) return false;

  if (st.legacy && !hinted.has(c.sha)) {
    hinted.add(c.sha);
    legacyCount++;
  }

  const { uiN, totN } = countsOf(c);
  const q = exemptQuality(st.reason, uiN, totN);
  if (q.ok) return true;

  // 存量（生效日之前）不追溯翻红：只提醒，豁免照常生效
  if (c.ct < STRICT_FROM) {
    const k = `legacy-q|${c.sha}`;
    if (!hinted.has(k)) {
      hinted.add(k);
      emitRule("warning", "R20", "豁免理由待改进（存量·未追溯，豁免仍生效）", c.subject, `${q.msg}；新提交起该理由将导致豁免失效${suffix}`);
    }
    return true;
  }

  if (!exemptReported.has(c.sha)) {
    exemptReported.add(c.sha);
    emitRule("warning", "R20", "豁免理由不达标（豁免未生效）", c.subject, `${q.msg}；请补充可审计的理由后重写 trailer`);
  }
  return false;
}

// ============================================================
// 7. 行级 / 文件级门（YAML 驱动）
// ============================================================

/**
 * 输出顺序固定为 bash 的调用顺序。为什么不由 YAML 条目顺序决定：
 * 它影响逐字节输出，属兼容性约束，不是可自由重排的配置。
 */
const LINE_ORDER = [
  "R1",
  "R3.placeholder",
  "R4.ts-ignore",
  "R4.any",
  "R3.weak",
  "R5.enable-cors",
  "R5.wildcard-origin",
  "R2.cred",
];

function lineGateApplies(g: GateSpec, file: string): boolean {
  const t = g.trigger;
  if (typeof t.scope === "string" && !scopeMatch(t.scope, file)) return false;
  for (const s of strList(t.exclude_scopes)) if (scopeMatch(s, file)) return false;
  const exPaths = strList(t.exclude_paths);
  if (exPaths.length > 0 && matchAnyGlob(exPaths, file)) return false;
  if (typeof t.match_path === "string" && !matchGlob(t.match_path, file)) return false;
  return true;
}

function lineGatesFor(file: string, line: string, lineNo: string): void {
  const s = lstrip(line);
  const seenR5 = new Set<string>();
  for (const key of LINE_ORDER) {
    const g = SPEC.byKey.get(key);
    if (g === undefined) continue;
    if (!lineGateApplies(g, file)) continue;
    const t = g.trigger;
    if (t.skip_comment_line === true && isCommentLine(s)) continue;
    const match = strOr(t.match, "");
    if (match === "") continue;
    if (!cachedRe(match, t.case_insensitive === true ? "i" : "").test(line)) continue;

    // bash 的 R5 是两个正则 OR 成一条警告；这里按 rule+desc 去重，避免同一行报两条
    if (g.id === "R5") {
      if (seenR5.has(g.message)) continue;
      seenR5.add(g.message);
    }
    CUR_KEY = g.key;
    emitRule(g.level, g.id, g.message, `${file}:${lineNo}`, line);
  }
}

// 路径判据命中：`match_re` 走正则、`match_path` 走 glob。
//
// 🔴 这两个字段为什么必须分开（2026-11-11 切主后发现的真实漏报）：
//   bash 里 R2.secret-file 用的是 `[[ "$file" =~ (^|/)[^/]*\.(pem|key|crt|cert)$ ]]` —— **正则**；
//   其余门（R5/R8/R9b/R13…）用的是 `case` 的 glob 分支 —— **glob**。
//   S1 把它们统一写成 `match_path` 后，引擎一律按 glob 解释：`(^|/)` 中的括号被转义成字面量，
//   于是 `.env` 和证书文件**一条都不报**。
//
//   为什么影子比对没抓到：R2.secret-file 当时零用例（台账 #8256）。两个引擎在没人测过的
//   分支上一样地错，逐字节比对自然全绿 —— 这是「影子比对只能证明两者相同、不能证明两者都对」
//   的实例。补用例才是唯一能发现它的手段。
//
// ⚠️ 本注释不要写成块注释：下面提到的 glob 里含「星号+斜杠」，会提前终止块注释。
function triggerPathHit(t: YamlMap, file: string): boolean {
  const re = typeof t.match_re === "string" ? t.match_re : "";
  // 与 matchGlob 同一口径：路径判据一律看归一后的路径（`..` 穿越同样打不穿）
  if (re !== "") return cachedRe(re, "").test(normMatchPath(file));
  const glob = typeof t.match_path === "string" ? t.match_path : "";
  if (glob !== "") return matchGlob(glob, file);
  return false;
}

/** 该 trigger 是否声明了路径判据（两个字段都没有 = 不按路径过滤） */
function hasPathCondition(t: YamlMap): boolean {
  return typeof t.match_re === "string" || typeof t.match_path === "string";
}

/** 文件级门：R2.secret-file / R5.main-cors / R8。bash 里 main.ts 只判一次（_MAINTS_SEEN） */
const mainTsSeen = new Set<string>();

function fileGatesFor(file: string): void {
  const r2 = SPEC.byKey.get("R2.secret-file");
  if (r2 !== undefined) {
    const t = r2.trigger;
    if (hasPathCondition(t) && triggerPathHit(t, file)) {
      CUR_KEY = r2.key;
      emitRule(r2.level, r2.id, r2.message, file, "证书/私钥文件不应提交");
    }
    const alt = asMapOrNull(t.alt);
    if (alt !== null && hasPathCondition(alt) && triggerPathHit(alt, file)) {
      const ex = strList(alt.exclude_paths);
      if (!(ex.length > 0 && matchAnyGlob(ex, file))) {
        CUR_KEY = r2.key;
        emitRule(r2.level, r2.id, r2.message, file, ".env* 不应提交（.gitignore 已兜底）");
      }
    }
  }

  const mainGate = SPEC.byKey.get("R5.main-cors");
  const r8 = SPEC.byKey.get("R8");
  const pats: string[] = [];
  if (mainGate !== undefined && typeof mainGate.trigger.match_path === "string") pats.push(mainGate.trigger.match_path);
  if (r8 !== undefined && typeof r8.trigger.match_path === "string") pats.push(r8.trigger.match_path);
  if (pats.length === 0 || !pats.every((p) => matchGlob(p, file))) return;
  if (mainTsSeen.has(file)) return;
  mainTsSeen.add(file);
  if (!existsSync(file) || !statSync(file).isFile()) return;

  const text = readFileSync(file, "utf8");

  if (mainGate !== undefined) {
    const m = strOr(mainGate.trigger.file_contains, "");
    if (m !== "" && cachedRe(m, "").test(text)) {
      CUR_KEY = mainGate.key;
      emitRule(mainGate.level, mainGate.id, mainGate.message, file, strOr(mainGate.raw.hint, ""));
    }
  }
  if (r8 !== undefined) {
    const has = strOr(r8.trigger.file_contains, "");
    const not = strOr(r8.trigger.file_not_contains, "");
    if (has !== "" && text.includes(has) && !(not !== "" && text.includes(not))) {
      CUR_KEY = r8.key;
      emitRule(r8.level, r8.id, r8.message, file, strOr(r8.raw.hint, ""));
    }
  }
}

// ============================================================
// 8. 通用 commit 级凭证门（8 道门共用这一份实现）
// ============================================================

function commitTriggerHit(g: GateSpec, c: CommitInfo, range: string): boolean {
  const t = g.trigger;
  const statuses = strList(t.status);
  const matchAny = strList(t.match_any);
  const exts = strList(t.extensions);
  const exPaths = strList(t.exclude_paths);
  const scope = typeof t.scope === "string" ? t.scope : null;

  const matchOne = (path: string): boolean => {
    if (scope !== null && !scopeMatch(scope, path)) return false;
    if (matchAny.length > 0 && !matchAnyGlob(matchAny, path)) return false;
    if (exts.length > 0 && !exts.some((e) => path.endsWith(e))) return false;
    if (exPaths.length > 0 && matchAnyGlob(exPaths, path)) return false;
    return true;
  };

  let hit = false;
  for (const f of c.files) {
    if (statuses.length > 0 && !statuses.some((s) => f.status.startsWith(s))) continue;
    if (!matchOne(f.path)) continue;
    hit = true;
    break;
  }
  if (!hit) return false;

  const threshold = asMapOrNull(t.threshold);
  if (threshold !== null && typeof threshold.lines === "number") {
    const n = commitLineCount(range, c.sha, matchOne);
    if (n < threshold.lines) return false;
  }
  return true;
}

/** 取 trailer 值：`^Name:[[:space:]]*[^[:space:]]+` 的第一个匹配行，去前缀与 \r */
function trailerValue(body: string, name: string): string {
  for (const line of body.split("\n")) {
    if (!new RegExp(`^${name}:[ \\t]*\\S`).test(line)) continue;
    return line.replace(new RegExp(`^${name}:[ \\t]*`), "").replace(/\r/g, "");
  }
  return "";
}

/** 逐门耗时记录（仅 SCAN_PROFILE=1 时填充），单位毫秒 */
const profTimings: Array<{ label: string; ms: number }> = [];

/**
 * 跑一道门并计时。SCAN_PROFILE 未开时直接执行，不引入 hrtime 开销
 * （门禁在 pre-commit 里跑，多几百次 hrtime 也是成本）。
 */
function prof(label: string, fn: () => void): void {
  if (process.env.SCAN_PROFILE !== "1") {
    fn();
    return;
  }
  const t0 = process.hrtime.bigint();
  fn();
  profTimings.push({ label, ms: Number(process.hrtime.bigint() - t0) / 1e6 });
}

function reportBlocking(sha: string, path: string): number {
  const r = git(["show", `${sha}:${path}`]);
  if (r.status !== 0) return 0;
  for (const line of r.out.split("\n")) {
    const m = /^阻塞:[ \t]*([0-9]+)/.exec(line);
    if (m !== null) return Number(m[1]);
  }
  return 0;
}

function blobAtPath(sha: string, path: string): boolean {
  return git(["cat-file", "-e", `${sha}:${path}`]).status === 0;
}

function pathExistsAnywhere(sha: string, p: string, base: string): boolean {
  if (p === "") return false;
  if (p.startsWith("/")) return existsSync(p);
  const t = git(["cat-file", "-t", `${sha}:${p}`]);
  if (t.status === 0 && t.out.trim() === "blob") return true;
  if (base !== "" && existsSync(join(base, p))) return true;
  return existsSync(p);
}

/**
 * credential.checks 在 YAML 里写成「键值对列表」（`- path_exists_in_commit_tree: true`），
 * 不是字符串列表。第一版按字符串读 → 全是 undefined → 所有路径校验被**静默跳过**，
 * R17 假路径用例因此假绿（影子比对抓到）。
 *
 * 🔴 2026-11-11 切主时又发现第二层问题：只摊平成「名字列表」还不够 ——
 * 那份实现丢了 value，于是 `- path_exists_anywhere: false` 也照样生效（只看键在不在）。
 * 切主后 gates.yaml 是唯一判据来源，**写 false 必须真的是关掉**，否则声明就是假的
 * （变异测试 mutation-gen.ts 的 `credential.checks` 变异器会把它抓成「未被捕获」）。
 * 这里保留 value 原样：布尔型按 true 判，字符串型（如 must_be_ancestor_of: commit^）按非空判。
 */
function checkMap(cred: YamlMap): Map<string, YamlValue> {
  const out = new Map<string, YamlValue>();
  for (const item of strOrList(cred.checks)) {
    if (typeof item === "string") {
      out.set(item, true);
      continue;
    }
    const m = asMapOrNull(item as YamlValue);
    if (m !== null) for (const k of Object.keys(m)) out.set(k, m[k]);
  }
  return out;
}

/** checks 里的某项是否启用：true 或非空字符串算启用，false / null / 缺省算不启用 */
function checkOn(checks: Map<string, YamlValue>, name: string): boolean {
  const v = checks.get(name);
  if (v === true) return true;
  return typeof v === "string" && v !== "";
}

function strOrList(v: YamlValue | undefined): YamlValue[] {
  return Array.isArray(v) ? v : [];
}

/** 凭证校验（_trailer_check_one 与 _r17_credential_check 的超集，差异由 YAML 的 checks 决定） */
function credentialCheck(g: GateSpec, c: CommitInfo): void {
  const cred = g.credential;
  if (cred === null) return;
  const trailer = strOr(cred.trailer, "");
  const tval = trailerValue(c.body, trailer);
  // bash 的文案是 `${desc} commit 缺评审凭证`，而 YAML 的 message 已含 "commit"
  const bare = g.message.replace(/ commit 缺评审凭证$/, "");

  if (tval === "") {
    emitRule(g.level, g.id, `${bare} commit 缺评审凭证`, c.subject, strOr(g.raw.hint, ""));
    return;
  }

  // 🔴 accept 必须真读。2026-11-11 变异测试实测发现原先是硬编码 `if (tval === "pass") return;`，
  //    YAML 里 accept 写成什么都不影响行为 —— 那是「声明冒充判据」。切主后 YAML 是权威，
  //    这类字段必须真的控制判定，否则改 YAML 不生效、查问题会白查半天。
  const accepts = strList(cred.accept);
  if (accepts.includes(tval)) return; // 字面量型凭证（pass 等）

  // 剩下的取值必须被「路径型」凭证接收，否则属于不受支持的取值
  if (!accepts.includes("path")) {
    emitRule(
      g.level,
      g.id,
      strOr(g.raw.message_report_missing, `${trailer} 凭证取值不被接受`),
      tval,
      `${trailer}: 只接受 ${accepts.join(" / ")}`,
    );
    return;
  }

  const checks = checkMap(cred);

  if (checkOn(checks, "path_exists_anywhere")) {
    if (!pathExistsAnywhere(c.sha, tval, TOP)) {
      emitRule(
        g.level,
        g.id,
        strOr(g.raw.message_report_missing, `${trailer} 凭证指向的报告不存在`),
        tval,
        "Test: <路径> 须指向真实存在的用例文档（仓库内或任务目录内）；确无用例需求写 Test: pass",
      );
    }
    return;
  }

  if (!checkOn(checks, "path_exists_in_commit_tree")) return;

  if (!blobAtPath(c.sha, tval)) {
    emitRule(
      g.level,
      g.id,
      strOr(g.raw.message_report_missing, `${trailer} 凭证指向的报告不存在`),
      tval,
      "报告须随该 commit 落盘",
    );
    return;
  }
  if (checkOn(checks, "report_header_blocking_zero")) {
    const n = reportBlocking(c.sha, tval);
    if (n > 0) {
      emitRule(
        g.level,
        g.id,
        strOr(g.raw.message_blocking, `${bare}评审阻塞项未清零`),
        `${tval}（阻塞: ${n}）`,
        "报告头部 阻塞: N 且 N>0 不得放行",
      );
    }
  }
}

// ============================================================
// 9. 各门
// ============================================================

let SNAP: Snapshot;

/**
 * 当前是否在 commit-msg 阶段（commit 尚未生成）。
 *
 * 只影响两处判据的「参照物」，不影响判据本身：
 *   ① R10 的祖先校验：commit-msg 时新 commit 还不存在，能被参照的只有 HEAD，
 *      所以 `must_be_ancestor_of: commit^` 的 `commit` 换成 HEAD 而**不再加 `^`**
 *      （新 commit 的祖先链 == HEAD 的祖先链 + HEAD）。
 *   ② R11 的非 UI 分支：它要判断「报告文件是否在本 commit 的树里」，而此刻树还没生成，
 *      只能等 CI 判。UI 分支（只认 Design: pass）不受影响。
 */
let PRE_COMMIT = false;

function runR9(): void {
  const g = gate("R9");
  CUR_KEY = g.key;
  const newPages: string[] = [];
  let passport = 0;
  for (const f of SNAP.rangeFiles) {
    if (f.status.startsWith("A") && matchGlob("apps/*/pages/*", f.path)) newPages.push(f.path);
    if (matchGlob("*/prototype/*", f.path) || matchGlob("docs/ui/prototypes/*", f.path) || matchGlob("*/page-spec*.md", f.path)) {
      passport++;
    } else if (isSpecDoc(f.path)) passport++;
  }

  let ia = false;
  const iaFiles = git(["diff", "--name-only", "--no-renames", SNAP.range, "--", "app.json", "apps/*/app.json"]);
  if (iaFiles.status === 0 && iaFiles.out.trim() !== "") {
    const d = git(["diff", "-U0", "--no-color", SNAP.range, "--", "app.json", "apps/*/app.json"]);
    if (d.status === 0) {
      for (const line of d.out.split("\n")) {
        if (!(line.startsWith("+") || line.startsWith("-"))) continue;
        if (line.startsWith("+++") || line.startsWith("---")) continue;
        if (/"(pages|tabBar)"/.test(line)) {
          ia = true;
          break;
        }
      }
    }
  }

  if (newPages.length === 0 && !ia) return;
  if (passport > 0) return;

  const loc = newPages.length > 0 ? `新增 UI 页面 ${newPages.length} 个` : "app.json 信息架构(pages/tabBar)变化";
  emitRule(g.level, g.id, g.message, loc, strOr(g.raw.hint, ""));
}

function runR9b(): void {
  const g = gate("R9b");
  CUR_KEY = g.key;
  let passport = 0;
  const uiFiles: string[] = [];
  for (const f of SNAP.rangeFiles) {
    // ⚠️ passport 判定必须先于「新增文件 continue」——否则「先提原型再提 UI」的正规走法
    //    反而被判无同行原型，逼人用 Micro-exempt 后门（2026-10-11 实测误报）
    if (isPassportPath(f.path)) passport++;
    if (f.status.startsWith("A")) continue;
    if (isUiFile(f.path)) uiFiles.push(f.path);
  }
  if (uiFiles.length === 0) return;
  if (passport > 0) return;

  let lines = 0;
  const ns = git(["diff", "--numstat", "--no-renames", SNAP.range, "--", ...uiFiles]);
  if (ns.status === 0) {
    for (const line of ns.out.split("\n")) {
      if (line === "") continue;
      const parts = line.split("\t");
      if (parts.length < 3) continue;
      lines += (Number(parts[0]) || 0) + (Number(parts[1]) || 0);
    }
  }

  let struct = false;
  const d = git(["diff", "-U0", "--no-color", SNAP.range, "--", ...uiFiles]);
  if (d.status === 0) {
    for (const line of d.out.split("\n")) {
      if (!line.startsWith("+")) continue;
      if (/<(view|template|block)/.test(line)) {
        struct = true;
        break;
      }
    }
  }
  if (lines < R9B_LINES && !struct) return;

  // 豁免：R9b 在 bash 里是内联循环（不走 exempt_for_gate），文案后缀与后者略有不同 —— 保留
  for (const c of SNAP.commits) {
    if (!g.exempt) break; // 与 exemptForGate 同口径：门声明不接受豁免则整个跳过
    const st = exemptParse(c.body);
    if (st === null) continue;
    if (!exemptCovers(st, "R9b")) continue;
    const { uiN, totN } = countsOf(c);
    const q = exemptQuality(st.reason, uiN, totN);
    if (q.ok) return;
    if (c.ct < STRICT_FROM) {
      emitRule("warning", "R20", "豁免理由待改进（存量·未追溯，豁免仍生效）", c.subject, `${q.msg}；新提交起该理由将导致豁免失效`);
      return;
    }
    emitRule("warning", "R20", "豁免理由不达标（豁免未生效）", c.subject, `${q.msg}；请补充可审计的理由后重写 trailer`);
  }

  emitRule(g.level, g.id, g.message, `${uiFiles.length} 个文件 / ${lines} 行`, strOr(g.raw.hint, ""));
}

/** R10：UI commit 的 Proto 必须是祖先（sha 语义，与其它凭证门的「路径存在」不同） */
function runR10(): void {
  const g = gate("R10");
  CUR_KEY = g.key;
  for (const c of SNAP.commits) {
    if (!c.files.some((f) => isUiFile(f.path))) continue;
    if (exemptForGate(c, "R10", "")) continue;

    let sha = "";
    for (const line of c.body.split("\n")) {
      if (!/^Proto:[ \t]/.test(line)) continue;
      const m = /[0-9a-fA-F]{7,40}/.exec(line);
      if (m !== null) {
        sha = m[0];
        break;
      }
    }
    if (sha === "") {
      emitRule(g.level, g.id, g.message, c.subject, strOr(g.raw.hint, ""));
      continue;
    }
    // `must_be_ancestor_of: commit^` 里的 `commit` 是占位符，换成当前 commit 的 sha。
    // 2026-11-11 切主前这里是硬编码 `${c.sha}^`，YAML 的 must_be_ancestor_of 只是摆设。
    const ancSpec = g.credential === null ? "commit^" : strOr(checkMap(g.credential).get("must_be_ancestor_of") as YamlValue, "commit^");
    // commit-msg 阶段（PRE_COMMIT）没有新 commit，参照物是 HEAD 本身而不是 HEAD^：
    // 原型只要落在 HEAD 的祖先链上（含 HEAD）就算「已先落库」。这与旧 check-commit-msg.sh
    // 的 `merge-base --is-ancestor <sha> HEAD` 同义，也是本地与 CI 口径统一的那条线。
    const ancRef = PRE_COMMIT ? c.sha : ancSpec.replace("commit", c.sha);
    if (git(["merge-base", "--is-ancestor", sha, ancRef]).status !== 0) {
      emitRule(
        g.level,
        g.id,
        strOr(g.raw.message_ancestor, "UI commit 的 Proto 指向非祖先"),
        sha,
        strOr(g.raw.hint, ""),
      );
    }
  }
}

/** R11：两个分支（UI commit 只认 pass；spec commit 校验报告内容），只有 UI 分支可豁免 */
function runR11(): void {
  const g = gate("R11");
  CUR_KEY = g.key;
  for (const c of SNAP.commits) {
    const isui = c.files.some((f) => isUiFile(f.path));
    const dval = trailerValue(c.body, "Design");

    if (!isui) {
      // commit-msg 阶段还没有新 commit 的树，「报告是否落盘」无从判断（blobAtPath 读的是
      // HEAD 的树，会把本 commit 新增的报告判成不存在 → 稳定误报）。这一支交 CI 的 R11。
      if (PRE_COMMIT) continue;
      if (dval === "" || dval === "pass") continue;
      if (!blobAtPath(c.sha, dval)) {
        emitRule(
          g.level,
          g.id,
          strOr(g.raw.message_report_missing, "Design 凭证指向的报告不存在"),
          dval,
          "报告须落盘 docs/ui/reviews/*.md 并与原型/规格同 commit（§3.7）",
        );
        continue;
      }
      const n = reportBlocking(c.sha, dval);
      if (n > 0) {
        emitRule(
          g.level,
          g.id,
          strOr(g.raw.message_blocking, "设计评审阻塞项未清零"),
          `${dval}（阻塞: ${n}）`,
          "报告头部 阻塞: N 且 N>0 不得进入实现（§3.7）",
        );
      }
      continue;
    }

    if (exemptForGate(c, "R11", "，请按 §3.7 补可审计理由")) continue;
    if (dval === "") {
      emitRule(g.level, g.id, g.message, c.subject, strOr(g.raw.hint, ""));
      continue;
    }
    if (dval !== "pass") {
      emitRule(
        g.level,
        g.id,
        strOr(g.raw.message_non_pass, "UI commit 的 Design 凭证非 pass"),
        dval,
        "UI commit 须写 Design: pass；报告路径应挂在原型/规格 commit 上（§3.7）",
      );
    }
  }
}

/** R13/R14/R15/R17/R18：同一骨架，门的差异全在 gates.yaml */
function runCredentialGates(keys: string[]): void {
  const specs = keys.map((k) => gate(k));
  for (const c of SNAP.commits) {
    if (c.isMerge) continue; // bash: --no-merges
    for (const g of specs) {
      CUR_KEY = g.key;
      if (!commitTriggerHit(g, c, SNAP.range)) continue;
      if (exemptForGate(c, g.id, "，请按 §3.7 补可审计理由")) continue;
      credentialCheck(g, c);
    }
  }
}

function runR19(): void {
  const g = gate("R19");
  CUR_KEY = g.key;
  for (const c of SNAP.commits) {
    if (c.isMerge) continue;
    if (c.files.length !== 0) continue;
    emitRule(g.level, g.id, g.message, c.subject, strOr(g.raw.hint, ""));
  }
}

/** R12：两处应同源的路径比对 */
function runR12(): void {
  const g = gate("R12");
  CUR_KEY = g.key;
  const pair = asMapOrNull(g.trigger.compare_pair);
  if (pair === null) return;
  const src = strOr(pair.src, "");
  const dst = strOr(pair.dst, "");
  if (src === "" || !existsSync(src)) return;
  const excl = strList(g.trigger.exclude);
  const files: string[] = [];
  walk(src, files);
  const hint = (rel: string): string =>
    `建议：bash scripts/redline/apply-agent-kit.sh（第二跳一键镜像；单项亦可 cp "${src}/${rel}" "${dst}/${rel}"）`;
  for (const f of files) {
    const rel = f.slice(src.length + 1);
    if (excl.some((x) => rel.includes(x))) continue;
    if (!existsSync(join(dst, rel))) {
      emitRule(g.level, g.id, `${g.message}（目标缺失，未同步）`, rel, hint(rel));
    } else if (statSync(join(dst, rel)).isFile() && !readFileSync(f).equals(readFileSync(join(dst, rel)))) {
      emitRule(g.level, g.id, `${g.message}（内容漂移）`, rel, hint(rel));
    }
  }
}

/** find 的语义：readdir 原序 + 先序遍历（bash 用 find，顺序依赖文件系统，不排序） */
function walk(dir: string, out: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    const p = join(dir, name);
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) walk(p, out);
    else if (st.isFile()) out.push(p);
  }
}

// ============================================================
// 9.5 档位开关（level_switch）—— 声明在 gates.yaml，引擎只求值
// ============================================================

const LEVEL_SET: Level[] = ["error", "warning", "notice"];

/**
 * 求一条 finding 的级别。返回 "skip" 表示整道门本次不跑。
 *
 * 🔴 为什么必须有这个函数（#8602）：R11b 的四档声明在 gates.yaml 里躺了很久，
 *   而引擎只用了写死的 `level: warning` —— 于是 DESIGN_ANCHOR_MODE=strict 时
 *   bash 报 40 error、新引擎报 0 error + 40 warning：**门存在但不出声**。
 *   声明了却不求值，比不声明更坏，因为它看起来是被支持的。
 */
function switchLevel(g: GateSpec, mode: string, loc: string): Level | "skip" {
  const ls = asMap(g.raw.level_switch, `${g.key}: level_switch`);
  const values = asMap(ls.values, `${g.key}: level_switch.values`);
  const m = asMap(values[mode], `${g.key}: level_switch.values.${mode}`);
  if (strOr(m.action, "") === "skip") return "skip";
  const raw = strOr(m.level, "");
  if (raw === "" || !LEVEL_SET.includes(raw as Level)) {
    throw new Error(`${g.key}: level_switch.values.${mode}.level 非法（"${raw}"；合法值 ${LEVEL_SET.join("/")}）`);
  }
  let level = raw as Level;
  const scopeEnv = strOr(m.scope_env, "");
  if (scopeEnv === "") return level;
  // scoped：loc 形如 "<app> · <key>"，取首个空格前作为 app 名（与 bash 的 ${loc%% *} 同口径）
  const scopeRaw = process.env[scopeEnv] ?? "";
  if (scopeRaw === "") return level;
  const app = loc.split(" ")[0];
  if (`,${scopeRaw},`.includes(`,${app},`)) {
    const esc = strOr(m.scope_escalate, "");
    if (!LEVEL_SET.includes(esc as Level)) {
      throw new Error(`${g.key}: level_switch.values.${mode}.scope_escalate 非法（"${esc}"）`);
    }
    level = esc as Level;
  }
  return level;
}

/** 读档位：默认值与非法值都在这里判死，不留给"运行时悄悄降级" */
function readSwitch(g: GateSpec): { mode: string; skipScanModes: string[] } {
  const ls = asMap(g.raw.level_switch, `${g.key}: level_switch`);
  const env = asStr(ls.env, `${g.key}: level_switch.env`);
  const values = asMap(ls.values, `${g.key}: level_switch.values`);
  const dflt = strOr(ls.default, "");
  const legal = Object.keys(values);
  if (dflt === "" || !legal.includes(dflt)) {
    throw new Error(`${g.key}: level_switch.default 必须是 values 的键之一（当前 "${dflt}"，合法值 ${legal.join("/")}）`);
  }
  const mode = process.env[env] ?? dflt;
  if (!legal.includes(mode)) {
    process.stderr.write(
      `✗ ${env} 未知档位：${mode}（合法值 ${legal.join(" | ")}，见 scripts/redline/gates.yaml ${g.id} level_switch）\n`,
    );
    process.exit(2);
  }
  return { mode, skipScanModes: strList(ls.skip_scan_modes) };
}

/** R11b / R16：判定在 python 辅助脚本里，引擎只按同一口径翻译结果 */
function runDelegated(key: string, args: string[], levels: string[], scanMode: string): void {
  const g = gate(key);
  CUR_KEY = g.key;
  // 档位是"整道门"级别的：skip → 连 python 都不用跑（bash 同样先 return，保持一致）
  let mode = "";
  if (g.raw.level_switch !== undefined && g.raw.level_switch !== null) {
    const sw = readSwitch(g);
    if (sw.skipScanModes.includes(scanMode)) return;
    if (switchLevel(g, sw.mode, "") === "skip") return;
    mode = sw.mode;
  }
  const rel = strOr(g.trigger.delegate, "");
  const py = join(TOP, rel);
  if (rel === "" || !existsSync(py)) return;
  const r = spawnSync("python3", [py, ...args], { cwd: TOP, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0 || (r.stdout ?? "") === "") return;
  const tagged = strOr(g.raw.delegate_render, "detail") === "message_tag";
  for (const line of (r.stdout ?? "").split("\n")) {
    if (line === "") continue;
    const parts = line.split("\t");
    if (parts.length < 4) continue;
    const [lvl, rule, loc, msg] = parts;
    if (!levels.includes(lvl)) continue;
    const level: Level | "skip" = mode === "" ? g.level : switchLevel(g, mode, loc);
    if (level === "skip") continue;
    if (tagged) emitRule(level, rule === "" ? g.id : rule, `${g.message}（${lvl}）`, loc, msg);
    else emitRule(level, rule === "" ? g.id : rule, msg, loc, strOr(g.raw.hint, ""));
  }
}

// ============================================================
// 10. 模式
// ============================================================

function readLines(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const lines = text.split("\n");
  // bash `while read || [ -n "$content" ]`：末尾有换行时最后一行是空串，要丢掉
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function scanOneFile(file: string): void {
  let st;
  try {
    st = statSync(file);
  } catch {
    process.stderr.write(`跳过(不存在): ${file}\n`);
    return;
  }
  if (!st.isFile()) {
    process.stderr.write(`跳过(不存在): ${file}\n`);
    return;
  }
  fileGatesFor(file);
  if (!scopeMatch("code_file", file)) return;
  const lines = readLines(file);
  for (let i = 0; i < lines.length; i++) lineGatesFor(file, lines[i], String(i + 1));
}

function scanDiffRange(range: string): void {
  SNAP = buildSnapshot(range);

  // 逐门计时（SCAN_PROFILE=1 时才有开销）。
  // 为什么要有「本段」而不只给总耗时：只有累计值时要人做减法才知道哪道门贵 ——
  // 2026-10-30 bash 版实测靠相邻两行相减才发现 R11 单门吃掉 248s（占 commit 门 35%）。
  // gate.ts 比 bash 快一个数量级，整数秒会全是 0，故精度取 0.001s。
  prof("R9", () => runR9());
  prof("R9b", () => runR9b());
  prof("R10", () => runR10());
  prof("R11", () => runR11());
  const scanMode = range === "--cached" ? "cached" : "diff";
  // R11b 档位/是否在 cached 下跳过，全部由 gates.yaml 的 level_switch 决定，这里不再写死
  prof("R11b", () => runDelegated("R11b", ["anchors", range], ["MISSING", "EXTRA"], scanMode));
  prof("R13+R14", () => runCredentialGates(["R13", "R14"]));
  prof("R15", () => runCredentialGates(["R15"]));
  prof("R17", () => runCredentialGates(["R17"]));
  prof("R18", () => runCredentialGates(["R18"]));
  // R23 测试范围决策：命中共享面须交代全量/抽样（判据源 研发流程SOP.md §7）
  prof("R23", () => runCredentialGates(["R23"]));
  prof("R19", () => runR19());
  prof("R12", () => runR12());
  prof("R16", () => runDelegated("R16", [], ["MISSING", "EXTRA", "LOOSE"], scanMode));

  if (legacyCount > 0) {
    const g = gate("R21");
    emitRule("notice", g.id, g.message.replace("{count}", String(legacyCount)), "", strOr(g.raw.hint, ""));
  }

  // ---- 行级：只扫新增行 ----
  const d = git([
    "diff",
    "--no-color",
    "--unified=0",
    range,
    "--",
    "*.ts",
    "*.tsx",
    "*.vue",
    "*.js",
    "*.jsx",
    "*.mjs",
    "*.cjs",
  ]);
  if (d.status !== 0 || d.out === "") return;

  // 按文件分组，保持 diff 中的出现顺序；同一文件内保持行序
  const groups: { file: string; lines: string[] }[] = [];
  let cur: { file: string; lines: string[] } | null = null;
  for (const raw of d.out.split("\n")) {
    if (raw.startsWith("+++ b/")) {
      cur = { file: raw.slice(6), lines: [] };
      groups.push(cur);
      continue;
    }
    if (raw.startsWith("+++")) {
      cur = null;
      continue;
    }
    if (raw.startsWith("@@")) continue;
    if (raw.startsWith("+") && cur !== null) {
      const content = raw.slice(1);
      if (content !== "") cur.lines.push(content);
    }
  }
  for (const grp of groups) {
    if (grp.lines.length === 0) continue;
    fileGatesFor(grp.file);
    for (const content of grp.lines) lineGatesFor(grp.file, content, "");
  }
}

/**
 * commit-msg 阶段：staged 改动 + 未落库的 message，跑 gates.yaml 里声明的那几道门。
 *
 * 返回 "" = 正常执行；非空 = 配置错误（调用方按 exit 2 处理，绝不静默放行）。
 *
 * 🔴 为什么门清单放 YAML 而不是写死 R10/R11：
 *   写死就等于「哪几道门能在 commit-msg 阶段判」这条规则又回到代码里，
 *   而它恰恰是一条判据。放 YAML 后，加门的人必须先想清楚「它能不能在 commit 前判」。
 *   同时这里对未实现的门**报错而不是跳过** —— 声明了却没接线，是最不该静默的那类事。
 */
function scanCommitMsg(msgFile: string, isMerge: boolean): string {
  const ids = SPEC.localCommitMsg;
  if (ids.length === 0) return "gates.yaml 缺 local_commit_msg.gates —— commit-msg 阶段会静默放行一切";
  for (const id of ids) {
    if (SPEC.byKey.get(id) === undefined) return `local_commit_msg.gates 引用了不存在的门 ${id}`;
  }

  PRE_COMMIT = true;
  SNAP = buildStagedSnapshot(msgFile, isMerge);
  if (isMerge) return ""; // 合并提交无「本次改动」可判，见 buildStagedSnapshot 注释

  for (const id of ids) {
    switch (id) {
      case "R10":
        prof("R10", () => runR10());
        break;
      case "R11":
        prof("R11", () => runR11());
        break;
      default:
        return `local_commit_msg.gates 里的 ${id} 尚未在 gate.ts 接线（目前只支持 R10/R11）`;
    }
  }
  return "";
}

function scanTree(dir: string): void {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    process.stderr.write(`目录不存在: ${dir}\n`);
    return;
  }
  const all: string[] = [];
  walk(dir, all);
  const exts = [".ts", ".tsx", ".vue", ".js", ".jsx", ".mjs", ".cjs"];
  for (const p of all) {
    const rel = p.startsWith("./") ? p.slice(2) : p;
    if (/^(\.git|node_modules)\//.test(rel) || /\/node_modules\//.test(rel)) continue;
    if (/\/(dist|build|coverage)\//.test(rel)) continue;
    if (rel.startsWith("public/static/modules/")) continue;
    if (!exts.some((e) => rel.endsWith(e))) continue;
    scanOneFile(rel);
  }
}

// ============================================================
// 11. 入口
// ============================================================

function main(argv: string[]): number {
  let mode = "";
  const modeArgs: string[] = [];
  let maxCommits = process.env.SCAN_MAX_COMMITS ?? "300";
  let obsJson = false;
  /** 供 --obs-json 标注数据口径；非 diff/cached 模式留空 */
  let scannedRange = "";

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--strict") strict = true;
    else if (a === "--no-color") color = false;
    else if (a === "--obs-json") obsJson = true;
    else if (a === "--max-commits") maxCommits = argv[++i] ?? "";
    else if (a === "-h" || a === "--help") {
      process.stdout.write(
        [
          "用法: gate.ts [--strict] [--no-color] [--max-commits N] [--obs-json] <cached|diff <range>|files <path...>|tree [dir]|commit-msg <msgfile> [merge]>",
          "  --obs-json  按门条目输出 JSON 计数（供采集脚本消费），不打印人类可读报告",
          "",
        ].join("\n"),
      );
      return 0;
    } else if (a.startsWith("--")) {
      process.stderr.write(`未知选项: ${a}\n`);
      return 2;
    } else if (mode === "") mode = a;
    else modeArgs.push(a);
  }

  if (!/^[0-9]+$/.test(maxCommits)) {
    process.stderr.write(`✗ --max-commits 需要非负整数（收到: '${maxCommits}'）；0 = 不限制\n`);
    return 2;
  }

  try {
    loadSpec();
  } catch (e) {
    if (e instanceof YamlError) {
      process.stderr.write(`✗ gates.yaml 解析失败: ${e.message}\n`);
      return 2;
    }
    throw e;
  }
  emptiesCache = loadEmpties();
  kwCache = loadRootcauseKeywords();

  switch (mode) {
    case "cached":
      scannedRange = "--cached";
      scanDiffRange("--cached");
      break;
    case "diff": {
      if (modeArgs.length < 1) {
        process.stderr.write("用法: gate.ts diff <range>（如 origin/master...HEAD）\n");
        return 2;
      }
      const range = modeArgs[0];
      scannedRange = range;
      const left = range.includes("..") ? range.slice(0, range.indexOf("..")) : range;
      if (spawnSync("git", ["rev-parse", "--verify", "--quiet", left], { encoding: "utf8" }).status !== 0) {
        process.stderr.write(
          [
            `✗ 扫描范围左侧 ref 不可解析: ${range}`,
            "  常见原因：① shallow clone 深度不足（worktree 未 fetch 到该 ref 的历史）② ref 拼写错误",
            "  处理：git fetch --unshallow 或 git fetch --depth=<N> origin '+refs/heads/*:refs/remotes/origin/*'",
            `        验证：git rev-parse --verify --quiet '${left}'`,
          ].join("\n") + "\n",
        );
        return 2;
      }
      const cnt = spawnSync("git", ["rev-list", "--count", range], { encoding: "utf8" });
      const n = Number((cnt.stdout ?? "").trim());
      if (cnt.status !== 0 || Number.isNaN(n)) {
        process.stderr.write(`✗ 无法枚举扫描范围（git rev-list 失败）: ${range}\n`);
        return 2;
      }
      if (n === 0) {
        process.stderr.write(`✗ 扫描范围为 0 个 commit，拒绝静默通过: ${range}\n`);
        return 2;
      }
      if (maxCommits !== "0" && n > Number(maxCommits)) {
        process.stderr.write(
          [
            `✗ 扫描范围过大：${n} 个 commit（上限 ${maxCommits}）`,
            "  处理（任选其一）：",
            "    1) 缩到本次改动（推荐）：MB=$(git merge-base origin/master HEAD); gate.ts diff \"$MB..HEAD\"",
            `    2) 只这一次放行：gate.ts diff '${range}' --max-commits 0`,
            "    3) 全量后台跑：SCAN_PROFILE=1 SCAN_MAX_COMMITS=0 gate.ts diff '<range>' > /tmp/g.out 2> /tmp/g.err &",
          ].join("\n") + "\n",
        );
        return 2;
      }
      process.stderr.write(`扫描范围: ${range}（${n} 个 commit）\n`);
      scanDiffRange(range);
      break;
    }
    case "files": {
      if (modeArgs.length < 1) {
        process.stderr.write("用法: gate.ts files <path...>\n");
        return 2;
      }
      for (const f of modeArgs) scanOneFile(f);
      break;
    }
    case "tree":
      scanTree(modeArgs[0] ?? ".");
      break;
    case "commit-msg": {
      // .githooks/commit-msg 的入口：$1 = message 文件，$2 = "merge"（合并提交）
      if (modeArgs.length < 1) {
        process.stderr.write("用法: gate.ts commit-msg <msgfile> [merge]\n");
        return 2;
      }
      const err = scanCommitMsg(modeArgs[0], modeArgs[1] === "merge");
      if (err !== "") {
        process.stderr.write(`✗ ${err}\n`);
        return 2;
      }
      break;
    }
    default:
      process.stderr.write("用法: gate.ts <cached|diff <range>|files <path...>|tree [dir]|commit-msg <msgfile>>\n");
      return 2;
  }

  // --obs-json：只出结构化计数，不打印人类可读报告。
  // 仍然走完整引擎（判定逻辑一分不减），否则采集到的数就不是「门禁真会报几条」。
  if (obsJson) {
    process.stdout.write(buildObs(scannedRange) + "\n");
    return exitCode();
  }

  const code = render();
  // SCAN_PROFILE=1 时把耗时打到 stderr（stdout 是判定契约，不能被诊断信息污染）。
  // 两列：`本段` 定位成本、`累计` 看整体 —— 与 legacy bash 的格式同义，
  // 唯一差别是精度到 0.001s（gate.ts 太快，整数秒全为 0，看不出东西）。
  if (process.env.SCAN_PROFILE === "1") {
    let cum = 0;
    for (const p of profTimings) {
      cum += p.ms;
      process.stderr.write(
        `[prof] ${p.label.padEnd(10)} 本段 +${(p.ms / 1000).toFixed(3)}s / 累计 ${(cum / 1000).toFixed(3)}s\n`,
      );
    }
    // git 子进程数是本次重构的核心指标：bash 的成本 = 门数 × commit 数 × 每门 2~6 次，
    // gate.ts 应该只与「范围大小」弱相关。这条留着用来防止后续改动把快照退回逐门遍历。
    process.stderr.write(`[prof] git 子进程 ${gitCalls} 次（范围内 commit 数见上一行）\n`);
  }
  return code;
}

function loadEmpties(): string[] {
  const raw = readFileSync(join(HERE, "gates.yaml"), "utf8");
  const doc = asMap(parseYaml(raw, "gates.yaml"), "顶层");
  const q = asMap(asMap(doc.exemption, "exemption").quality, "exemption.quality");
  return strList(q.empty_values);
}

function loadRootcauseKeywords(): string[] {
  const raw = readFileSync(join(HERE, "gates.yaml"), "utf8");
  const doc = asMap(parseYaml(raw, "gates.yaml"), "顶层");
  const q = asMap(asMap(doc.exemption, "exemption").quality, "exemption.quality");
  return strList(asMap(q.batch, "exemption.quality.batch").rootcause_keywords);
}

process.exit(main(process.argv.slice(2)));
