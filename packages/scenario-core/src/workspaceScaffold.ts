// 方寸空间初始化清单（纯 TS）—— 「有哪些目录/文件、用途、AI 权限、各语言叫什么」的单一真源。
//
// 依据：`20-方寸空间目录与初始化-设计v0.3`（已冻结）。
// 🔴 目录名**不硬编码**：按 key 定义，按语言解析；运行时用 key（home/work/knowledge/creations/leisure），
//    实际路径从 `.fangcun/workspace.json.paths` 读。否则切语言或改名必坏。
// 🔴 机器契约文件固定英文（`.fangcun/workspace.json` 等），不随语言变。

export type WorkspaceLocale = 'zh-CN' | 'en-US';

export type AiAccess = 'none' | 'read' | 'propose-write' | 'write';

export type ScaffoldKey =
  | 'home'
  | 'inbox'
  | 'memory'
  | 'homeReadme'
  | 'work'
  | 'workReadme'
  | 'knowledge'
  | 'templates'
  | 'articleTemplate'
  | 'knowledgeReadme'
  | 'creations'
  | 'leisure'
  | 'leisureReadme';

export interface ScaffoldEntry {
  key: ScaffoldKey;
  kind: 'dir' | 'file';
  /** 相对空间根（按语言解析后的真实路径） */
  path: string;
  /** 人读用途（初始化页与使用说明共用） */
  purpose: string;
  ai: AiAccess;
  userEditable: boolean;
  content?: string;
}

export interface LocalePack {
  locale: WorkspaceLocale;
  /** 空间根目录名（en：Fangcun Space） */
  spaceRoot: string;
  paths: Record<ScaffoldKey, string>;
  purposes: Record<ScaffoldKey, string>;
  /** 说明文档文件名（en：README.md） */
  readmeName: string;
  labels: {
    spaceTitle: string;
    intro: string;
    aiRead: string;
    aiWrite: string;
    aiNone: string;
    aiPropose: string;
    human: string;
    tablePath: string;
    tablePurpose: string;
    templateNote: string;
    languageNote: string;
  };
}

export const SCAFFOLD_VERSION = 1;

/** 机器契约路径：跨语言固定英文（程序据此定位，不参与本地化） */
export const REQUIRED_ENGLISH_PATHS = ['.fangcun/workspace.json', '.fangcun/scaffold.json'] as const;

const MEMORY_TEMPLATE_ZH = `# 长期记忆

> 这里是场景舱的长期记忆账本：**AI 只能提议，你确认后才写入**。删掉一行就等于让它忘记。

| 编号 | 类型 | 事实/偏好/决策 | 来源 | 置信度 | 确认日期 |
|---|---|---|---|---|---|
| M1 | 偏好 | 例：写文章先给结论，再给证据 | 对话 | 高 | — |

> 规则：数字类事实不写进记忆（它们会过期，应该每次重新取证）。
`;

const MEMORY_TEMPLATE_EN = `# Long-term memory

> This is the memory ledger: **the AI can only propose; nothing is written until you confirm.**
> Delete a row to make it forget.

| ID | Type | Fact / preference / decision | Source | Confidence | Confirmed |
|---|---|---|---|---|---|
| M1 | preference | e.g. lead with the conclusion, then evidence | chat | high | — |

> Numbers do not belong here — they expire and should be fetched each time.
`;

const ARTICLE_TEMPLATE_ZH = `# 标题

> 一句话结论：

## 一、结论

## 二、证据

## 三、逻辑：假设 → 证据 → 反证 → 失效条件

## 四、风险提示

## 五、引用与数据来源

---

> 本文为研究记录，不构成投资建议。
`;

const ARTICLE_TEMPLATE_EN = `# Title

> One-line conclusion:

## 1. Conclusion

## 2. Evidence

## 3. Logic: hypothesis → evidence → counter-evidence → invalidation

## 4. Risks

## 5. References and data sources

---

> Research notes only. Not investment advice.
`;

