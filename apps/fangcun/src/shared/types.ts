// 三进程共享的类型契约（纯 TS，绝不 import 'electron'；主进程配置也不得 import electron）。
// main / preload / renderer 三方共同引用，保证 IPC 通道契约单一真源。

export interface AiRunRequest {
  instruction: string
  /** 发起请求时的文档快照（T0）：AI 落地时用它做段落 diff 仲裁 */
  docSnapshot?: string
  conversationId?: string
  model?: string
  packId?: string
  /** 会话作用域：bundle:<目录> 或 file:<路径> */
  bundleId?: string
  /** 当前打开的文稿路径（提议改稿应用的目标） */
  docPath?: string
  /** 编辑器里当前选中的文字（让模型知道「选中那段」指什么） */
  selection?: string
}

export type RiskLevel = 'low' | 'medium' | 'high'

export interface Citation {
  docId?: string
  chunkId?: string
  title?: string
  page?: number
  charStart?: number
  charEnd?: number
}

/** 主进程 → 渲染进程的 AI 领域事件（B1 协议适配的唯一出口） */
export type AiEvent =
  | { type: 'intent'; agentId?: string; confidence?: number; via?: string }
  | { type: 'token'; text: string }
  /** 推理模型的思考流（与答案分开，UI 单独着色，不进产物） */
  | { type: 'reasoning'; text: string }
  | { type: 'tool_call'; callId: string; name: string; input: unknown }
  | { type: 'tool_result'; callId: string; name: string; ok: boolean; data?: unknown; error?: string; as_of: string }
  | { type: 'approval_required'; callId: string; name: string; input: unknown; risk: RiskLevel; approvalId: string }
  | { type: 'citation'; citation: Citation }
  | { type: 'artifact_candidate'; kind: string; title?: string; path?: string }
  /** 模型提议改稿（不落盘；用户点应用才生效） */
  | {
      type: 'artifact_proposal';
      callId: string;
      proposal: {
        edits: Array<{ find: string; replace: string }>;
        reason?: string;
        docPath?: string;
      };
    }
  | { type: 'usage'; promptTokens?: number; completionTokens?: number; estimated?: boolean }
  | { type: 'tool'; name?: string; input?: unknown }
  | { type: 'done' }
  | { type: 'error'; message: string }
  | { type: 'info'; kind: string; data: unknown }

/** 审计流水（D4 哈希链在 M1 补；当前只有 seq 单调 + 只 append） */
export interface AuditEntry {
  actor: 'human' | 'ai-agent' | 'system'
  action: string
  seq: number
  ts: string
  detail: string
}

export interface ToolInfo {
  name: string
  title: string
  description: string
  risk: RiskLevel
  inputSchema: Record<string, unknown>
}

export interface PackSummary {
  id: string
  name: string
  version: string
  tools: string[]
  active: boolean
}

export interface AppStatus {
  appName: string
  version: string
  configPath: string
  aiSource: string
  connected: 'unknown' | 'ok' | 'error'
  tokenPresent: boolean
  packId: string
  sandboxed: boolean
  /** 模型通道：gateway | openai */
  provider: string
  model?: string
  /** token 来源（只报来源，不回传 token 值） */
  tokenSource?: 'env' | 'llm-env' | 'config' | 'none'
  /** 凭证文件路径（默认 ~/env_config/llm.env） */
  credentialPath?: string
  /** 空间/界面语言（首次安装选择） */
  locale?: 'zh-CN' | 'en-US'
  /** 是否已选工作区（未选则进首启引导；冒烟模式下跳过） */
  workspaceConfigured?: boolean
  workspaceRoot?: string
  workspaceName?: string
  /** 冒烟模式：跳过首启引导，避免阻塞 UI 断言 */
  smoke?: boolean
}

export interface ToolRunResponse {
  ok: boolean
  needsApproval?: boolean
  approvalId?: string
  data?: unknown
  error?: string
  as_of?: string
}

export interface PendingApprovalInfo {
  id: string
  name: string
  input: unknown
  risk: RiskLevel
  createdAt: string
}

/** 聪明度快照（主进程 ScoreSnapshot 的视图投影；渲染层只读） */
export interface SmartnessDimView {
  score: number | null;
  baseline: number | null;
  delta: number | null;
  contribution: number | null;
  label: string;
  used: Array<{ id: string; score: number }>;
  skipped: string[];
}

export interface SmartnessView {
  date: string;
  scoreModel: string;
  score: number | null;
  scope: string;
  dims: Record<string, SmartnessDimView>;
  samples: Record<string, number>;
  drivers: Array<{ at: string; kind: string; detail: string }>;
  caveats: string[];
  createdAt: string;
}

/** 修改授权（M1c）：三级 × 三范围 × 三时长 */
export interface GrantView {
  id: string;
  scope: 'file' | 'dir' | 'space';
  path: string;
  level: 'edit' | 'ai-write';
  expiresAt: string | null;
  duration: 'session' | 'today' | 'always';
  createdAt: string;
  source: string;
}
