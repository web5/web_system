# 设计方案 · fangcun-approvals

> 状态：实施中 ｜ 2026-12-11
> 上游：[`requirements.md`](./requirements.md)

## 0. 结论先行

`runTool` 对 **ai-agent + medium** 返回 `needsApproval`（human 调用直接执行）。
aiBridge 收到后发 `approval_required` 事件并 `await waitForApproval(id)`；
用户点允许 → `approval:decide` 执行工具并 resolve waiter（带结果）；
拒绝 → resolve（无结果）；超时 5 分钟 → 回灌错误。

## 1. 接口

```ts
// tools/index.ts
runTool(name, input, { actor: 'ai-agent' }): ToolRunResponse // medium → needsApproval
waitForApproval(id, timeoutMs): Promise<{ decision: 'approve'|'reject'|'timeout'; result?: ToolRunResponse }>
decideApproval(id, decision): resolves waiter

// UI
window.desktopAPI.approval.decide({ id, decision })
```

## 2. 流程

1. 模型 tool_call → runTool → needsApproval。
2. emit `approval_required`（callId/name/input/risk/approvalId）。
3. UI 审批卡；点允许 → IPC decide → 工具执行 → waiter resolve。
4. aiBridge 把结果作为 tool 消息回灌；模型继续作答。
5. 拒绝/超时 → 错误文本回灌。

## 3. 风险

| 风险 | 处置 |
|---|---|
| 等待卡死 | 5 分钟超时 + 窗口关闭视为超时 |
| 重复执行 | pending 删除后再 decide 返回「不存在」 |
| 扫盘过重 | 审批卡显示路径/参数摘要，由人决定 |