const PACKS: Record<WorkspaceLocale, LocalePack> = {
  'zh-CN': {
    locale: 'zh-CN',
    spaceRoot: '方寸空间',
    readmeName: '使用说明.md',
    paths: {
      home: '00-中枢',
      inbox: '00-中枢/收件箱',
      memory: '00-中枢/记忆.md',
      homeReadme: '00-中枢/说明.md',
      work: '10-工作与办公',
      workReadme: '10-工作与办公/说明.md',
      knowledge: '20-知识资产',
      templates: '20-知识资产/模板与规范',
      articleTemplate: '20-知识资产/模板与规范/投研文章模板.md',
      knowledgeReadme: '20-知识资产/说明.md',
      creations: '30-创作与产物',
      leisure: '40-阅读与娱乐',
      leisureReadme: '40-阅读与娱乐/说明.md',
    },
    purposes: {
      home: '入口：收件箱、记忆与日常',
      inbox: '待处理的资料，丢进来即可；AI 只读，不改不删',
      memory: '长期记忆账本：AI 提议，你确认后写入',
      homeReadme: '这一层是做什么的',
      work: '文档、表格、项目、会议记录',
      workReadme: '办公资料的约定（模板去哪找、命名习惯）',
      knowledge: '笔记、资料、模板与规范',
      templates: '可复用的模板与规范；AI 只读',
      articleTemplate: '投研/公众号文章模板',
      knowledgeReadme: '知识资产的约定：按分类建目录，每类可放 `_规范.md`',
      creations: '文章与创作产物；AI 可直接写（可撤销）',
      leisure: '资讯、视频、音乐等日常内容',
      leisureReadme: '娱乐内容的约定（后续能力接入）',
    },
    labels: {
      spaceTitle: '方寸空间',
      intro:
        '这是你的数字世界入口。场景舱会在这个空间里读写文件、建索引；每个目录的用途与 AI 权限见下表。',
      aiRead: '读',
      aiWrite: '写',
      aiNone: '—',
      aiPropose: '提议→确认',
      human: '人可改',
      tablePath: '路径',
      tablePurpose: '用途',
      templateNote: '模板放在 `20-知识资产/模板与规范/`；某个项目自己的模板放该项目的 `_模板/`。',
      languageNote: '目录名按首次安装时选择的语言生成；之后切换界面语言不会改目录名。',
    },
  },
  'en-US': {
    locale: 'en-US',
    spaceRoot: 'Fangcun Space',
    readmeName: 'README.md',
    paths: {
      home: '00-Hub',
      inbox: '00-Hub/Inbox',
      memory: '00-Hub/Memory.md',
      homeReadme: '00-Hub/README.md',
      work: '10-Work',
      workReadme: '10-Work/README.md',
      knowledge: '20-Knowledge',
      templates: '20-Knowledge/Templates',
      articleTemplate: '20-Knowledge/Templates/Research Article.md',
      knowledgeReadme: '20-Knowledge/README.md',
      creations: '30-Creations',
      leisure: '40-Leisure',
      leisureReadme: '40-Leisure/README.md',
    },
    purposes: {
      home: 'Entry: inbox, memory and daily',
      inbox: 'Files waiting to be processed; AI can read, never modify',
      memory: 'Long-term memory ledger: AI proposes, you confirm',
      homeReadme: 'What this folder is for',
      work: 'Documents, spreadsheets, projects, meeting notes',
      workReadme: 'Office conventions (templates, naming)',
      knowledge: 'Notes, references, templates and standards',
      templates: 'Reusable templates and standards; AI read-only',
      articleTemplate: 'Research / article template',
      knowledgeReadme: 'How to organize knowledge: one folder per category, optional `_spec.md`',
      creations: 'Articles and creations; AI can write directly (undoable)',
      leisure: 'News, video, music',
      leisureReadme: 'Conventions for leisure content (capabilities later)',
    },
    labels: {
      spaceTitle: 'Fangcun Space',
      intro:
        'This is the entry to your digital world. Fangcun reads and writes inside this space and builds an index here. See the table for what each folder is for and what the AI may do.',
      aiRead: 'Read',
      aiWrite: 'Write',
      aiNone: '—',
      aiPropose: 'Propose',
      human: 'Editable',
      tablePath: 'Path',
      tablePurpose: 'Purpose',
      templateNote: 'Templates live in `20-Knowledge/Templates/`; a project can keep its own in `_templates/`.',
      languageNote: 'Folder names follow the language chosen at install; switching UI language does not rename them.',
    },
  },
};

export function normalizeLocale(input: unknown): WorkspaceLocale {
  const raw = String(input ?? '').toLowerCase();
  if (raw.startsWith('en')) return 'en-US';
  return 'zh-CN';
}

export function localePack(locale: WorkspaceLocale): LocalePack {
  return PACKS[locale] ?? PACKS['zh-CN'];
}

