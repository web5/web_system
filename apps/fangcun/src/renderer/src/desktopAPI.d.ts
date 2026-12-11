import type {
  AiEvent,
  AiRunRequest,
  AppStatus,
  AuditEntry,
  PackSummary,
  GrantView,
  PendingApprovalInfo,
  SmartnessView,
  ToolInfo,
  ToolRunResponse,
} from '../../shared/types';

/** 渲染进程看到的桌面桥接 API（window.desktopAPI），与 preload/index.ts 逐方法一一对应 */
interface DesktopAPI {
  ai: {
    run: (req: AiRunRequest) => Promise<{ ok: boolean }>;
    abort: () => Promise<{ ok: boolean }>;
    onEvent: (cb: (e: AiEvent) => void) => () => void;
  };
  doc: {
    open: () => Promise<{ ok: boolean; path?: string; content?: string }>;
    openPath: (payload: { path: string }) => Promise<{
      ok: boolean;
      path?: string;
      content?: string;
      error?: string;
      code?: string;
    }>;
    pickFile: () => Promise<{ ok: boolean; path?: string; canceled?: boolean }>;
    bundleNew: (payload: { task?: string; model?: string }) => Promise<{
      ok: boolean;
      dir?: string;
      path?: string;
      content?: string;
      manifest?: unknown;
      code?: string;
      error?: string;
    }>;
    bundleList: () => Promise<Array<{ name: string; dir: string; path: string; mtime: string; size: number }>>;
    bundleOpen: (payload: { path: string }) => Promise<{
      ok: boolean;
      path?: string;
      content?: string;
      code?: string;
      error?: string;
    }>;
    bundleTitle: (payload: { dir: string; title: string }) => Promise<{
      ok: boolean;
      title?: string;
      code?: string;
      error?: string;
    }>;
    draftNew: (payload: { dir: string; content?: string; seededFrom?: string }) => Promise<{
      ok: boolean;
      dir?: string;
      path?: string;
      content?: string;
      version?: number;
      manifest?: unknown;
      code?: string;
      error?: string;
    }>;
    draftList: (payload: { dir: string }) => Promise<{
      ok: boolean;
      drafts?: Array<{ name: string; version: number; path: string; mtime: string; size: number }>;
      code?: string;
      error?: string;
    }>;
    recover: (payload: { path: string; content: string }) => Promise<{ ok: boolean; code?: string; error?: string }>;
    recoverCheck: (payload: { path: string }) => Promise<{
      ok: boolean;
      exists?: boolean;
      content?: string;
      mtime?: string;
      newer?: boolean;
      code?: string;
      error?: string;
    }>;
    recoverClear: (payload: { path: string }) => Promise<{ ok: boolean; code?: string; error?: string }>;
    save: (payload: { path?: string; content: string }) => Promise<{
      ok: boolean;
      path?: string;
      code?: string;
      error?: string;
      canceled?: boolean;
      authorizedBy?: string;
    }>;
  };
  tool: {
    list: () => Promise<ToolInfo[]>;
    run: (payload: { name: string; input: unknown }) => Promise<ToolRunResponse>;
  };
  pack: {
    list: () => Promise<PackSummary[]>;
    current: () => Promise<{ id: string; pack: unknown; known: boolean }>;
  };
  approval: {
    list: () => Promise<PendingApprovalInfo[]>;
    decide: (payload: { id: string; decision: 'approve' | 'reject' }) => Promise<{
      ok: boolean;
      result?: ToolRunResponse;
      error?: string;
    }>;
  };
  audit: {
    append: (entry: Omit<AuditEntry, 'seq' | 'ts'>) => Promise<{ ok: boolean }>;
  };
  clipboard: {
    write: (text: string) => Promise<{ ok: boolean }>;
  };
  app: {
    status: () => Promise<AppStatus>;
  };
  auth: {
    status: () => Promise<{ loggedIn: boolean; username?: string; hasAccount: boolean }>;
    register: (payload: { username: string; password: string }) => Promise<{ ok: boolean; username?: string; error?: string }>;
    login: (payload: { username: string; password: string }) => Promise<{ ok: boolean; username?: string; error?: string }>;
    logout: () => Promise<{ ok: boolean }>;
  };
  memory: {
    list: () => Promise<{ ok: boolean; active: unknown[]; pending: unknown[] }>;
    confirm: (payload: { id: string }) => Promise<{ ok: boolean; entry?: unknown }>;
    reject: (payload: { id: string }) => Promise<{ ok: boolean }>;
    forget: (payload: { id: string }) => Promise<{ ok: boolean }>;
  };
  artifact: {
    apply: (payload: { path: string; edits: Array<{ find: string; replace: string }> }) => Promise<{
      ok: boolean;
      content?: string;
      error?: string;
      code?: string;
    }>;
    undo: (payload: { path: string }) => Promise<{ ok: boolean; content?: string; error?: string; code?: string }>;
  };
  conversation: {
    latest: () => Promise<{ ok: boolean; conversation?: unknown }>;
    new: (payload?: { bundleId?: string }) => Promise<{ ok: boolean; conversation?: unknown }>;
    forScope: (payload: { scope: string }) => Promise<{ ok: boolean; conversation?: unknown }>;
    get: (payload: { id: string }) => Promise<{ ok: boolean; conversation?: unknown }>;
  };
  grant: {
    check: (payload: { path: string; level: 'edit' | 'ai-write' }) => Promise<{
      ok: boolean;
      allowed?: boolean;
      reason?: string;
      grant?: GrantView;
    }>;
    save: (payload: {
      path: string;
      level: 'edit' | 'ai-write';
      scope: 'file' | 'dir' | 'space';
      duration: 'session' | 'today' | 'always';
    }) => Promise<{ ok: boolean; grant?: GrantView; error?: string }>;
    revoke: (payload: { id: string }) => Promise<{ ok: boolean }>;
    list: () => Promise<{ ok: boolean; grants?: GrantView[] }>;
  };
  score: {
    today: () => Promise<{ ok: boolean; snapshot?: SmartnessView; error?: string }>;
  };
  workspace: {
    get: () => Promise<{ ok: boolean; workspace?: unknown; locale: 'zh-CN' | 'en-US'; scaffold: unknown[] }>;
    init: (payload: { root: string; locale: 'zh-CN' | 'en-US'; name?: string }) => Promise<{
      ok: boolean;
      workspace?: unknown;
      scaffold?: unknown[];
      created?: string[];
      readmePath?: string;
      migrated?: { copied: string[]; skipped: string[] };
      error?: string;
      code?: string;
    }>;
    pickDirectory: () => Promise<{ ok: boolean; path?: string; canceled?: boolean; error?: string }>;
    tree: () => Promise<{
      ok: boolean;
      spaceRoot: string | null;
      nodes: Array<{ name: string; path: string; type: 'dir' | 'file'; children?: unknown[] }>;
    }>;
  };
  settings: {
    get: () => Promise<{
      ok: boolean;
      settings?: {
        credentialMode: 'platform' | 'own';
        provider: 'openai' | 'gateway';
        baseUrl: string;
        model: string;
        hasToken: boolean;
        tokenSource: 'env' | 'llm-env' | 'config' | 'none';
        credentialPath: string;
        configPath: string;
        trialQuotaTokens: number;
        indexRoots: string[];
        artifactsDir: string;
        indexPath: string;
      };
    }>;
    save: (patch: {
      credentialMode?: 'platform' | 'own';
      baseUrl?: string;
      model?: string;
      provider?: 'openai' | 'gateway';
      token?: string;
      trialQuotaTokens?: number;
      indexRoots?: string[];
    }) => Promise<{ ok: boolean; path?: string; settings?: unknown; error?: string }>;
  };
  usage: {
    get: () => Promise<{
      ok: boolean;
      ledger?: { promptTokens: number; completionTokens: number; calls: number; since: string; updatedAt: string | null };
      quota?: number;
      total?: number;
      remaining?: number;
    }>;
    reset: () => Promise<{ ok: boolean; total?: number; remaining?: number }>;
  };
  win: {
    minimize: () => void;
    toggleDevTools: () => void;
  };
  update: {
    check: () => Promise<{ available: boolean; reason?: string }>;
  };
}

declare global {
  interface Window {
    desktopAPI: DesktopAPI;
  }
}

export {};
