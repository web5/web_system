/**
 * 首页模块注册表（M1a）—— 七张卡片的唯一声明处。
 *
 * 口径（spec fangcun-home-modules）：模块是「一类任务」的入口，不是页面。
 *   - `entry: 'workspace'` → 点卡进入现有工作台（写作/工作/投资先用这条）；
 *   - `entry: 'coming'`    → 卡可见但标「即将上线」，不假装能用（B6：不得用假数据充数）。
 * `spaceDir` 用于卡片上的「我空间里 N 篇」摘要，路径相对方寸空间根。
 */
export type ModuleId = 'news' | 'calendar' | 'music' | 'video' | 'work' | 'writing' | 'invest';

export type ModuleEntry = 'workspace' | 'coming';

export interface ModuleDef {
  id: ModuleId;
  name: string;
  /** 一句话说清「这个模块帮我干什么」 */
  tagline: string;
  /** 单字/符号图标（不引图标依赖，先用字符） */
  glyph: string;
  /** 空间内对应目录（相对空间根）；用于文件数与最近文件 */
  spaceDir: string;
  entry: ModuleEntry;
  /** 键盘直达（1-7） */
  key: string;
}

export const MODULES: ModuleDef[] = [
  {
    id: 'news',
    name: '资讯',
    tagline: '与我的关注相关的今日要闻',
    glyph: '讯',
    spaceDir: '40-阅读与娱乐',
    entry: 'coming',
    key: '1',
  },
  {
    id: 'calendar',
    name: '日历',
    tagline: '财报日、解禁、宏观数据与我的待办',
    glyph: '历',
    spaceDir: '00-中枢',
    entry: 'coming',
    key: '2',
  },
  {
    id: 'music',
    name: '音乐',
    tagline: '写作时的背景声',
    glyph: '乐',
    spaceDir: '40-阅读与娱乐',
    entry: 'coming',
    key: '3',
  },
  {
    id: 'video',
    name: '视频',
    tagline: '投研与学习视频',
    glyph: '影',
    spaceDir: '40-阅读与娱乐',
    entry: 'coming',
    key: '4',
  },
  {
    id: 'work',
    name: '工作',
    tagline: '企业微信 / 飞书 / 会议，加上待办与文件',
    glyph: '工',
    spaceDir: '10-工作与办公',
    entry: 'workspace',
    key: '5',
  },
  {
    id: 'writing',
    name: '写作',
    tagline: '从材料到成稿，AI 逐处改',
    glyph: '写',
    spaceDir: '30-创作与产物',
    entry: 'workspace',
    key: '6',
  },
  {
    id: 'invest',
    name: '投资',
    tagline: '自选股的行情、资金、公告与研报',
    glyph: '投',
    spaceDir: '20-知识资产',
    entry: 'workspace',
    key: '7',
  },
];

export interface ModuleStat {
  count: number;
  /** 最近更新的文件名（不含目录），最多 2 个 */
  recent: string[];
}

export function moduleById(id: string): ModuleDef | undefined {
  return MODULES.find((m) => m.id === id);
}

/** 路径是否落在某模块目录内（按路径段比较，避免 `/a/bc` 命中 `/a/b`） */
export function isUnder(pathValue: string, dir: string): boolean {
  if (!dir) return false;
  return pathValue === dir || pathValue.startsWith(`${dir}/`);
}