const ENTRY_META: Array<{ key: ScaffoldKey; kind: 'dir' | 'file'; ai: AiAccess; content?: (l: WorkspaceLocale) => string }> = [
  { key: 'home', kind: 'dir', ai: 'read' },
  { key: 'inbox', kind: 'dir', ai: 'read' },
  { key: 'memory', kind: 'file', ai: 'propose-write', content: (l) => (l === 'en-US' ? MEMORY_TEMPLATE_EN : MEMORY_TEMPLATE_ZH) },
  { key: 'homeReadme', kind: 'file', ai: 'read', content: (l) => (l === 'en-US' ? '# Hub\n\nInbox and memory live here.\n' : '# 中枢\n\n收件箱与记忆都在这一层。\n') },
  { key: 'work', kind: 'dir', ai: 'propose-write' },
  { key: 'workReadme', kind: 'file', ai: 'read', content: (l) => (l === 'en-US' ? '# Work\n\nDocuments, sheets, projects.\n' : '# 工作与办公\n\n文档、表格、项目都在这里。\n') },
  { key: 'knowledge', kind: 'dir', ai: 'propose-write' },
  { key: 'templates', kind: 'dir', ai: 'read' },
  { key: 'articleTemplate', kind: 'file', ai: 'read', content: (l) => (l === 'en-US' ? ARTICLE_TEMPLATE_EN : ARTICLE_TEMPLATE_ZH) },
  { key: 'knowledgeReadme', kind: 'file', ai: 'read', content: (l) => (l === 'en-US' ? '# Knowledge\n\nOne folder per category; optional `_spec.md`.\n' : '# 知识资产\n\n按分类建目录；每类可放 `_规范.md`。\n') },
  { key: 'creations', kind: 'dir', ai: 'write' },
  { key: 'leisure', kind: 'dir', ai: 'read' },
  { key: 'leisureReadme', kind: 'file', ai: 'read', content: (l) => (l === 'en-US' ? '# Leisure\n\nNews, video, music.\n' : '# 阅读与娱乐\n\n资讯、视频、音乐。\n') },
];

/** 按语言解析出完整清单（顺序即创建/展示顺序） */
export function resolveScaffold(locale: WorkspaceLocale): ScaffoldEntry[] {
  const pack = localePack(locale);
  return ENTRY_META.map((meta) => ({
    key: meta.key,
    kind: meta.kind,
    path: pack.paths[meta.key],
    purpose: pack.purposes[meta.key],
    ai: meta.ai,
    userEditable: true,
    ...(meta.content ? { content: meta.content(locale) } : {}),
  }));
}

const AI_LABEL_ZH: Record<AiAccess, string> = {
  none: '—',
  read: '可读',
  'propose-write': '提议→确认',
  write: '可直接写',
};
const AI_LABEL_EN: Record<AiAccess, string> = {
  none: '—',
  read: 'read',
  'propose-write': 'propose',
  write: 'write',
};

/** 生成 `使用说明.md`（与初始化页权限表同源） */
export function renderReadme(locale: WorkspaceLocale, spaceName: string): string {
  const pack = localePack(locale);
  const entries = resolveScaffold(locale);
  const ai = locale === 'en-US' ? AI_LABEL_EN : AI_LABEL_ZH;
  const head = `# ${pack.labels.spaceTitle} · ${spaceName}\n\n${pack.labels.intro}\n\n`;
  const tableHead = `| ${pack.labels.tablePath} | ${pack.labels.tablePurpose} | AI ${pack.labels.aiRead} | AI ${pack.labels.aiWrite} | ${pack.labels.human} |\n|---|---|---|---|---|\n`;
  const rows = entries
    .map((e) => {
      const write = e.ai === 'read' || e.ai === 'none' ? pack.labels.aiNone : ai[e.ai];
      const read = e.ai === 'none' ? pack.labels.aiNone : pack.labels.aiRead;
      return `| \`${e.path}\` | ${e.purpose} | ${read} | ${write} | ${e.userEditable ? '✓' : '—'} |`;
    })
    .join('\n');
  const tail = `\n${pack.labels.templateNote}\n\n${pack.labels.languageNote}\n\n---\n\n${REQUIRED_ENGLISH_PATHS.map((p) => `\`${p}\``).join(' · ')}\n`;
  return `${head}${tableHead}${rows}\n${tail}`;
}
