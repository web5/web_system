# 设计方案 · fangcun-shell

> 状态：实施中 ｜ 2026-12-11
> 上游：[`requirements.md`](./requirements.md)

## 0. 结论先行

左栏从「产物列表」换成「空间文件树 + 底部用户菜单」；产物列表搬到右侧抽屉；
顶栏去掉场景包；选区上下文条承担「加粗/改写」两个动作。

## 1. 布局

```
┌ topbar：方寸 | 文稿标题/已保存 | 新建 | 产物 | 另存 | 打开 | 保存 | 新对话 ─────────┐
│ sidebar（文件树）│ chat（消息 + 选区条 + composer）│ editor（产物区）              │
│ 底部：未登录/头像 → 设置                                                        │
└───────────────────────────────────────────────────────────────────────────────┘
                                    右侧抽屉：产物列表（或设置）
```

## 2. 接口

```ts
// main
handle('workspace:tree', () => ({ spaceRoot, nodes }))  // 3 层、≤500、跳过 .fangcun/hidden
handle('doc:openPath', { path })                        // allowedRoots 内只读打开
```

节点：`{ name, path, type: 'dir' | 'file', children? }`。

## 3. 关键流程

1. 启动 → `workspace:get` 得 spaceRoot → `workspace:tree` 渲染。
2. 点 md → `doc:openPath`；若路径含 `/04-article/` 则同时 bundleOpen 走 bundle 流程。
3. 点「产物」→ 抽屉列出 bundles → 点条目 → `openBundle`。
4. 用户菜单 → 设置抽屉（复用现有）。
5. 选区变化 → 选区条；加粗走 TipTap `toggleBold()`；改写走 AI（选中文本进 prompt）。

## 4. 风险

| 风险 | 处置 |
|---|---|
| 文件树读到大目录 | 限 3 层/500 项 |
| 点文件路径越界 | `doc:openPath` 校验 allowedRoots |
| 登录态误导 | 明确「未登录」+ 登录按钮禁用/待接入 |

## 7. M1a 布局变更（2026-12-11，取代 §1）

§1 的「左栏文件树 + 顶部 12 按钮」作废，改为：

```
┌ topbar：方寸 | 面包屑 | ⌘K | 空间 | 聪明度 77 | 登录/头像 | 产物 | 设置 ┐
│ 首页 /m/<id>：模块工作台（7 卡 + 聪明度卡位）                        │
│ 写作 /w/<bundle>：空间目录 240 | 编辑器 + 底部 AI 输入 | 改动刻度 56 │
└ 浮层：空间浏览 · 产物 · 设置 · 记忆（v-show，不卸载编辑器）          ┘
```

拆分约束：`App.vue` 只做路由与状态装配，视图进 `views/`、通用件进 `components/`，单文件 ≤600 行；
`smoke.ts` 的 `data-action` 选择器同批更新。
详见 `fangcun-space-browser` / `fangcun-home-modules` / `fangcun-writing-mode`。
