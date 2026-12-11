import { contextBridge, ipcRenderer } from 'electron';
import type {
  AiEvent,
  AiRunRequest,
  AppStatus,
  AuditEntry,
  PackSummary,
  PendingApprovalInfo,
  ToolInfo,
  ToolRunResponse,
} from '../shared/types';

/**
 * preload 桥接层（02-技术方案 §4.5 白名单）。
 * 🔴 只暴露具名方法，绝不暴露 ipcRenderer / require（安全红线）。
 * 🔴 订阅类方法一律返回「取消函数」，防止重复订阅。
 * 方法数：16（原型 8 → 本次扩到 16，06 §5 第 6 项）。
 */
const desktopAPI = {
  ai: {
    run: (req: AiRunRequest) => ipcRenderer.invoke('ai:run', req) as Promise<{ ok: boolean }>,
    abort: () => ipcRenderer.invoke('ai:abort') as Promise<{ ok: boolean }>,
    onEvent: (cb: (e: AiEvent) => void) => {
      const handler = (_e: unknown, payload: AiEvent): void => cb(payload);
      ipcRenderer.on('ai:event', handler);
      return () => ipcRenderer.removeListener('ai:event', handler);
    },
  },
  doc: {
    open: () => ipcRenderer.invoke('doc:open') as Promise<{ ok: boolean; path?: string; content?: string }>,
    openPath: (payload: { path: string }) =>
      ipcRenderer.invoke('doc:openPath', payload) as Promise<{
        ok: boolean;
        path?: string;
        content?: string;
        error?: string;
        code?: string;
      }>,
    /** 新建文章 bundle（产物区真文档）：返回 bundle 目录、草稿路径与内容 */
    bundleNew: (payload: { task?: string; model?: string }) =>
      ipcRenderer.invoke('doc:bundleNew', payload) as Promise<{
        ok: boolean;
        dir?: string;
        path?: string;
        content?: string;
        manifest?: unknown;
        code?: string;
        error?: string;
      }>,
    /** 列已有产物 bundle（按修改时间倒序） */
    bundleList: () =>
      ipcRenderer.invoke('doc:bundleList') as Promise<
        Array<{ name: string; dir: string; path: string; mtime: string; size: number }>
      >,
    /** 打开某个 bundle 的草稿（只允许 artifacts 目录内） */
    bundleOpen: (payload: { path: string }) =>
      ipcRenderer.invoke('doc:bundleOpen', payload) as Promise<{
        ok: boolean;
        path?: string;
        content?: string;
        code?: string;
        error?: string;
      }>,
    /** 另存新稿：稿号 +1，不覆盖既有稿 */
    draftNew: (payload: { dir: string; content?: string; seededFrom?: string }) =>
      ipcRenderer.invoke('doc:draftNew', payload) as Promise<{
        ok: boolean;
        dir?: string;
        path?: string;
        content?: string;
        version?: number;
        manifest?: unknown;
        code?: string;
        error?: string;
      }>,
    /** 改文章标题（写 manifest.task；H1 由渲染层同步） */
    bundleTitle: (payload: { dir: string; title: string }) =>
      ipcRenderer.invoke('doc:bundleTitle', payload) as Promise<{ ok: boolean; title?: string; code?: string; error?: string }>,
    /** 列一个 bundle 的稿（升序） */
    draftList: (payload: { dir: string }) =>
      ipcRenderer.invoke('doc:draftList', payload) as Promise<{
        ok: boolean;
        drafts?: Array<{ name: string; version: number; path: string; mtime: string; size: number }>;
        code?: string;
        error?: string;
      }>,
    /** 只选文件不读内容（/read 用）：返回完整路径 */
    pickFile: () =>
      ipcRenderer.invoke('dialog:pickFile') as Promise<{ ok: boolean; path?: string; canceled?: boolean }>,
    /** 写恢复点（编辑中每 5s） */
    recover: (payload: { path: string; content: string }) =>
      ipcRenderer.invoke('doc:recover', payload) as Promise<{ ok: boolean; code?: string; error?: string }>,
    /** 打开草稿时检测恢复点（只在比正文新时调用方会提示） */
    recoverCheck: (payload: { path: string }) =>
      ipcRenderer.invoke('doc:recoverCheck', payload) as Promise<{
        ok: boolean;
        exists?: boolean;
        content?: string;
        mtime?: string;
        newer?: boolean;
        code?: string;
        error?: string;
      }>,
    /** 忽略恢复点（删除快照） */
    recoverClear: (payload: { path: string }) =>
      ipcRenderer.invoke('doc:recoverClear', payload) as Promise<{ ok: boolean; code?: string; error?: string }>,
    save: (payload: { path?: string; content: string }) =>
      ipcRenderer.invoke('doc:save', payload) as Promise<{
        ok: boolean;
        path?: string;
        code?: string;
        error?: string;
        canceled?: boolean;
        authorizedBy?: string;
      }>,
  },
  tool: {
    list: () => ipcRenderer.invoke('tool:list') as Promise<ToolInfo[]>,
    run: (payload: { name: string; input: unknown }) =>
      ipcRenderer.invoke('tool:run', payload) as Promise<ToolRunResponse>,
  },
  pack: {
    list: () => ipcRenderer.invoke('pack:list') as Promise<PackSummary[]>,
    current: () => ipcRenderer.invoke('pack:current') as Promise<{ id: string; pack: unknown; known: boolean }>,
  },
  approval: {
    list: () => ipcRenderer.invoke('approval:list') as Promise<PendingApprovalInfo[]>,
    decide: (payload: { id: string; decision: 'approve' | 'reject' }) =>
      ipcRenderer.invoke('approval:decide', payload) as Promise<{
        ok: boolean;
        result?: ToolRunResponse;
        error?: string;
      }>,
  },
  audit: {
    append: (entry: Omit<AuditEntry, 'seq' | 'ts'>) =>
      ipcRenderer.invoke('audit:append', entry) as Promise<{ ok: boolean }>,
  },
  clipboard: {
    write: (text: string) => ipcRenderer.invoke('clipboard:write', text) as Promise<{ ok: boolean }>,
  },
  app: {
    status: () => ipcRenderer.invoke('app:status') as Promise<AppStatus>,
  },
  auth: {
    status: () => ipcRenderer.invoke('auth:status') as Promise<{ loggedIn: boolean; username?: string; hasAccount: boolean }>,
    register: (payload: { username: string; password: string }) =>
      ipcRenderer.invoke('auth:register', payload) as Promise<{ ok: boolean; username?: string; error?: string }>,
    login: (payload: { username: string; password: string }) =>
      ipcRenderer.invoke('auth:login', payload) as Promise<{ ok: boolean; username?: string; error?: string }>,
    logout: () => ipcRenderer.invoke('auth:logout') as Promise<{ ok: boolean }>,
  },
  memory: {
    list: () => ipcRenderer.invoke('memory:list') as Promise<{ ok: boolean; active: unknown[]; pending: unknown[] }>,
    confirm: (payload: { id: string }) =>
      ipcRenderer.invoke('memory:confirm', payload) as Promise<{ ok: boolean; entry?: unknown }>,
    reject: (payload: { id: string }) => ipcRenderer.invoke('memory:reject', payload) as Promise<{ ok: boolean }>,
    forget: (payload: { id: string }) => ipcRenderer.invoke('memory:forget', payload) as Promise<{ ok: boolean }>,
  },
  artifact: {
    apply: (payload: { path: string; edits: Array<{ find: string; replace: string }> }) =>
      ipcRenderer.invoke('artifact:apply', payload) as Promise<{ ok: boolean; content?: string; error?: string; code?: string }>,
    undo: (payload: { path: string }) =>
      ipcRenderer.invoke('artifact:undo', payload) as Promise<{ ok: boolean; content?: string; error?: string; code?: string }>,
  },
  conversation: {
    latest: () =>
      ipcRenderer.invoke('conversation:latest') as Promise<{ ok: boolean; conversation?: unknown }>,
    new: (payload: { bundleId?: string } = {}) =>
      ipcRenderer.invoke('conversation:new', payload) as Promise<{ ok: boolean; conversation?: unknown }>,
    forScope: (payload: { scope: string }) =>
      ipcRenderer.invoke('conversation:for-scope', payload) as Promise<{ ok: boolean; conversation?: unknown }>,
    get: (payload: { id: string }) =>
      ipcRenderer.invoke('conversation:get', payload) as Promise<{ ok: boolean; conversation?: unknown }>,
  },
  /** 方寸空间：首启选目录 → 初始化 → 权限表 */
  grant: {
    check: (payload: { path: string; level: 'edit' | 'ai-write' }) =>
      ipcRenderer.invoke('grant:check', payload) as Promise<{
        ok: boolean;
        allowed?: boolean;
        reason?: string;
        grant?: unknown;
      }>,
    save: (payload: {
      path: string;
      level: 'edit' | 'ai-write';
      scope: 'file' | 'dir' | 'space';
      duration: 'session' | 'today' | 'always';
    }) => ipcRenderer.invoke('grant:save', payload) as Promise<{ ok: boolean; grant?: unknown; error?: string }>,
    revoke: (payload: { id: string }) => ipcRenderer.invoke('grant:revoke', payload) as Promise<{ ok: boolean }>,
    list: () => ipcRenderer.invoke('grant:list') as Promise<{ ok: boolean; grants?: unknown[] }>,
  },
  score: {
    today: () => ipcRenderer.invoke('score:today') as Promise<{ ok: boolean; snapshot?: unknown; error?: string }>,
  },
  workspace: {
    get: () =>
      ipcRenderer.invoke('workspace:get') as Promise<{
        ok: boolean;
        workspace?: unknown;
        locale: 'zh-CN' | 'en-US';
        scaffold: unknown[];
      }>,
    init: (payload: { root: string; locale: 'zh-CN' | 'en-US'; name?: string }) =>
      ipcRenderer.invoke('workspace:init', payload) as Promise<{
        ok: boolean;
        workspace?: unknown;
        scaffold?: unknown[];
        created?: string[];
        readmePath?: string;
        migrated?: { copied: string[]; skipped: string[] };
        error?: string;
        code?: string;
      }>,
    pickDirectory: () =>
      ipcRenderer.invoke('dialog:pickDirectory') as Promise<{ ok: boolean; path?: string; canceled?: boolean; error?: string }>,
    tree: () =>
      ipcRenderer.invoke('workspace:tree') as Promise<{
        ok: boolean;
        spaceRoot: string | null;
        nodes: Array<{ name: string; path: string; type: 'dir' | 'file'; children?: unknown[] }>;
      }>,
  },
  /** 设置页（A1：平台体验 / 自己的 Token 账户）—— token 只写不读，返回面里没有 token 值 */
  settings: {
    get: () =>
      ipcRenderer.invoke('settings:get') as Promise<{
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
      }>,
    save: (patch: {
      credentialMode?: 'platform' | 'own';
      baseUrl?: string;
      model?: string;
      provider?: 'openai' | 'gateway';
      token?: string;
      trialQuotaTokens?: number;
      indexRoots?: string[];
    }) => ipcRenderer.invoke('settings:save', patch) as Promise<{ ok: boolean; path?: string; settings?: unknown; error?: string }>,
  },
  usage: {
    get: () =>
      ipcRenderer.invoke('usage:get') as Promise<{
        ok: boolean;
        ledger?: { promptTokens: number; completionTokens: number; calls: number; since: string; updatedAt: string | null };
        quota?: number;
        total?: number;
        remaining?: number;
      }>,
    reset: () => ipcRenderer.invoke('usage:reset') as Promise<{ ok: boolean; total?: number; remaining?: number }>,
  },
  win: {
    minimize: () => ipcRenderer.send('win:minimize'),
    toggleDevTools: () => ipcRenderer.send('win:toggle-devtools'),
  },
  update: {
    check: () => ipcRenderer.invoke('update:check') as Promise<{ available: boolean; reason?: string }>,
  },
};

contextBridge.exposeInMainWorld('desktopAPI', desktopAPI);
