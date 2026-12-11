import { createToolRegistry, type ToolResult } from '@fangcun/core';
import { appendAudit } from '../audit';
import type { RiskLevel, ToolRunResponse } from '../../shared/types';
import { dataAnnouncementTool } from './dataAnnouncement';
import { dataDragonTool } from './dataDragon';
import { dataFundFlowTool } from './dataFundFlow';
import { dataQuoteTool } from './dataQuote';
import { dataResearchTool } from './dataResearch';
import { fileReadTool } from './fileRead';
import { memoryListTool, memoryProposeTool } from './memoryTool';
import {
  kbChunkTool,
  kbEvalBuildTool,
  kbEvalLiftTool,
  kbEvalTool,
  kbIndexTool,
  kbMapTool,
  kbSearchTool,
  kbStatsTool,
} from './kb';

/** 已注册的本地工具。M1 追加：office.parse_docx / pdf.extract */
export const tools = createToolRegistry([
  fileReadTool,
  kbIndexTool,
  kbMapTool,
  kbSearchTool,
  kbChunkTool,
  kbStatsTool,
  kbEvalTool,
  kbEvalBuildTool,
  kbEvalLiftTool,
  dataQuoteTool,
  dataFundFlowTool,
  dataAnnouncementTool,
  dataDragonTool,
  dataResearchTool,
  memoryProposeTool,
  memoryListTool,
]);

export interface PendingApproval {
  id: string;
  name: string;
  input: unknown;
  risk: RiskLevel;
  createdAt: string;
}

const pending = new Map<string, PendingApproval>();
let approvalSeq = 0;

interface ApprovalOutcome {
  decision: 'approve' | 'reject' | 'timeout';
  result?: ToolRunResponse;
}

/** 模型回合的等待方：id → resolve */
const waiters = new Map<string, (out: ApprovalOutcome) => void>();

/**
 * 模型侧等待人工决策（5 分钟）。允许时带执行结果；拒绝/超时无结果。
 * 人类自己用 /index 时不走这里（直接执行）。
 */
export function waitForApproval(id: string, timeoutMs = 300_000): Promise<ApprovalOutcome> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      waiters.delete(id);
      pending.delete(id);
      resolve({ decision: 'timeout' });
    }, timeoutMs);
    waiters.set(id, (out) => {
      clearTimeout(timer);
      waiters.delete(id);
      resolve(out);
    });
  });
}

export function listApprovals(): PendingApproval[] {
  return [...pending.values()];
}

export interface ToolRunContext {
  allowedRoots: string[];
  actor: 'human' | 'ai-agent';
}

/**
 * 工具执行的唯一入口：risk 门禁 + 审计都在这里，主进程别处不许直接调 registry.run。
 *  - high：不执行，落一条待审批项 → 渲染层弹审批（决策留痕 D-53）
 *  - low / medium：直接执行并记审计（M1 会把 medium 也接到审批策略上）
 */
export async function runTool(name: string, input: unknown, ctx: ToolRunContext): Promise<ToolRunResponse> {
  const risk = tools.riskOf(name);
  if (risk === null) {
    return { ok: false, error: `未注册的工具：${name}`, as_of: new Date().toISOString() };
  }

  if (risk === 'high' || (risk === 'medium' && ctx.actor === 'ai-agent')) {
    const approval: PendingApproval = {
      id: `ap_${Date.now().toString(36)}_${++approvalSeq}`,
      name,
      input,
      risk,
      createdAt: new Date().toISOString(),
    };
    pending.set(approval.id, approval);
    await appendAudit({
      actor: ctx.actor,
      action: 'tool.approval_required',
      detail: `${name} ${approval.id}`,
    });
    return { ok: false, needsApproval: true, approvalId: approval.id, as_of: approval.createdAt };
  }

  const result = await tools.run(name, input, { allowedRoots: ctx.allowedRoots });
  await appendAudit({
    actor: ctx.actor,
    action: `tool.${name}`,
    detail: result.ok ? `ok (as_of ${result.as_of})` : `fail: ${result.error ?? 'unknown'}`,
  });
  return toResponse(result);
}

export async function decideApproval(
  id: string,
  decision: 'approve' | 'reject',
  ctx: ToolRunContext,
): Promise<{ ok: boolean; result?: ToolRunResponse; error?: string }> {
  const approval = pending.get(id);
  if (!approval) return { ok: false, error: `审批项不存在或已处理：${id}` };
  pending.delete(id);
  await appendAudit({ actor: 'human', action: `approval.${decision}`, detail: `${approval.name} ${id}` });
  if (decision === 'reject') {
    waiters.get(id)?.({ decision: 'reject' });
    return { ok: true };
  }
  const result = await tools.run(approval.name, approval.input, { allowedRoots: ctx.allowedRoots });
  await appendAudit({
    actor: 'ai-agent',
    action: `tool.${approval.name}`,
    detail: result.ok ? `ok-after-approval (as_of ${result.as_of})` : `fail: ${result.error ?? 'unknown'}`,
  });
  const response = toResponse(result);
  waiters.get(id)?.({ decision: 'approve', result: response });
  return { ok: true, result: response };
}

function toResponse(result: ToolResult): ToolRunResponse {
  return {
    ok: result.ok,
    ...(result.data !== undefined ? { data: result.data } : {}),
    ...(result.error !== undefined ? { error: result.error } : {}),
    as_of: result.as_of,
  };
}
