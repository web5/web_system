import type {
  AiEvent,
  AiRunRequest,
  AppStatus,
  AuditEntry,
  PackSummary,
  PendingApprovalInfo,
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
