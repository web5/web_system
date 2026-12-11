# 设计方案 · fangcun-home-modules

> 状态：已评审确认 ｜ 2026-12-11
> 上游：[`requirements.md`](./requirements.md)（需求与验收判据的单一事实源，本文件不复述）

## 0. 结论先行

用**一张配置表 + 三个组件**做 7 个模块，不给每个模块写一套页面：`registry.ts` 声明模块元数据与数据源，`HomeModules.vue` 负责布局与排序，`ModuleCard.vue` 负责骨架/内容/降级三态。推荐请求走主进程（`recommend:list`），渲染层不直连网络。

## 1. 方案对比

| 方案 | 做法 | 代价 | 结论 |
|---|---|---|---|
| A 配置表 + 通用卡 | `registry` 声明式，卡片组件统一三态 | 单模块无法自由布局 | **选**：V1 七个模块形态一致，收益远大于灵活度 |
| B 每模块一个页面 | 7 个 view | 7 套加载/降级/空态要各写一遍，必漂移 | 不选 |
| C 直接复用现有侧栏 + 加图标 | 改动最小 | 回答不了「能干什么」，等于没做 | 不选 |

## 2. 数据与接口

```ts
// renderer/src/modules/registry.ts
export interface ModuleDef {
  id: 'news' | 'calendar' | 'music' | 'video' | 'work' | 'writing' | 'invest';
  name: string;                 // 「资讯」
  icon: string;                 // 内联 svg 名
  depth: 'deep' | 'shallow';    // deep 有点进后的内页
  spaceDir?: string;            // 空间内对应目录（用于 FR-4 摘要与兜底）
  recommend: 'platform' | 'local' | 'none';
}
```

```ts
// main
handle('recommend:list', { moduleId }) -> {
  source: 'platform' | 'local' | 'fallback';
  items: Array<{ id: string; title: string; summary?: string; url?: string; at?: string }>;
  degraded?: string;            // 降级原因（给 UI 一行小字，不弹窗）
}
handle('modules:usage', () -> Array<{ moduleId: string; count: number; lastAt: string }>)  // FR-6
```

空间摘要复用现有索引：`SELECT COUNT(*) FROM files WHERE path LIKE '<spaceDir>%'`（含近 7 天 mtime 过滤）。

## 3. 关键流程

1. 首页挂载 → `modules:usage`（快，决定排序）→ 立即渲染 7 卡骨架。
2. 并行 `recommend:list`（每卡一个，2s 超时）→ 到了填充，失败走 `fallback`（本地文件）。
3. 点卡 → `router.push('/m/<id>')`；`shallow` 模块只展开卡内列表 + 外链。
4. 登录成功 → 广播 `account:changed` → 各卡重发一次推荐（标 `personalized: true`）。
5. 首页每次进入记一次 `module_usage`（埋点，供 FR-6）。

## 4. 分期与任务拆解

| 阶段 | 内容 | 完成判据 |
|---|---|---|
| P1 | registry + 7 卡静态渲染 + 排序 + 键盘 1–7 | 7 卡可见、顺序正确、无网络可用 |
| P2 | `recommend:list`（local 源）+ 骨架/降级三态 | 断网 2s 内降级为本地文件，无弹窗 |
| P3 | 空间摘要 + 登录引导 + 聪明度卡位 | 摘要数字与索引一致；未登录全功能可用 |

## 5. 验证判据

| 编号 | 判据 | 验证方式 |
|---|---|---|
| V1 | 7 卡 3s 内可见 | 冒烟：`data-action="module-card"` 计数 = 7 |
| V2 | 推荐失败无弹窗、降级为本地文件 | 冒烟：注入失败桩 → 断言 `data-state="fallback"` |
| V3 | 空间摘要与索引一致 | 单测：造 3 个文件 → 卡显示 3 |
| V4 | 未登录全功能 | 冒烟：清空账号态 → 空间/写作/检索仍通过 |
| V5 | 最近使用排序 | 单测：usage 计数注入 → 顺序改变 |
| V6 | 键盘 1–7 | 冒烟：`keydown '3'` → 进入写作 |

## 6. 风险与回滚

| 风险 | 触发条件 | 处置 |
|---|---|---|
| 7 卡首屏噪音 | 用户反馈「太杂」 | 降级为 4 卡 + 「更多」（方案 A-22 备选①），registry 支持 `visible` 字段 |
| 推荐接口未定 | 平台侧接口延迟 | `recommend` 保持 `local` 实现，签名不变，后接平台只换实现 |
| 与 App.vue 拆分冲突 | 拆分未完成就上首页 | 首页必须挂在 `views/` 下，禁止写进 `App.vue` |
