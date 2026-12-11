<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { Editor, EditorContent } from '@tiptap/vue-3';
import StarterKit from '@tiptap/starter-kit';
import Table from '@tiptap/extension-table';
import TableRow from '@tiptap/extension-table-row';
import TableHeader from '@tiptap/extension-table-header';
import TableCell from '@tiptap/extension-table-cell';
import Collaboration from '@tiptap/extension-collaboration';
import * as Y from 'yjs';
import { AgentState, reducer, type AgentEvent } from '@fangcun/collab';
import {
  analyzeStyle,
  composeWithStyle,
  docJsonToMarkdown,
  evidenceFromToolResult,
  evidenceToHtml,
  factcheckMarkdown,
  foldMessages,
  formatDraftLine,
  formatFactcheckMarkdown,
  formatStyleSummary,
  renderMarkdown,
  type EvidenceInput,
  type FactcheckResult,
  type StyleProfile,
} from '@fangcun/core';
import type { AiEvent, AppStatus, PackSummary, SmartnessView, ToolInfo } from '../../shared/types';
import HomeModules from './views/HomeModules.vue';
import SpaceBrowser from './views/SpaceBrowser.vue';
import WritingMode from './views/WritingMode.vue';
import { MODULES, type ModuleId, type ModuleStat } from './modules/registry';
import { computeChangeMarkers, shouldDegrade, type ChangeMarker, type EditStatus } from './modules/changes';
import {
  appendVersion,
  nextVersion,
  parseVersionIndex,
  sourceLabel,
  versionFileName,
  versionsDirOf,
  type VersionEntry,
  type VersionSource,
} from './modules/versions';

interface ChatMessage {
  id: number;
  role: 'user' | 'assistant' | 'reasoning' | 'system' | 'tool' | 'error';
  text: string;
  meta?: string;
  callId?: string;
  /** 工具结果里的完整路径（单独渲染 + 复制按钮） */
  path?: string;
  /** 可作为文章证据的数据块（行情/资金流/公告/检索） */
  evidence?: EvidenceInput;
  /** 工具结果卡片（v2：默认折叠，展开看输入/输出） */
  card?: {
    title: string;
    status: 'running' | 'ok' | 'fail';
    input?: string;
    output?: string;
    asOf?: string;
  };
  /** 历史里的改稿提议（只读展示） */
  proposal?: ProposalView;
  /** medium/high 工具审批 */
  approvalId?: string;
  approvalRisk?: string;
  approvalDecision?: 'approved' | 'rejected';
  /** 出错时是否可一键重试（重发最近一条用户指令） */
  retryable?: boolean;
}

interface SlashCommand {
  cmd: string;
  title: string;
  hint: string;
  /** 选中后回填到输入框的内容（末尾留空格，方便继续打路径） */
  insert: string;
}

/**
 * `/` 命令表。目前只有 read —— 但它不是硬编码的"唯一动作"：
 * 下面还会把工具注册表（tool.list）一起列出来，所以「/ 唤起工具列表」这件事
 * 在新增 data.quote / kb.search 后会自动长出来，不用改这里。
 */
const COMMANDS: SlashCommand[] = [
  {
    cmd: '/read',
    title: '读取本地文件',
    hint: '回车弹系统选择；继续输入路径则直读；路径后加一句问题 = 读完交给模型作答',
    insert: '/read ',
  },
  {
    cmd: '/index',
    title: '建/更新本地索引',
    hint: '格式：/index <目录>；不带目录则用 config.json 的 indexRoots[0]。重复调用只处理内容变化的文件',
    insert: '/index ',
  },
  {
    cmd: '/search',
    title: '检索本地索引',
    hint: '格式：/search <关键词>；返回片段 + 引用坐标（路径#行区间）+ 为什么命中',
    insert: '/search ',
  },
  {
    cmd: '/quote',
    title: '查行情快照',
    hint: '格式：/quote 600309（或 sh600309,sz000001）；结果带来源 / 数据日 / as_of',
    insert: '/quote ',
  },
  {
    cmd: '/flow',
    title: '主力资金 13 关卡',
    hint: '格式：/flow 600309；算 3/5/10/20 日累计 + Acc，给否决理由与 A/B/C/D 分级',
    insert: '/flow ',
  },
  {
    cmd: '/notice',
    title: '公司公告',
    hint: '格式：/notice 600309（列表）或 /notice nos1225686083（全文）；时间按发布时间口径',
    insert: '/notice ',
  },
  {
    cmd: '/dragon',
    title: '龙虎榜',
    hint: '格式：/dragon 002268；可加 --date 2026-12-09。同日多原因不可相加，未上榜是正常结果',
    insert: '/dragon ',
  },
  {
    cmd: '/report',
    title: '研报列表 / 全文',
    hint: '格式：/report 600519（列表）或 /report res849297670589（全文）；评级是卖方观点',
    insert: '/report ',
  },
];

const paletteIndex = ref(0);
const composerEl = ref<HTMLTextAreaElement | null>(null);

/** 只有「/ 开头且还没打空格」时才展开面板；回填 `/read ` 之后自动收起 */
const paletteVisible = computed(() => /^\/\S*$/.test(instruction.value) && filteredCommands.value.length > 0);
const filteredCommands = computed(() => {
  const q = instruction.value.trim().toLowerCase();
  if (q === '/') return COMMANDS;
  return COMMANDS.filter((c) => c.cmd.startsWith(q));
});

async function acceptCommand(item: SlashCommand): Promise<void> {
  instruction.value = item.insert;
  paletteIndex.value = 0;
  // `/read` 采纳后直接弹文件选择：选命令的下一步就是选文件，不想让人再多按一次回车
  if (item.cmd === '/read') {
    await openFilePicker();
    return;
  }
  void nextTick(() => composerEl.value?.focus());
}

/** 弹系统文件选择；选完立刻发起读取回合。取消/失败都要有反馈，不能静默 */
async function openFilePicker(): Promise<void> {
  try {
    const picked = await window.desktopAPI.doc.pickFile();
    if (!picked.ok || !picked.path) {
      if (!('canceled' in picked) || !picked.canceled) push('system', '未选择文件（已取消）');
      else push('system', '已取消选择文件');
      void nextTick(() => composerEl.value?.focus());
      return;
    }
    instruction.value = '';
    await sendInstruction(`/read ${picked.path}`, picked.path);
  } catch (err) {
    push('error', `打开文件选择失败：${(err as Error).message}`);
  }
}

/** 输入框键盘：面板展开时 ↑↓ 选择、Enter/Tab 采纳、Esc 收起；否则 Enter 发送 */
function onComposerKeydown(e: KeyboardEvent): void {
  const list = filteredCommands.value;
  if (paletteVisible.value && list.length > 0) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      paletteIndex.value = (paletteIndex.value + 1) % list.length;
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      paletteIndex.value = (paletteIndex.value - 1 + list.length) % list.length;
      return;
    }
    if (e.key === 'Tab' || e.key === 'Enter' || e.key === ' ') {
      // 空格也算采纳：打完 /read 顺手按空格＝选文件，符合直觉
      e.preventDefault();
      const item = list[paletteIndex.value];
      if (item) void acceptCommand(item);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      instruction.value = '';
      return;
    }
  }
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    void send();
  }
}

/** 复制走主进程剪贴板（打包后是 file:// 页面，navigator.clipboard 未必可用） */
async function copyPath(text: string, key: string): Promise<void> {
  const res = await window.desktopAPI.clipboard.write(text);
  if (!res.ok) return;
  copiedKey.value = key;
  setTimeout(() => {
    if (copiedKey.value === key) copiedKey.value = null;
  }, 1500);
}

/** ④ 真源：本地 Y.Doc（单机免服务；协作 provider 在 V2 再谈） */
const ydoc = new Y.Doc();
const editor = ref<Editor | null>(null);
const instruction = ref('');
const messages = ref<ChatMessage[]>([]);
const status = ref<string>('初始化中…');
const appStatus = ref<AppStatus | null>(null);
const packs = ref<PackSummary[]>([]);
const toolList = ref<ToolInfo[]>([]);
const agentState = ref<AgentState>(AgentState.Idle);
const busy = ref(false);
const chatEl = ref<HTMLElement | null>(null);
/** 当前产物对应文件（完整路径，不截断，可复制） */
const currentFilePath = ref<string | null>(null);
/** 产物 bundle 列表（写作链） */
const bundles = ref<Array<{ name: string; dir: string; path: string; mtime: string; size: number; title?: string }>>([]);
const currentBundle = ref<string | null>(null);
/** 当前 bundle 的所有稿（升序）；多稿是写作链「可回退」的最小实现 */
const currentDrafts = ref<Array<{ name: string; version: number; path: string; mtime: string; size: number }>>([]);
const currentDraftVersion = ref<number | null>(null);
/** 最近一次事实核查结果（面板展示 + 可插入文章） */
const factcheckResult = ref<FactcheckResult | null>(null);
/** 文风画像（有值时，AI 回合会注入文风约束） */
const styleProfile = ref<StyleProfile | null>(null);

/** 设置抽屉（A1：平台体验 / 自己的 Token 账户） */
interface SettingsView {
  credentialMode: 'platform' | 'own';
  provider: string;
  baseUrl: string;
  model: string;
  hasToken: boolean;
  tokenSource: string;
  credentialPath: string;
  configPath: string;
  trialQuotaTokens: number;
  indexRoots: string[];
  artifactsDir: string;
  indexPath: string;
}

/** 工作区（方寸空间） */
interface WorkspaceView {
  id: string;
  name: string;
  root: string;
  spaceRoot: string;
  locale: 'zh-CN' | 'en-US';
  paths: Record<string, string>;
}
interface ProposalView {
  edits: Array<{ find: string; replace: string }>;
  reason?: string;
  docPath?: string;
}

type StoredCard =
  | { kind: 'tool'; name: string; ok: boolean; input?: string; output?: string; as_of: string }
  | {
      kind: 'proposal';
      edits: Array<{ find: string; replace: string }>;
      reason?: string;
      docPath?: string;
    };

interface TreeNode {
  name: string;
  path: string;
  type: 'dir' | 'file';
  children?: TreeNode[];
}

interface MemoryEntry {
  id: string;
  kind: string;
  text: string;
  sensitivity: 'normal' | 'sensitive';
  confidence: string;
  status: 'pending' | 'active';
}

interface TreeRow {
  node: TreeNode;
  depth: number;
}

interface StoredConversation {
  id: string;
  title: string;
  messages: Array<{
    id: string;
    role: 'user' | 'assistant';
    content: string;
    createdAt: string;
    cards?: StoredCard[];
  }>;
}

interface ScaffoldView {
  key: string;
  kind: 'dir' | 'file';
  path: string;
  purpose: string;
  ai: 'none' | 'read' | 'propose-write' | 'write';
  userEditable: boolean;
}

const workspace = ref<WorkspaceView | null>(null);
/** 当前会话 id（主进程持久化；刷新/重启后恢复最近一条） */
const conversationId = ref<string | null>(null);
/** 模型提议的改稿（未应用）；一次只展示一条 */
const proposal = ref<ProposalView | null>(null);
const proposalBusy = ref(false);
/** 逐处改动的处理状态（与 proposal.edits 一一对应） */
const editStates = ref<EditStatus[]>([]);
/** 文档版本号：TipTap 的 doc 变化不进 Vue 依赖，用它触发刻度重算 */
const docRevision = ref(0);
/** 版本（手动保存产生；回滚也产生新版本） */
const versions = ref<VersionEntry[]>([]);
/** 有未决改动时点保存 → 三选一（不许静默覆盖） */
const saveConfirm = ref<{ count: number } | null>(null);

watch(
  proposal,
  (p) => {
    editStates.value = p ? p.edits.map(() => 'pending' as EditStatus) : [];
  },
  { immediate: true },
);

/** 改动刻度：按块序号 + 块内比例定位（纯函数见 modules/changes.ts） */
const changeMarkers = computed<ChangeMarker[]>(() => {
  void docRevision.value;
  const p = proposal.value;
  const ed = editor.value;
  if (!p || !ed) return [];
  const blocks: string[] = [];
  const doc = ed.state.doc;
  for (let i = 0; i < doc.childCount; i += 1) blocks.push(doc.child(i).textContent);
  return computeChangeMarkers(p.edits, editStates.value, blocks);
});

/** 改动过大 → 降级为整篇替换（不再逐处） */
const degradeToWhole = computed<boolean>(() => {
  const p = proposal.value;
  const ed = editor.value;
  if (!p || !ed) return false;
  const blocks: string[] = [];
  const doc = ed.state.doc;
  for (let i = 0; i < doc.childCount; i += 1) blocks.push(doc.child(i).textContent);
  return shouldDegrade(p.edits, blocks);
});

const editPending = ref(false);
const selectionText = ref('');
/** 左栏：方寸空间文件树 */
const treeNodes = ref<TreeNode[]>([]);
const expandedTree = ref<Set<string>>(new Set());
/** 右侧产物抽屉 / 左下用户菜单 */
const productsOpen = ref(false);
const userMenuOpen = ref(false);
/** 记忆抽屉 */
const memoryOpen = ref(false);
const memoryActive = ref<MemoryEntry[]>([]);
const memoryPending = ref<MemoryEntry[]>([]);
const memoryBusy = ref(false);
const memoryPendingCount = computed(() => memoryPending.value.length);
interface AuthState {
  loggedIn: boolean;
  username?: string;
  nickname?: string;
  hasAccount: boolean;
}
const auth = ref<AuthState>({ loggedIn: false, hasAccount: false });
const loginOpen = ref(false);
const authMode = ref<'login' | 'register'>('login');
const authUsername = ref('');
const authPassword = ref('');
const authError = ref<string | null>(null);
const authBusy = ref(false);
const authName = computed(() => (auth.value.loggedIn ? auth.value.nickname || auth.value.username || '' : ''));

const treeRows = computed<TreeRow[]>(() => {
  const out: TreeRow[] = [];
  const walk = (nodes: TreeNode[], depth: number): void => {
    for (const node of nodes) {
      out.push({ node, depth });
      if (node.type === 'dir' && expandedTree.value.has(node.path) && node.children && node.children.length > 0) {
        walk(node.children, depth + 1);
      }
    }
  };
  walk(treeNodes.value, 0);
  return out;
});

/** M1a：首页（模块工作台）/ 工作台。默认首页；目录树仍在工作台里（空间浮层 M1a-2 接管） */
const view = ref<'home' | 'workspace' | 'writing'>('home');

/** 模块卡统计：按空间内目录归属数文件（树只到 3 层，口径=可见文件数，不声称"最近"） */
const moduleStats = computed<Record<ModuleId, ModuleStat>>(() => {
  const out = {} as Record<ModuleId, ModuleStat>;
  for (const m of MODULES) out[m.id] = { count: 0, recent: [] };
  const walk = (nodes: TreeNode[]): void => {
    for (const node of nodes) {
      if (node.type === 'dir') {
        if (node.children) walk(node.children);
        continue;
      }
      for (const m of MODULES) {
        if (!node.path.includes(`/${m.spaceDir}/`)) continue;
        const stat = out[m.id];
        if (!stat) continue;
        stat.count += 1;
        if (stat.recent.length < 2) stat.recent.push(node.name);
      }
    }
  };
  walk(treeNodes.value);
  return out;
});

const moduleStatsTotal = computed(() => Object.values(moduleStats.value).reduce((n, s) => n + s.count, 0));

/** 模块卡点击：可用的进工作台；未上线的只提示，不假装能用（spec B6） */
function enterModule(id: string): void {
  const def = MODULES.find((m) => m.id === id);
  if (!def) return;
  if (def.entry === 'coming') {
    status.value = `${def.name}模块在 M1b 上线；先在工作台里用空间与写作`;
    return;
  }
  view.value = id === 'writing' ? 'writing' : 'workspace';
}

/** 写作模式：AI 输入 → 复用既有 sendInstruction（等待模型/工具链，不改协议） */
async function writingSend(text: string): Promise<void> {
  await sendInstruction(text);
}

/** 写作模式：返回首页（编辑器实例不销毁，切回来内容还在） */
function exitWriting(): void {
  view.value = 'home';
}

/** 空间浏览浮层（M1a-2）：全屏、只读预览；要改再「用编辑器打开」 */
/** 今日聪明度快照（主进程算；同一天幂等） */
const smartness = ref<SmartnessView | null>(null);

const spaceOpen = ref(false);

function openSpace(): void {
  spaceOpen.value = true;
}

/** 从空间浏览进编辑器：关浮层、切工作台、走既有 openTreeFile（含 04-article 的 bundle 分支） */
async function openFromSpace(filePath: string): Promise<void> {
  spaceOpen.value = false;
  view.value = 'workspace';
  await openTreeFile(filePath);
}

/** 修改授权：授权模型（三级×三范围×三时长）在 M1c，这里先如实说明，不假装已开 */
function grantSpaceFile(filePath: string): void {
  status.value = `修改授权在 M1c 上线：${filePath.split('/').pop() ?? ''}（当前只读预览）`;
}
/** 最近一次应用的路径（用于撤销） */
const lastAppliedPath = ref<string | null>(null);
/** 记忆.md 用 Markdown 源码编辑（TipTap 不支持表格，富文本会把表格压平） */
const rawMode = ref(false);
const rawContent = ref('');
const rawReadonly = ref(false);
let rawTimer: ReturnType<typeof setTimeout> | null = null;
const workspaceScaffold = ref<ScaffoldView[]>([]);
const onboarding = ref<'none' | 'language' | 'directory' | 'ready'>('none');
const onboardingLocale = ref<'zh-CN' | 'en-US'>(
  (navigator.language ?? '').toLowerCase().startsWith('en') ? 'en-US' : 'zh-CN',
);
const pickedDir = ref<string | null>(null);
const onboardingBusy = ref(false);
const onboardingError = ref<string | null>(null);

const settingsOpen = ref(false);
const settingsSaving = ref(false);
const settingsMsg = ref<string | null>(null);
const settings = ref<SettingsView | null>(null);
const settingsForm = reactive({
  credentialMode: 'platform' as 'platform' | 'own',
  baseUrl: '',
  model: '',
  token: '',
  trialQuotaTokens: 200_000,
  indexRootsText: '',
});
const usage = ref<{ total: number; remaining: number; quota: number; ledger?: { calls: number; promptTokens: number; completionTokens: number } } | null>(null);

function formatTokens(n: number | null | undefined): string {
  const v = Math.max(0, Math.floor(Number(n ?? 0)));
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 10_000) return `${Math.round(v / 1000)}k`;
  if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return String(v);
}

function aiReadLabel(e: ScaffoldView): string {
  return e.ai === 'none' ? '—' : '✓';
}
function aiWriteLabel(e: ScaffoldView): string {
  return e.ai === 'write' ? '可直接写' : e.ai === 'propose-write' ? '提议→确认' : '—';
}

function chooseOnboardingLocale(locale: 'zh-CN' | 'en-US'): void {
  onboardingLocale.value = locale;
  onboarding.value = 'directory';
}

async function pickWorkspaceDir(): Promise<void> {
  onboardingError.value = null;
  try {
    const res = await window.desktopAPI.workspace.pickDirectory();
    if (!res.ok) {
      if (!res.canceled) onboardingError.value = res.error ?? '没有选到目录';
      return;
    }
    pickedDir.value = res.path ?? null;
  } catch (err) {
    onboardingError.value = (err as Error).message;
  }
}

async function initWorkspaceNow(): Promise<void> {
  if (!pickedDir.value || onboardingBusy.value) return;
  onboardingBusy.value = true;
  onboardingError.value = null;
  try {
    const res = await window.desktopAPI.workspace.init({
      root: pickedDir.value,
      locale: onboardingLocale.value,
    });
    if (!res.ok) {
      onboardingError.value = res.error ?? '初始化失败';
      return;
    }
    workspace.value = (res.workspace as WorkspaceView) ?? null;
    workspaceScaffold.value = (res.scaffold as ScaffoldView[]) ?? [];
    onboarding.value = 'ready';
  } catch (err) {
    onboardingError.value = (err as Error).message;
  } finally {
    onboardingBusy.value = false;
  }
}

async function finishOnboarding(): Promise<void> {
  onboarding.value = 'none';
  appStatus.value = await window.desktopAPI.app.status();
  await refreshBundles();
  if (workspace.value) {
    push('system', `空间已就绪：${workspace.value.spaceRoot}`);
    status.value = `空间：${workspace.value.name}`;
  }
}

function dismissProposal(): void {
  proposal.value = null;
}

async function applyProposal(): Promise<void> {
  const p = proposal.value;
  if (!p || proposalBusy.value) return;
  if (!p.docPath) {
    push('error', '没有打开的文稿，无法应用修改');
    return;
  }
  proposalBusy.value = true;
  try {
    // 🔴 必须转成纯对象：p 来自响应式 ref，Proxy 过不了 IPC 的结构化克隆
    //    （实测报 "An object could not be cloned."）
    const pendingIdx = p.edits.map((_, i) => i).filter((i) => (editStates.value[i] ?? 'pending') === 'pending');
    if (pendingIdx.length === 0) {
      proposal.value = null;
      return;
    }
    const edits = pendingIdx.map((i) => ({ find: p.edits[i].find, replace: p.edits[i].replace }));
    const res = await window.desktopAPI.artifact.apply({ path: p.docPath, edits });
    if (!res.ok || res.content === undefined) {
      push('error', `应用失败：${res.error ?? '未知原因'}`);
      return;
    }
    if (rawMode.value) {
      rawContent.value = res.content;
      await rawSaveNow();
    } else {
      loadingDoc = true;
      editor.value?.commands.setContent(mdToHtml(res.content));
      setTimeout(() => {
        loadingDoc = false;
      }, 0);
    }
    dirty.value = false;
    currentFilePath.value = p.docPath;
    lastAppliedPath.value = p.docPath;
    for (const i of pendingIdx) editStates.value[i] = 'accepted';
    const appliedCount = pendingIdx.length;
    proposal.value = null;
    status.value = `已应用 ${appliedCount} 处修改（可撤销）`;
  } catch (err) {
    push('error', `应用失败：${(err as Error).message}`);
  } finally {
    proposalBusy.value = false;
  }
}

async function undoApply(): Promise<void> {
  const target = lastAppliedPath.value;
  if (!target) return;
  try {
    const res = await window.desktopAPI.artifact.undo({ path: target });
    if (!res.ok || res.content === undefined) {
      push('error', `撤销失败：${res.error ?? '未知原因'}`);
      return;
    }
    if (rawMode.value) {
      rawContent.value = res.content;
      await rawSaveNow();
    } else {
      loadingDoc = true;
      editor.value?.commands.setContent(mdToHtml(res.content));
      setTimeout(() => {
        loadingDoc = false;
      }, 0);
    }
    dirty.value = false;
    lastAppliedPath.value = null;
    status.value = '已撤销修改';
  } catch (err) {
    push('error', `撤销失败：${(err as Error).message}`);
  }
}

/** 应用后把新内容装回编辑器（rawMode 走源码） */
async function reloadDocContent(content: string): Promise<void> {
  if (rawMode.value) {
    rawContent.value = content;
    await rawSaveNow();
    return;
  }
  loadingDoc = true;
  editor.value?.commands.setContent(mdToHtml(content));
  setTimeout(() => {
    loadingDoc = false;
  }, 0);
}

/** 全部处理完（没有 pending/stale）就收起提案卡 */
function resolveProposalIfDone(): void {
  const left = editStates.value.some((st) => st === 'pending' || st === 'stale');
  if (!left) proposal.value = null;
}

/** 点刻度：滚到该段并选中开头，让用户看见上下文 */
function jumpToEdit(key: string): void {
  const marker = changeMarkers.value.find((m) => m.key === key);
  const ed = editor.value;
  if (!marker || !ed) return;
  const doc = ed.state.doc;
  let pos = 0;
  for (let i = 0; i < doc.childCount && i < marker.paraIndex; i += 1) pos += doc.child(i).nodeSize;
  ed.chain().focus().setTextSelection(Math.min(pos + 1, doc.content.size)).scrollIntoView().run();
}

/** 接受一处（同段合并时按组处理） */
async function acceptEditGroup(key: string): Promise<void> {
  const marker = changeMarkers.value.find((m) => m.key === key);
  const p = proposal.value;
  if (!p || !marker || proposalBusy.value) return;
  if (marker.status === 'stale') {
    push('error', '这处改动定位失效（原文已变），请让 AI 重新生成');
    return;
  }
  const idxs = marker.indices.filter((i) => (editStates.value[i] ?? 'pending') === 'pending');
  if (idxs.length === 0) return;
  const docPath = p.docPath ?? currentFilePath.value ?? null;
  if (!docPath) {
    push('error', '没有打开的文稿，无法应用修改');
    return;
  }
  proposalBusy.value = true;
  try {
    const edits = idxs.map((i) => ({ find: p.edits[i].find, replace: p.edits[i].replace }));
    const res = await window.desktopAPI.artifact.apply({ path: docPath, edits });
    if (!res.ok || res.content === undefined) {
      for (const i of idxs) editStates.value[i] = 'stale';
      push('error', `应用失败：${res.error ?? '原文已变'}`);
      return;
    }
    await reloadDocContent(res.content);
    dirty.value = false;
    currentFilePath.value = docPath;
    lastAppliedPath.value = docPath;
    for (const i of idxs) editStates.value[i] = 'accepted';
    status.value = `已接受 ${idxs.length} 处改动（可撤销）`;
    resolveProposalIfDone();
  } catch (err) {
    push('error', `应用失败：${(err as Error).message}`);
  } finally {
    proposalBusy.value = false;
  }
}

/** 拒绝一处（只改状态，不碰磁盘） */
function rejectEditGroup(key: string): void {
  const marker = changeMarkers.value.find((m) => m.key === key);
  if (!marker) return;
  for (const i of marker.indices) {
    if ((editStates.value[i] ?? 'pending') === 'pending') editStates.value[i] = 'rejected';
  }
  status.value = `已拒绝 ${marker.indices.length} 处改动`;
  resolveProposalIfDone();
}

/** 全部拒绝 */
function rejectAllEdits(): void {
  editStates.value = editStates.value.map(() => 'rejected' as EditStatus);
  proposal.value = null;
  status.value = '已拒绝全部改动';
}

function prefillSelectionRewrite(): void {
  if (!selectionText.value) return;
  instruction.value = `请用 artifact_propose 改写选中这段（保持原意、更精炼，不要整篇重写）：\n\n${selectionText.value}`;
  void nextTick(() => composerEl.value?.focus());
}

async function loadAuth(): Promise<void> {
  try {
    auth.value = await window.desktopAPI.auth.status();
  } catch {
    // 账号读取失败按未登录处理
  }
}

function openAuth(mode?: 'login' | 'register'): void {
  authMode.value = mode ?? 'login';
  authError.value = null;
  authPassword.value = '';
  authUsername.value = auth.value.username ?? '';
  loginOpen.value = true;
  userMenuOpen.value = false;
}

async function submitAuth(): Promise<void> {
  if (authBusy.value) return;
  authBusy.value = true;
  authError.value = null;
  try {
    const payload = { username: authUsername.value.trim(), password: authPassword.value };
    const res =
      authMode.value === 'login'
        ? await window.desktopAPI.auth.login(payload)
        : await window.desktopAPI.auth.register(payload);
    if (!res.ok) {
      authError.value = res.error ?? '操作失败';
      return;
    }
    await loadAuth();
    loginOpen.value = false;
    authPassword.value = '';
    status.value = `已登录：${authName.value}`;
  } catch (err) {
    authError.value = (err as Error).message;
  } finally {
    authBusy.value = false;
  }
}

async function submitWechat(): Promise<void> {
  if (authBusy.value) return;
  authBusy.value = true;
  authError.value = null;
  try {
    const res = await window.desktopAPI.auth.wechatLogin();
    if (!res.ok) {
      authError.value = res.error ?? '微信登录失败';
      return;
    }
    await loadAuth();
    loginOpen.value = false;
    status.value = `已登录：${authName.value}`;
  } catch (err) {
    authError.value = (err as Error).message;
  } finally {
    authBusy.value = false;
  }
}

async function logoutAuth(): Promise<void> {
  await window.desktopAPI.auth.logout();
  await loadAuth();
  userMenuOpen.value = false;
  status.value = '已退出登录';
}

async function loadMemories(): Promise<void> {
  try {
    const res = await window.desktopAPI.memory.list();
    if (res.ok) {
      memoryActive.value = (res.active as MemoryEntry[]) ?? [];
      memoryPending.value = (res.pending as MemoryEntry[]) ?? [];
    }
  } catch {
    // 记忆读取失败不影响主流程
  }
}

async function decideMemory(m: MemoryEntry, action: 'confirm' | 'reject' | 'forget'): Promise<void> {
  if (memoryBusy.value) return;
  memoryBusy.value = true;
  try {
    const res =
      action === 'confirm'
        ? await window.desktopAPI.memory.confirm({ id: m.id })
        : action === 'reject'
          ? await window.desktopAPI.memory.reject({ id: m.id })
          : await window.desktopAPI.memory.forget({ id: m.id });
    if (!res.ok) push('error', '记忆操作失败');
    await loadMemories();
  } finally {
    memoryBusy.value = false;
  }
}

function scheduleRawSave(): void {
  if (rawReadonly.value || !currentFilePath.value) return;
  if (rawTimer) clearTimeout(rawTimer);
  rawTimer = setTimeout(() => {
    void rawSaveNow();
  }, 800);
}

async function rawSaveNow(): Promise<void> {
  const target = currentFilePath.value;
  if (!target) return;
  try {
    const res = await window.desktopAPI.doc.save({ path: target, content: rawContent.value });
    if (res.ok) {
      dirty.value = false;
      autosaveAt.value = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      autosaveError.value = null;
    } else {
      autosaveError.value = res.error ?? '保存失败';
    }
  } catch (err) {
    autosaveError.value = (err as Error).message;
  }
}

async function loadWorkspaceTree(): Promise<void> {
  try {
    const res = await window.desktopAPI.workspace.tree();
    if (!res.ok) return;
    treeNodes.value = (res.nodes as TreeNode[]) ?? [];
    expandedTree.value = new Set(
      treeNodes.value.filter((n) => n.type === 'dir').map((n) => n.path),
    );
  } catch {
    // 文件树读取失败不影响主流程
  }
}

function toggleTreeDir(path: string): void {
  const next = new Set(expandedTree.value);
  if (next.has(path)) next.delete(path);
  else next.add(path);
  expandedTree.value = next;
}

async function openTreeFile(path: string): Promise<void> {
  productsOpen.value = false;
  if (path.includes('/04-article/')) {
    await openBundle(path);
    return;
  }
  const res = await window.desktopAPI.doc.openPath({ path });
  if (!res.ok || res.content === undefined) {
    push('error', `打开失败：${res.error ?? '未知原因'}`);
    return;
  }
  rawMode.value = false;
  const content = String(res.content ?? '');
  currentBundle.value = null;
  currentDraftVersion.value = null;
  // 记忆.md 是 DB 的投影，只读打开（要改走记忆面板）
  const memoryPath = workspace.value ? `${workspace.value.spaceRoot}/${workspace.value.paths['memory'] ?? ''}` : '';
  if (memoryPath.length > 0 && path === memoryPath) {
    rawMode.value = true;
    rawReadonly.value = true;
    rawContent.value = content;
    currentFilePath.value = null;
    status.value = '记忆账本（由记忆面板自动生成，只读）';
    void loadConversationFor(null);
    return;
  }
  rawReadonly.value = false;
  rawMode.value = false;
  loadingDoc = true;
  editor.value?.commands.setContent(mdToHtml(content));
  setTimeout(() => {
    loadingDoc = false;
  }, 0);
  status.value = `已打开：${path}`;
  currentFilePath.value = path;
  void loadConversationFor(`file:${path}`);
}

async function decideApproval(m: ChatMessage, decision: 'approve' | 'reject'): Promise<void> {
  if (!m.approvalId || m.approvalDecision) return;
  try {
    const res = await window.desktopAPI.approval.decide({ id: m.approvalId, decision });
    if (res.ok) {
      m.approvalDecision = decision === 'approve' ? 'approved' : 'rejected';
    } else {
      push('error', `审批失败：${res.error ?? '未知原因'}`);
    }
  } catch (err) {
    push('error', `审批失败：${(err as Error).message}`);
  }
}

function boldSelection(): void {
  editor.value?.chain().focus().toggleBold().run();
}

function clearSelection(): void {
  const ed = editor.value;
  if (!ed) return;
  ed.chain().focus().setTextSelection(ed.state.selection.to).run();
  selectionText.value = '';
}

async function newConversation(): Promise<void> {
  try {
    const res = await window.desktopAPI.conversation.new(
      currentScope.value ? { bundleId: currentScope.value } : {},
    );
    const conv = (res.conversation as { id?: string } | undefined) ?? undefined;
    conversationId.value = conv?.id ?? null;
    messages.value = [];
  } catch (err) {
    push('error', `新建对话失败：${(err as Error).message}`);
  }
}

async function refreshUsage(): Promise<void> {
  try {
    const res = await window.desktopAPI.usage.get();
    if (res.ok) {
      usage.value = {
        total: res.total ?? 0,
        remaining: res.remaining ?? 0,
        quota: res.quota ?? 0,
        ...(res.ledger
          ? {
              ledger: {
                calls: res.ledger.calls,
                promptTokens: res.ledger.promptTokens,
                completionTokens: res.ledger.completionTokens,
              },
            }
          : {}),
      };
    }
  } catch {
    // 计量不可用不影响主流程
  }
}

async function openSettings(): Promise<void> {
  settingsOpen.value = true;
  settingsMsg.value = null;
  const res = await window.desktopAPI.settings.get();
  const view = res.settings;
  if (view) {
    settings.value = view;
    settingsForm.credentialMode = view.credentialMode;
    settingsForm.baseUrl = view.baseUrl;
    settingsForm.model = view.model;
    settingsForm.token = '';
    settingsForm.trialQuotaTokens = view.trialQuotaTokens;
    settingsForm.indexRootsText = view.indexRoots.join('\n');
  }
  await refreshUsage();
}

async function saveSettings(): Promise<void> {
  settingsSaving.value = true;
  try {
    const res = await window.desktopAPI.settings.save({
      credentialMode: settingsForm.credentialMode,
      baseUrl: settingsForm.baseUrl.trim(),
      model: settingsForm.model.trim(),
      trialQuotaTokens: settingsForm.trialQuotaTokens,
      indexRoots: settingsForm.indexRootsText
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0),
      ...(settingsForm.token.trim().length > 0 ? { token: settingsForm.token.trim() } : {}),
    });
    if (!res.ok) {
      settingsMsg.value = `保存失败：${res.error ?? '未知原因'}`;
      return;
    }
    appStatus.value = await window.desktopAPI.app.status();
    await openSettings();
    settingsMsg.value = '已保存 · 下一回合生效';
  } catch (err) {
    settingsMsg.value = `保存失败：${(err as Error).message}`;
  } finally {
    settingsSaving.value = false;
  }
}

async function resetUsage(): Promise<void> {
  await window.desktopAPI.usage.reset();
  await refreshUsage();
  settingsMsg.value = '本机计量已重置';
}
/** 自动保存状态（标题栏可见，别让人猜内容有没有落盘） */
const autosaveAt = ref<string | null>(null);
const autosaveError = ref<string | null>(null);
let autosaveTimer: ReturnType<typeof setTimeout> | null = null;
/** 载入文档时会触发一次 update，别让它立刻回写 */
let loadingDoc = false;
const copiedKey = ref<string | null>(null);
/** 有未落盘修改（5s 恢复点的触发条件） */
const dirty = ref(false);
/** 打开草稿时发现的、比正文新的恢复点 */
const recoveryOffer = ref<{ path: string; mtime: string; content: string } | null>(null);
let recoveryTimer: ReturnType<typeof setInterval> | null = null;
/** 消息区最多显示多少条（超出折叠；展开是视图层行为，不删数据） */
const CHAT_FOLD_LIMIT = 200;
const chatExpanded = ref(false);
/** 最近一条用户指令：错误重试时直接重发它 */
const lastInstruction = ref<string | null>(null);

let seq = 0;
let unsub: (() => void) | null = null;
let assistantId: number | null = null;
let reasoningId: number | null = null;

const currentPack = computed(() => packs.value.find((p) => p.active));
const TOKEN_SOURCE_LABEL: Record<string, string> = {
  env: '环境变量',
  'llm-env': 'env_config/llm.env',
  config: 'config.json',
  none: '无',
};

const tokenSourceLabel = computed(() => {
  const src = appStatus.value?.tokenSource ?? 'none';
  return TOKEN_SOURCE_LABEL[src] ?? src;
});

const foldedChat = computed(() => foldMessages(messages.value, CHAT_FOLD_LIMIT, chatExpanded.value));

/** assistant 消息按白名单 Markdown 渲染（HTML 已在 core 里转义，v-html 只吃我们生成的标签） */
function mdHtml(m: ChatMessage): string {
  return renderMarkdown(m.text).html;
}

function cardStatusLabel(status: 'running' | 'ok' | 'fail'): string {
  return status === 'running' ? '进行中' : status === 'ok' ? '成功' : '失败';
}

const currentScope = computed<string | null>(() => {
  if (currentBundle.value) return `bundle:${currentBundle.value}`;
  if (currentFilePath.value) return `file:${currentFilePath.value}`;
  return null;
});

/** 切文档时切会话：有该文档的历史就恢复，没有就清空（首条消息时创建并绑定） */
async function loadConversationFor(scope: string | null): Promise<void> {
  conversationId.value = null;
  messages.value = [];
  lastInstruction.value = null;
  if (!scope) return;
  try {
    const res = await window.desktopAPI.conversation.forScope({ scope });
    const conv = (res.conversation as StoredConversation | null) ?? null;
    if (conv && conv.messages.length > 0) {
      conversationId.value = conv.id;
      const restored: ChatMessage[] = [];
      for (const m of conv.messages) {
        for (const card of m.cards ?? []) {
          if (card.kind === 'tool') {
            restored.push({
              id: ++seq,
              role: 'tool',
              text: `← ${card.name} ${card.ok ? '成功' : '失败'} · as_of ${card.as_of}`,
              card: {
                title: card.name,
                status: card.ok ? 'ok' : 'fail',
                ...(card.input ? { input: card.input } : {}),
                ...(card.output ? { output: card.output } : {}),
                asOf: card.as_of,
              },
            });
          } else {
            restored.push({
              id: ++seq,
              role: 'proposal',
              text: '',
              proposal: {
                edits: card.edits,
                ...(card.reason ? { reason: card.reason } : {}),
                ...(card.docPath ? { docPath: card.docPath } : {}),
              },
            });
          }
        }
        if (m.role === 'user') restored.push({ id: ++seq, role: 'user', text: m.content });
        else if (m.content) restored.push({ id: ++seq, role: 'assistant', text: m.content });
      }
      messages.value = restored;
    } else if (conv) {
      conversationId.value = conv.id;
    }
  } catch {
    // 读取失败按空会话处理
  }
}

const currentBundleName = computed(() => {
  const b = bundles.value.find((x) => x.dir === currentBundle.value);
  return b ? (b.title ?? bundleTitle(b)) : null;
});

/** 标题就地编辑（显示名来自 manifest.task；目录名不动，避免路径漂移） */
const editingTitle = ref(false);
const titleDraft = ref('');
const titleSaving = ref(false);
const titleInput = ref<HTMLInputElement | null>(null);

function startEditTitle(): void {
  if (!currentBundle.value || titleSaving.value) return;
  titleDraft.value = currentBundleName.value ?? '';
  editingTitle.value = true;
  void nextTick(() => {
    titleInput.value?.focus();
    titleInput.value?.select();
  });
}

function cancelTitle(): void {
  editingTitle.value = false;
}

/** 只改第一个 heading 的文字（保留其它节点）；没有 heading 就在开头插一个 */
function setHeadingTitle(title: string): void {
  const ed = editor.value;
  if (!ed) return;
  const { state, view } = ed;
  let pos = -1;
  state.doc.forEach((child, offset) => {
    if (pos >= 0) return;
    if (child.type.name === 'heading') pos = offset;
  });
  if (pos >= 0) {
    const node = state.doc.nodeAt(pos);
    if (node) {
      const tr = state.tr.replaceWith(pos + 1, pos + node.nodeSize - 1, state.schema.text(title));
      view.dispatch(tr);
      return;
    }
  }
  ed.chain()
    .insertContentAt(0, { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: title }] })
    .run();
}

async function commitTitle(): Promise<void> {
  if (!editingTitle.value) return;
  const dir = currentBundle.value;
  const title = titleDraft.value.trim();
  const previous = currentBundleName.value ?? '';
  editingTitle.value = false;
  if (!dir || title.length === 0 || title === previous) return;
  titleSaving.value = true;
  try {
    const res = await window.desktopAPI.doc.bundleTitle({ dir, title });
    if (!res.ok) {
      push('error', `改标题失败：${res.error ?? '未知原因'}`);
      return;
    }
    setHeadingTitle(title);
    await autosaveNow();
    await refreshBundles();
    push('system', `标题已改为「${title}」`);
  } finally {
    titleSaving.value = false;
  }
}

/** 输入框上方的快捷命令（点一下填进输入框，不直接发 —— 路径/代码还要人补） */
const QUICK_COMMANDS = ['/read', '/index', '/search', '/quote', '/flow', '/notice', '/dragon', '/report'];

function quickCommand(cmd: string): void {
  instruction.value = `${cmd} `;
  void nextTick(() => composerEl.value?.focus());
}

/** `2026-12-10-未命名研究-0914` → `未命名研究 · 09:14`（目录名够长，列表里只留能认的） */
function bundleTitle(b: { name: string }): string {
  const m = /^\d{4}-\d{2}-\d{2}-(.+)-(\d{4})$/.exec(b.name);
  if (!m) return b.name;
  const hhmm = m[2] ?? '';
  return `${m[1] ?? b.name} · ${hhmm.slice(0, 2)}:${hhmm.slice(2)}`;
}

function mtimeLabel(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const today = new Date();
  if (d.toDateString() === today.toDateString()) {
    return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  }
  return `${d.getMonth() + 1}-${d.getDate()}`;
}

function push(role: ChatMessage['role'], text: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  const msg: ChatMessage = { id: ++seq, role, text, ...extra };
  messages.value.push(msg);
  void scrollChat();
  return msg;
}

function appendReasoning(text: string): void {
  if (reasoningId === null) reasoningId = push('reasoning', '').id;
  const msg = messages.value.find((m) => m.id === reasoningId);
  if (msg) msg.text += text;
  void scrollChat();
}

function appendToken(text: string): void {
  if (assistantId === null) assistantId = push('assistant', '').id;
  const msg = messages.value.find((m) => m.id === assistantId);
  if (msg) msg.text += text;
  void scrollChat();
}

async function scrollChat(): Promise<void> {
  await nextTick();
  const el = chatEl.value;
  if (el) el.scrollTop = el.scrollHeight;
}

function dispatch(e: AgentEvent): void {
  agentState.value = reducer(agentState.value, e);
}

function previewOf(data: unknown): string {
  if (typeof data !== 'object' || data === null) return String(data);
  const d = data as Record<string, unknown>;
  // 行情：一行摘要（含来源 / 数据日 / as_of），比 JSON 好读
  if (typeof d['summary'] === 'string') return String(d['summary']).slice(0, 400);
  // 检索：命中条数 + 首条为什么命中
  if (Array.isArray(d['hits'])) {
    const hits = d['hits'] as Array<Record<string, unknown>>;
    const first = hits[0];
    return `${hits.length} 条命中${first ? ` · 首条：${String(first['why'] ?? '').slice(0, 120)}` : ''}`;
  }
  if (typeof d['preview'] === 'string') {
    const lines = d['preview'].split('\n').slice(0, 4).join('\n');
    return `${String(d['path'] ?? '')} · ${String(d['lineCount'] ?? '?')} 行\n${lines}`;
  }
  return JSON.stringify(d).slice(0, 240);
}

function handleEvent(ev: AiEvent): void {
  switch (ev.type) {
    case 'intent':
      push('system', `意图通道：${ev.via ?? 'unknown'}`);
      break;
    case 'token':
      appendToken(ev.text);
      break;
    case 'reasoning':
      appendReasoning(ev.text);
      break;
    case 'tool_call':
      push('tool', `→ 调用工具 ${ev.name}`, {
        callId: ev.callId,
        card: { title: ev.name, status: 'running', input: JSON.stringify(ev.input, null, 2) },
      });
      break;
    case 'tool_result': {
      const target = messages.value.find((m) => m.callId === ev.callId);
      const head = ev.ok
        ? `← ${ev.name} 成功 · as_of ${ev.as_of}`
        : `← ${ev.name} 失败：${ev.error ?? '未知'} · as_of ${ev.as_of}`;
      const dataPath =
        typeof ev.data === 'object' && ev.data !== null ? (ev.data as Record<string, unknown>)['path'] : undefined;
      const evidence = ev.ok ? evidenceFromToolResult(ev.name, ev.data, ev.as_of) : null;
      const output = ev.ok ? previewOf(ev.data) : (ev.error ?? '未知错误');
      if (target) {
        target.text = head;
        target.meta = output;
        target.card = {
          title: target.card?.title ?? ev.name,
          status: ev.ok ? 'ok' : 'fail',
          ...(target.card?.input ? { input: target.card.input } : {}),
          output,
          asOf: ev.as_of,
        };
        if (typeof dataPath === 'string') target.path = dataPath;
        if (evidence) target.evidence = evidence;
      } else {
        push('tool', head, {
          callId: ev.callId,
          card: { title: ev.name, status: ev.ok ? 'ok' : 'fail', output, asOf: ev.as_of },
          ...(typeof dataPath === 'string' ? { path: dataPath } : {}),
          ...(evidence ? { evidence } : {}),
        });
      }
      if (ev.name === 'memory.propose') {
        void loadMemories();
  void loadAuth();
        if (ev.ok) {
          push('system', '已提议一条长期记忆；到顶栏「记忆」点击确认后，才会在之后的对话里生效。');
        }
      }
      break;
    }
    case 'approval_required': {
      const target = messages.value.find((m) => m.callId === ev.callId);
      if (target) {
        target.approvalId = ev.approvalId;
        target.approvalRisk = ev.risk;
      } else {
        push('tool', `等待审批：${ev.name}`, {
          callId: ev.callId,
          approvalId: ev.approvalId,
          approvalRisk: ev.risk,
          card: { title: ev.name, status: 'running', input: JSON.stringify(ev.input, null, 2) },
        });
      }
      break;
    }
    case 'citation':
      push('system', `引用：${ev.citation.title ?? ev.citation.docId ?? '未知来源'}`);
      break;
    case 'artifact_candidate':
      push('system', `产物候选：${ev.kind}${ev.title ? ` · ${ev.title}` : ''}`);
      break;
    case 'usage':
      push(
        'system',
        `用量：prompt ${ev.promptTokens ?? '-'} / completion ${ev.completionTokens ?? '-'}${ev.estimated ? '（估算）' : ''}`,
      );
      void refreshUsage();
      break;
    case 'error': {
      const failed = push('error', ev.message);
      failed.retryable = Boolean(lastInstruction.value);
      busy.value = false;
      agentState.value = AgentState.Idle;
      break;
    }
    case 'artifact_proposal': {
      const p = ev.proposal;
      const edits = p && Array.isArray(p.edits)
        ? p.edits
            .filter((e) => e && typeof e.find === 'string' && typeof e.replace === 'string')
            .map((e) => ({ find: e.find, replace: e.replace }))
        : [];
      if (edits.length > 0) {
        proposal.value = {
          edits,
          ...(typeof p?.reason === 'string' ? { reason: p.reason } : {}),
          ...(typeof p?.docPath === 'string' ? { docPath: p.docPath } : {}),
        };
      }
      break;
    }
    case 'info': {
      const data =
        typeof ev.data === 'object' && ev.data !== null ? (ev.data as Record<string, unknown>) : {};
      if (ev.kind === 'conversation' && typeof data['conversationId'] === 'string') {
        conversationId.value = data['conversationId'];
        break;
      }
      const note = data['note'];
      push('system', typeof note === 'string' ? note : `info:${ev.kind}`);
      break;
    }
    case 'tool':
      push('system', `工具（旧协议）：${ev.name ?? ''}`);
      break;
    case 'done':
      // S1：回合结束直接回 Idle；「接受/落地」审批流（AcceptPending）在 S2 接入
      busy.value = false;
      agentState.value = AgentState.Idle;
      void refreshUsage();
  void loadMemories();
  void loadAuth();
      break;
  }
}

/** 全局快捷键处理器（⌘⇧O）；onBeforeUnmount 里移除，防重复注册 */
let hotkeyHandler: ((e: KeyboardEvent) => void) | null = null;

onMounted(async () => {
  editor.value = new Editor({
    extensions: [
      // StarterKit 自带 history 与 Yjs 冲突，必须关掉，由 Yjs UndoManager 接管撤销
      StarterKit.configure({ history: false }),
      Table.configure({ resizable: false }),
      TableRow,
      TableHeader,
      TableCell,
      Collaboration.configure({ document: ydoc }),
    ],
    content: '<p>产物区（真源）：新建文章后在「产物」下拉里切换，编辑会自动保存到 draft-v1.md。</p>',
  });
  editor.value.on('update', () => {
    if (loadingDoc) return;
    dirty.value = true;
    docRevision.value += 1;
    scheduleAutosave();
  });
  editor.value.on('selectionUpdate', () => {
    const ed = editor.value;
    if (!ed) return;
    const { from, to } = ed.state.selection;
    selectionText.value = from === to ? '' : ed.state.doc.textBetween(from, to, ' ').trim();
  });
  startRecoveryLoop();
  // M1a-2 空间浏览：⌘⇧O 随时打开（写作时不打断编辑器，浮层 v-if 覆盖）
  hotkeyHandler = (e: KeyboardEvent): void => {
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === 'o' || e.key === 'O')) {
      e.preventDefault();
      spaceOpen.value = !spaceOpen.value;
    }
  };
  window.addEventListener('keydown', hotkeyHandler);

  // 订阅主进程推送的事件；返回取消函数，卸载时调用（防重复订阅）
  unsub = window.desktopAPI.ai.onEvent(handleEvent);

  toolList.value = await window.desktopAPI.tool.list();
  await refreshBundles();
  packs.value = await window.desktopAPI.pack.list();
  appStatus.value = await window.desktopAPI.app.status();
  const tokenText = appStatus.value.tokenPresent
    ? `已配置（${tokenSourceLabel.value}）`
    : `未配置（查 ${appStatus.value.credentialPath ?? '~/env_config/llm.env'}）`;
  // 顶栏/状态栏右侧已经显示通道与 token，这里只留「就绪」与规模，避免一行里说三遍
  status.value = `就绪 · ${toolList.value.length} 个工具 · token ${tokenText}`;
  void refreshUsage();
  void loadMemories();
  void loadAuth();
  // 聪明度：主进程算好当天快照（缺数据时口径更低，不报错）
  try {
    const scoreRes = await window.desktopAPI.score.today();
    if (scoreRes.ok && scoreRes.snapshot) smartness.value = scoreRes.snapshot;
  } catch {
    smartness.value = null;
  }

  // 方寸空间：没有工作区且非冒烟 → 进首启引导
  const wsRes = await window.desktopAPI.workspace.get();
  if (wsRes.ok) {
    workspace.value = (wsRes.workspace as WorkspaceView | null) ?? null;
    workspaceScaffold.value = (wsRes.scaffold as ScaffoldView[]) ?? [];
    if (!workspace.value && !appStatus.value.smoke) onboarding.value = 'language';
    if (workspace.value) void loadWorkspaceTree();
  }
});

onBeforeUnmount(() => {
  if (hotkeyHandler) window.removeEventListener('keydown', hotkeyHandler);
  unsub?.();
  if (recoveryTimer) clearInterval(recoveryTimer);
  recoveryTimer = null;
  editor.value?.destroy();
});

async function send(): Promise<void> {
  const text = instruction.value.trim();
  if (!text || busy.value) return;
  editPending.value =
    Boolean(currentFilePath.value) &&
    /改|修改|调整|删除|删掉|去掉|替换|润色|精简|扩写|改写|格式|空行|间距|间隙|排版|缩短|压缩|加长|续写/.test(text);

  // `/read` 不带路径 → 弹系统文件选择，省得手打路径（手打容易把说明文字混进路径）
  if (/^\/read\s*$/.test(text)) {
    await openFilePicker();
    return;
  }

  // 工具类命令直接打工具（kb.index / kb.search / data.*），不走模型回合
  if (/^\/(index|search|quote|flow|notice|dragon|report)\b/.test(text)) {
    instruction.value = '';
    await runToolCommand(text);
    return;
  }

  instruction.value = '';
  await sendInstruction(text);
}

interface SearchHitView {
  path: string;
  snippet: string;
  why: string;
  citation: { locator: string };
}

interface FundFlowView {
  asOf?: string;
  dataEnd?: string | null;
  stale?: boolean;
  days?: number;
  acc?: number | null;
  summary?: string;
  warnings?: string[];
  gate?: { passed?: boolean; veto?: string[]; grade?: string | null; gradeLabel?: string | null; conclusion?: string };
  disclaimer?: string;
}

interface AnnouncementView {
  mode?: 'list' | 'detail';
  asOf?: string;
  count?: number;
  items?: Array<{ id: string; publishedAt: string; title: string }>;
  summary?: string;
  warnings?: string[];
}

interface QuoteOutputView {
  asOf?: string;
  sourceLabel?: string;
  tradeDate?: string | null;
  stale?: boolean;
  summary?: string;
  warnings?: string[];
  quotes?: Array<{ code: string; name: string; price: number | null; changePct: number | null }>;
}

interface DragonView {
  asOf?: string;
  listed?: boolean;
  recordCount?: number;
  records?: Array<{ date: string; netBuyYi: number; reason: string; close?: number | null }>;
  seats?: Array<{ name: string; buyYi: number; sellYi: number; appearances: number }>;
  warnings?: string[];
  summary?: string;
  disclaimer?: string;
}

interface ResearchView {
  mode?: 'list' | 'detail';
  asOf?: string;
  count?: number;
  totalReported?: number | null;
  items?: Array<{ id: string; title: string; institution: string; publishedAt: string; rating: string; typeStr: string }>;
  title?: string;
  publishedAt?: string | null;
  institution?: string;
  bodyChars?: number;
  truncated?: boolean;
  warnings?: string[];
  summary?: string;
  disclaimer?: string;
}

/** `/index` `/search` `/quote`：直接调用已注册工具，结果按可复制路径 / 引用坐标 / 数据时效渲染 */
async function runToolCommand(text: string): Promise<void> {
  push('user', text);
  busy.value = true;
  try {
    if (text.startsWith('/index')) {
      const target = text
        .replace(/^\/index\s*/, '')
        .trim()
        .replace(/^["'“「]+|["'”」]+$/g, '');
      push('tool', `→ 调用工具 kb.index${target ? `：${target}` : '（用 config.json 的 indexRoots）'}`);
      const res = await window.desktopAPI.tool.run({
        name: 'kb.index',
        input: target ? { path: target } : {},
      });
      if (!res.ok) {
        push('error', `索引失败：${res.error ?? '未知原因'}`);
        return;
      }
      const d = res.data as Record<string, unknown> | undefined;
      if (!d) {
        push('error', '索引返回空结果');
        return;
      }
      push(
        'assistant',
        `索引完成：扫描 ${String(d['scanned'])} 个文件 · 新索引 ${String(d['indexed'])} · 未变跳过 ${String(
          d['skipped'],
        )} · 块 ${String(d['chunks'])} · 耗时 ${String(d['durationMs'])}ms${d['truncated'] ? ' · 已达文件上限截断' : ''}`,
        { meta: `引用坐标示例：${String(d['root'])}/<文件>#L10-L18` },
      );
      if (Number(d['unsupported']) > 0) {
        push('system', `docx/pdf/xlsx 共 ${String(d['unsupported'])} 个只记了元数据（正文抽取在 M1）`);
      }
      return;
    }

    if (text.startsWith('/notice')) {
      const arg = text.replace(/^\/notice\s*/, '').trim();
      if (!arg) {
        push('system', '用法：/notice 600309（列表）｜/notice nos1225686083（全文）');
        return;
      }
      const isId = /^nos\d+$/i.test(arg);
      push('tool', `→ 调用工具 data.announcement：${arg}`);
      const res = await window.desktopAPI.tool.run({
        name: 'data.announcement',
        input: isId ? { id: arg } : { code: arg },
      });
      if (!res.ok) {
        push('error', `公告查询失败：${res.error ?? '未知原因'}`);
        return;
      }
      const d = res.data as AnnouncementView | undefined;
      if (!d?.summary) {
        push('error', '公告返回空结果');
        return;
      }
      const noticeEv = evidenceFromToolResult('data.announcement', res.data, res.as_of ?? '');
      push('assistant', d.summary, { meta: `as_of ${d.asOf ?? '-'}`, ...(noticeEv ? { evidence: noticeEv } : {}) });
      if (d.mode === 'list' && d.items?.length) {
        for (const it of d.items.slice(0, 8)) push('tool', `${it.publishedAt} · ${it.title}`, { meta: `id ${it.id}` });
      }
      if (d.warnings?.length) push('system', `注意：${d.warnings.join('；')}`);
      return;
    }

    if (text.startsWith('/dragon')) {
      const arg = text.replace(/^\/dragon\s*/, '').trim();
      if (!arg) {
        push('system', '用法：/dragon 002268（可加 --date 2026-12-09）');
        return;
      }
      const parts = arg.split(/\s+/);
      const code = parts[0] ?? '';
      const dateIdx = parts.indexOf('--date');
      const date = dateIdx >= 0 ? parts[dateIdx + 1] : undefined;
      push('tool', `→ 调用工具 data.dragon：${code}${date ? ` @ ${date}` : ''}`);
      const res = await window.desktopAPI.tool.run({
        name: 'data.dragon',
        input: { code, ...(date ? { date } : {}) },
      });
      if (!res.ok) {
        push('error', `龙虎榜失败：${res.error ?? '未知原因'}`);
        return;
      }
      const d = res.data as DragonView | undefined;
      if (!d?.summary) {
        push('error', '龙虎榜返回空结果');
        return;
      }
      const dragonEv = evidenceFromToolResult('data.dragon', res.data, res.as_of ?? '');
      push('assistant', d.summary, { meta: `as_of ${d.asOf ?? '-'}`, ...(dragonEv ? { evidence: dragonEv } : {}) });
      if (d.listed === false) push('system', '区间内未上龙虎榜：这是正常结果（没触发上榜条件），不是取数失败');
      for (const s of (d.seats ?? []).slice(0, 5)) {
        push('tool', `${s.name}：买 ${s.buyYi} 亿 / 卖 ${s.sellYi} 亿（上榜 ${s.appearances} 次）`);
      }
      push('system', d.disclaimer ?? '龙虎榜为交易所披露口径，不构成投资建议。');
      if (d.warnings?.length) push('system', `注意：${d.warnings.join('；')}`);
      return;
    }

    if (text.startsWith('/report')) {
      const arg = text.replace(/^\/report\s*/, '').trim();
      if (!arg) {
        push('system', '用法：/report 600519（列表）｜/report res849297670589（全文）');
        return;
      }
      const isId = /^res\d+$/i.test(arg);
      push('tool', `→ 调用工具 data.research：${arg}`);
      const res = await window.desktopAPI.tool.run({
        name: 'data.research',
        input: isId ? { id: arg } : { code: arg },
      });
      if (!res.ok) {
        push('error', `研报查询失败：${res.error ?? '未知原因'}`);
        return;
      }
      const d = res.data as ResearchView | undefined;
      if (!d?.summary) {
        push('error', '研报返回空结果');
        return;
      }
      const researchEv = evidenceFromToolResult('data.research', res.data, res.as_of ?? '');
      push('assistant', d.summary, { meta: `as_of ${d.asOf ?? '-'}`, ...(researchEv ? { evidence: researchEv } : {}) });
      if (d.mode === 'list') {
        for (const it of (d.items ?? []).slice(0, 8)) {
          push('tool', `${it.publishedAt || '未知日期'} · ${it.institution || '机构未知'}${it.rating ? ` · ${it.rating}` : ''}\n${it.title}`, {
            meta: `id ${it.id}`,
          });
        }
      } else {
        push(
          'system',
          `正文 ${d.bodyChars ?? 0} 字${d.truncated ? `（已截断到 ${(d.summary ?? '').length} 字级别，需要完整段落可以按 ID 再取）` : ''}`,
        );
      }
      push('system', d.disclaimer ?? '研报评级是卖方观点，不构成投资建议。');
      if (d.warnings?.length) push('system', `注意：${d.warnings.join('；')}`);
      return;
    }

    if (text.startsWith('/flow')) {
      const code = text.replace(/^\/flow\s*/, '').trim();
      if (!code) {
        push('system', '用法：/flow 600309');
        return;
      }
      push('tool', `→ 调用工具 data.fundflow：${code}`);
      const res = await window.desktopAPI.tool.run({ name: 'data.fundflow', input: { code } });
      if (!res.ok) {
        push('error', `资金流失败：${res.error ?? '未知原因'}`);
        return;
      }
      const d = res.data as FundFlowView | undefined;
      if (!d?.summary) {
        push('error', '资金流返回空结果');
        return;
      }
      const flowEv = evidenceFromToolResult('data.fundflow', res.data, res.as_of ?? '');
      push('assistant', d.summary, { meta: `as_of ${d.asOf ?? '-'}`, ...(flowEv ? { evidence: flowEv } : {}) });
      if (d.gate && d.gate.passed === false && d.gate.veto?.length) {
        for (const v of d.gate.veto) push('system', `⛔ ${v}`);
      }
      if (d.gate?.grade === 'C' || d.gate?.grade === 'D') push('system', `⚠️ 等级 ${d.gate.gradeLabel ?? d.gate.grade}：只观察，不构成推荐`);
      push('system', d.disclaimer ?? '以上是规则计算结果，不构成投资建议。');
      if (d.warnings?.length) push('system', `注意：${d.warnings.join('；')}`);
      return;
    }

    if (text.startsWith('/quote')) {
      const codes = text.replace(/^\/quote\s*/, '').trim();
      if (!codes) {
        push('system', '用法：/quote 600309（指数写 sh000001）');
        return;
      }
      push('tool', `→ 调用工具 data.quote：${codes}`);
      const res = await window.desktopAPI.tool.run({ name: 'data.quote', input: { codes } });
      if (!res.ok) {
        push('error', `行情失败：${res.error ?? '未知原因'}`);
        return;
      }
      const d = res.data as QuoteOutputView | undefined;
      if (!d?.quotes?.length) {
        push('error', `没有取到行情（${d?.warnings?.join('；') ?? '接口无数据'}）`);
        return;
      }
      // 数据时效是硬要求：摘要里已经带来源/数据日/as_of，stale 再单独提醒一次
      const quoteEv = evidenceFromToolResult('data.quote', res.data, res.as_of ?? '');
      push('assistant', d.summary ?? `${d.quotes.length} 条行情`, {
        meta: `as_of ${d.asOf ?? '-'}`,
        ...(quoteEv ? { evidence: quoteEv } : {}),
      });
      if (d.stale) push('system', `⚠️ 数据日 ${d.tradeDate ?? '未知'} 不是今天，按「数据时效」口径使用`);
      if (d.warnings?.length) push('system', `注意：${d.warnings.join('；')}`);
      return;
    }

    const query = text.replace(/^\/search\s*/, '').trim();
    if (!query) {
      push('system', '用法：/search <关键词>，例：/search 净息差');
      return;
    }
    const res = await window.desktopAPI.tool.run({ name: 'kb.search', input: { query } });
    if (!res.ok) {
      push('error', `检索失败：${res.error ?? '未知原因'}`);
      return;
    }
    const d = res.data as { hits?: SearchHitView[]; note?: string; tookMs?: number; asOf?: string } | undefined;
    const hits = d?.hits ?? [];
    if (hits.length === 0) {
      push('assistant', `没有命中「${query}」${d?.note ? `：${d.note}` : ''}`);
      return;
    }
    const searchEv = evidenceFromToolResult('kb.search', res.data, res.as_of ?? '');
    push('assistant', `命中 ${hits.length} 条（${d?.tookMs ?? 0}ms）`, {
      meta: `索引 as_of ${d?.asOf ?? '-'}`,
      ...(searchEv ? { evidence: searchEv } : {}),
    });
    for (const h of hits.slice(0, 8)) {
      push('tool', `${h.snippet}\n为什么：${h.why}`, { path: h.path, meta: h.citation.locator });
    }
  } catch (err) {
    push('error', `命令执行失败：${(err as Error).message}`);
  } finally {
    busy.value = false;
  }
}

async function sendInstruction(text: string, pickedPath?: string): Promise<void> {
  push('user', text);
  lastInstruction.value = text;
  if (pickedPath) push('system', `已选择文件：${pickedPath}`);
  assistantId = null;
  reasoningId = null;
  busy.value = true;
  dispatch({ type: 'AI_SUBMIT' });
  // 文风注入：只在 AI 回合加约束；工具命令走 runToolCommand，不经过这里
  const instruction = styleProfile.value ? composeWithStyle(text, styleProfile.value) : text;
  if (styleProfile.value) push('system', `文风注入：开（${styleProfile.value.avgSentenceChars} 字/句为基准）`);
  await window.desktopAPI.ai.run({
    instruction,
    // 🔴 必须发 Markdown 原文：getText() 会压平标题/引用标记，模型按纯文本提议后
    //    apply 在 .md 里找不到原文（实测「稿子里找不到这段原文」）。
    docSnapshot: rawMode.value ? rawContent.value : currentMarkdown(),
    ...(conversationId.value ? { conversationId: conversationId.value } : {}),
    ...(currentScope.value ? { bundleId: currentScope.value } : {}),
    ...(currentFilePath.value ? { docPath: currentFilePath.value } : {}),
    ...(selectionText.value ? { selection: selectionText.value } : {}),
    ...(currentPack.value ? { packId: currentPack.value.id } : {}),
  });
}

/** 错误重试：重发最近一条用户指令（不新增输入） */
function retryLast(): void {
  const text = lastInstruction.value;
  if (!text) return;
  void sendInstruction(text);
}

async function abortTurn(): Promise<void> {
  await window.desktopAPI.ai.abort();
  busy.value = false;
  agentState.value = AgentState.Idle;
}

function toHtml(text: string): string {
  return text
    .split('\n')
    .map((line) => `<p>${line.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>`)
    .join('');
}

async function openDoc(): Promise<void> {
  const res = await window.desktopAPI.doc.open();
  if (!res.ok || res.content === undefined) return;
  editor.value?.commands.setContent(toHtml(res.content));
  currentFilePath.value = res.path ?? null;
  dirty.value = false;
  void loadConversationFor(currentScope.value);
  void checkRecovery(currentFilePath.value);
  status.value = `已载入：${res.path ?? '(未知路径)'}`;
}

/** 编辑器 → Markdown（保存/自动保存共用；不能用 getText，会把标题列表压平） */
function currentMarkdown(): string {
  return docJsonToMarkdown(editor.value?.getJSON() ?? null);
}

/** 防抖自动保存：有当前草稿文件就写，没文件（占位态）就不写，避免在产物目录外落文件 */
function scheduleAutosave(): void {
  if (!currentFilePath.value) return;
  if (autosaveTimer) clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(() => {
    void autosaveNow();
  }, 800);
}

async function autosaveNow(attempt = 0): Promise<void> {
  const target = currentFilePath.value;
  if (!target || !editor.value) return;
  try {
    const res = await window.desktopAPI.doc.save({ path: target, content: currentMarkdown() });
    if (res.ok) {
      dirty.value = false;
      recoveryOffer.value = null;
      autosaveAt.value = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      autosaveError.value = null;
    } else {
      autosaveError.value = res.error ?? '自动保存失败（重试中）';
      scheduleSaveRetry(attempt);
    }
  } catch (err) {
    autosaveError.value = (err as Error).message;
    scheduleSaveRetry(attempt);
  }
}

/** 保存失败退避重试：0.8s → 1.6s → 3.2s，最多 3 次 */
function scheduleSaveRetry(attempt: number): void {
  if (attempt >= 3) return;
  setTimeout(() => {
    void autosaveNow(attempt + 1);
  }, 800 * 2 ** attempt);
}

/** 每 5s 写一份恢复点（只在有未落盘修改时） */
function startRecoveryLoop(): void {
  recoveryTimer = setInterval(() => {
    const target = currentFilePath.value;
    if (!dirty.value || !target || !editor.value) return;
    void window.desktopAPI.doc.recover({ path: target, content: currentMarkdown() });
  }, 5000);
}

/** 打开草稿后检查恢复点：只有比正文新才提示 */
async function checkRecovery(path: string | null): Promise<void> {
  recoveryOffer.value = null;
  if (!path) return;
  try {
    const res = await window.desktopAPI.doc.recoverCheck({ path });
    if (res.ok && res.exists && res.newer && typeof res.content === 'string' && typeof res.mtime === 'string') {
      recoveryOffer.value = { path, mtime: res.mtime, content: res.content };
    }
  } catch {
    // 恢复检测失败不影响打开草稿
  }
}

function timeLabel(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '未知时间' : d.toLocaleTimeString('zh-CN', { hour12: false });
}

async function restoreRecovery(): Promise<void> {
  const offer = recoveryOffer.value;
  if (!offer || !editor.value) return;
  loadingDoc = true;
  editor.value.commands.setContent(mdToHtml(offer.content));
  setTimeout(() => {
    loadingDoc = false;
  }, 0);
  recoveryOffer.value = null;
  dirty.value = true;
  await autosaveNow();
  push('system', `已恢复未保存内容（${timeLabel(offer.mtime)}）并保存`);
}

async function discardRecovery(): Promise<void> {
  const offer = recoveryOffer.value;
  if (!offer) return;
  await window.desktopAPI.doc.recoverClear({ path: offer.path });
  recoveryOffer.value = null;
  push('system', '已忽略恢复点');
}

/** 刷新产物列表（只列有 04-article/draft-v1.md 的 bundle） */
async function refreshBundles(): Promise<void> {
  try {
    bundles.value = await window.desktopAPI.doc.bundleList();
  } catch {
    bundles.value = [];
  }
}

/** 新建文章：在产物目录落一个 bundle（manifest + 草稿），并把草稿载入编辑器 */
async function newArticle(): Promise<void> {
  const task = (instruction.value.trim() || '未命名研究').slice(0, 60);
  const res = await window.desktopAPI.doc.bundleNew({ task });
  if (!res.ok || !res.path || res.content === undefined) {
    push('error', `新建文章失败：${res.error ?? '未知原因'}`);
    return;
  }
  instruction.value = '';
  rawMode.value = false;
  rawReadonly.value = false;
  loadingDoc = true;
  editor.value?.commands.setContent(mdToHtml(res.content));
  setTimeout(() => {
    loadingDoc = false;
  }, 0);
  currentFilePath.value = res.path;
  currentBundle.value = res.dir ?? null;
  currentDraftVersion.value = versionOfPath(res.path);
  dirty.value = false;
  recoveryOffer.value = null;
  await refreshDrafts();
  void loadConversationFor(res.dir ? `bundle:${res.dir}` : null);
  status.value = `新建产物：${res.dir ?? res.path}`;
  push('system', `已新建产物 bundle：${res.dir ?? ''}（草稿 ${res.path}）`);
  await refreshBundles();
}

/** 打开某稿；preferLatest=true 时若该 bundle 有更新版本则自动跳到最新（点「产物」下拉时的默认行为） */
async function openBundle(path: string, preferLatest = true): Promise<void> {
  const res = await window.desktopAPI.doc.bundleOpen({ path });
  if (!res.ok || res.content === undefined) {
    push('error', `打开产物失败：${res.error ?? '未知原因'}`);
    return;
  }
  rawMode.value = false;
  rawReadonly.value = false;
  loadingDoc = true;
  editor.value?.commands.setContent(mdToHtml(res.content));
  setTimeout(() => {
    loadingDoc = false;
  }, 0);
  currentFilePath.value = res.path ?? null;
  currentBundle.value = res.path ? res.path.split('/04-article/')[0] : null;
  currentDraftVersion.value = versionOfPath(res.path ?? null);
  await refreshDrafts();
  await loadVersions();
  dirty.value = false;
  proposal.value = null;
  lastAppliedPath.value = null;
  void loadConversationFor(currentScope.value);
  const latest = currentDrafts.value[currentDrafts.value.length - 1];
  if (preferLatest && latest && latest.path !== res.path) {
    await openBundle(latest.path, false);
    return;
  }
  void checkRecovery(res.path ?? null);
  status.value = `已载入产物：${res.path ?? ''}${currentDraftVersion.value ? `（v${currentDraftVersion.value}）` : ''}`;
}

/** `…/04-article/draft-v2.md` → 2 */
function versionOfPath(p: string | null): number | null {
  const m = /draft-v(\d+)\.md$/i.exec(p ?? '');
  return m ? Number(m[1]) : null;
}

/** 刷新当前 bundle 的稿列表（没有 bundle 就清空，不显示上一篇文章的稿） */
async function refreshDrafts(dir = currentBundle.value): Promise<void> {
  if (!dir) {
    currentDrafts.value = [];
    return;
  }
  try {
    const res = await window.desktopAPI.doc.draftList({ dir });
    currentDrafts.value = res.ok && res.drafts ? res.drafts : [];
  } catch {
    currentDrafts.value = [];
  }
}

/**
 * 另存新稿：先把当前编辑内容落盘（否则新稿会拿到上一次自动保存的旧内容），
 * 再让主进程 +1 版。稿号只增，旧稿不动。
 */
async function newDraftVersion(): Promise<void> {
  const dir = currentBundle.value;
  if (!dir) {
    push('system', '当前内容还不是产物 bundle：先点「新建文章」，再从那里另存新稿');
    return;
  }
  await autosaveNow();
  const seeded = currentFilePath.value?.includes('/04-article/')
    ? currentFilePath.value.split('/04-article/')[1]
    : undefined;
  const res = await window.desktopAPI.doc.draftNew({
    dir,
    content: currentMarkdown(),
    ...(seeded ? { seededFrom: `04-article/${seeded}` } : {}),
  });
  if (!res.ok || !res.path) {
    push('error', `另存新稿失败：${res.error ?? '未知原因'}`);
    return;
  }
  currentFilePath.value = res.path;
  currentDraftVersion.value = res.version ?? versionOfPath(res.path);
  await refreshDrafts();
  await refreshBundles();
  status.value = `新稿 v${res.version ?? '?'}：${res.path}`;
  push('system', `已另存为新稿 v${res.version ?? '?'}（旧稿保留，可在产物下拉里切回）：${res.path}`);
}

async function switchDraft(path: string): Promise<void> {
  if (!path || path === currentFilePath.value) return;
  await openBundle(path, false);
}

/** 事实核查：论断 → 证据块映射（纯本地，不调模型、不出网） */
function runFactcheck(): void {
  const result = factcheckMarkdown(currentMarkdown());
  factcheckResult.value = result;
  push('system', result.summary);
  for (const c of result.checks.filter((x) => x.status === 'unsupported').slice(0, 5)) {
    push('system', `❌ 无来源：${c.claim.text}\n   ${c.why}`);
  }
  if (result.total === 0) {
    push('system', '提示：正文里没有带单位的数字，也没有判据句 → 核查不到东西（这不是通过）。');
  }
}

/** 把核查结果作为一节插到文章末尾（随自动保存落盘） */
function insertFactcheck(): void {
  const result = factcheckResult.value;
  if (!result || !editor.value) return;
  const end = editor.value.state.doc.content.size;
  editor.value.chain().focus().insertContentAt(end, mdToHtml(formatFactcheckMarkdown(result))).run();
  push('system', '已把事实核查结果插入文章末尾（会随自动保存落盘）');
}

/** 文风画像：样本不足时不当作有画像（避免注入一堆 0 指标） */
function captureStyle(): void {
  const profile = analyzeStyle(currentMarkdown());
  push('system', formatStyleSummary(profile));
  if (profile.chars < 120) {
    styleProfile.value = null;
    push('system', '样本不足 120 字：先写够一段，再点「文风画像」。');
    return;
  }
  styleProfile.value = profile;
  push('system', '文风注入已开：下一条 AI 指令会带上这组写作约束（工具命令不受影响）。');
}

function clearStyle(): void {
  styleProfile.value = null;
  push('system', '文风注入已关闭');
}

/** 数据证据 → 插到产物区末尾（带来源与 as_of，不改写原文） */
function insertEvidence(msg: ChatMessage): void {
  if (!msg.evidence || !editor.value) return;
  const html = evidenceToHtml(msg.evidence);
  const end = editor.value.state.doc.content.size;
  editor.value.chain().focus().insertContentAt(end, html).run();
  push('system', `已插入证据（${msg.evidence.kind}，as_of ${msg.evidence.asOf}）`);
}

/** Markdown → 编辑器 HTML（与聊天渲染同源，支持粗体/斜体/行内代码/链接） */
function mdToHtml(md: string): string {
  // 产物可能很长，不能用聊天默认的 20000 字上限
  return renderMarkdown(md, { maxChars: 5_000_000 }).html;
}

/** 当前产物 bundle 的绝对路径（版本目录挂在它下面） */
function currentBundlePath(): string | null {
  const hit = bundles.value.find((b) => b.dir === currentBundle.value);
  return hit?.path ?? null;
}

/** 读版本索引：坏文件退化成空，不打断打开产物 */
async function loadVersions(): Promise<void> {
  versions.value = [];
  const bundlePath = currentBundlePath();
  if (!bundlePath) return;
  try {
    const res = await window.desktopAPI.doc.openPath({ path: `${versionsDirOf(bundlePath)}/index.json` });
    if (!res.ok || res.content === undefined) return;
    versions.value = parseVersionIndex(String(res.content)).items;
  } catch {
    versions.value = [];
  }
}

/** 保存成功后落一个版本：`<bundle>/.versions/v{n}.md` + index.json。失败不阻断保存本身 */
async function recordVersion(source: VersionSource): Promise<void> {
  const bundlePath = currentBundlePath();
  if (!bundlePath) return;
  try {
    const dir = versionsDirOf(bundlePath);
    const v = nextVersion(versions.value);
    const fileRes = await window.desktopAPI.doc.save({
      path: `${dir}/${versionFileName(v)}`,
      content: currentMarkdown(),
    });
    if (!fileRes.ok) return;
    const { index } = appendVersion(
      { kind: 'fangcun.versions', version: 1, items: versions.value },
      {
        at: new Date().toISOString(),
        source,
        summary: currentBundleName.value ?? '',
      },
    );
    await window.desktopAPI.doc.save({ path: `${dir}/index.json`, content: JSON.stringify(index, null, 2) });
    versions.value = index.items;
  } catch {
    // 版本是增强能力，写失败不打断保存主链路
  }
}

/** 未决改动数（pending + 定位失效） */
function unresolvedEditCount(): number {
  return editStates.value.filter((st) => st === 'pending' || st === 'stale').length;
}

/** 保存入口（写作模式与顶栏都走这里）：有未决改动先问，不静默覆盖 */
async function requestSave(): Promise<void> {
  const left = unresolvedEditCount();
  if (proposal.value && left > 0) {
    saveConfirm.value = { count: left };
    return;
  }
  await saveDoc('manual');
}

async function confirmAcceptAllSave(): Promise<void> {
  saveConfirm.value = null;
  await applyProposal();
  await saveDoc('ai');
}

async function confirmSaveAccepted(): Promise<void> {
  saveConfirm.value = null;
  editStates.value = editStates.value.map((st) => (st === 'pending' ? 'rejected' : st));
  proposal.value = null;
  await saveDoc('manual');
}

function cancelSave(): void {
  saveConfirm.value = null;
}

/** 回滚到某个版本：只载入编辑器，保存才落盘（并生成新版本，不改历史） */
async function restoreVersion(entry: VersionEntry): Promise<void> {
  const bundlePath = currentBundlePath();
  if (!bundlePath) return;
  const res = await window.desktopAPI.doc.openPath({ path: `${versionsDirOf(bundlePath)}/${entry.file}` });
  if (!res.ok || res.content === undefined) {
    push('error', `读取版本失败：${res.error ?? '未知原因'}`);
    return;
  }
  loadingDoc = true;
  editor.value?.commands.setContent(mdToHtml(String(res.content)));
  setTimeout(() => {
    loadingDoc = false;
  }, 0);
  dirty.value = true;
  productsOpen.value = false;
  status.value = `已载入 v${entry.v}（未保存）；保存后生成新版本`;
}

async function saveDoc(source: VersionSource = 'manual'): Promise<void> {
  if (!editor.value) return;
  const res = await window.desktopAPI.doc.save({
    ...(currentFilePath.value ? { path: currentFilePath.value } : {}),
    content: currentMarkdown(),
  });
  if (res.ok) {
    status.value = `已保存：${res.path ?? '(未指定路径)'}`;
    if (res.path) currentFilePath.value = res.path;
    await recordVersion(source);
    return;
  }
  if (res.canceled) {
    status.value = '已取消保存';
    return;
  }
  // F5：越界写返回 path_denied，必须让人看见，不能静默
  status.value = `保存被拒（${res.code ?? 'error'}）：${res.error ?? '未知原因'}`;
  push('error', `保存被拒（${res.code ?? 'error'}）：${res.error ?? '未知原因'}`);
}
</script>

<template>
  <div class="app">
    <header class="topbar">
      <button class="brand" data-action="brand-home" title="回首页" @click="view = 'home'">
        <span class="logo">方寸</span>
        <span class="sub">Fangcun</span>
      </button>
      <div class="topbar-center">
        <input
          v-if="editingTitle"
          ref="titleInput"
          v-model="titleDraft"
          class="title-input"
          maxlength="120"
          @keydown.enter.prevent="commitTitle"
          @keydown.esc.prevent="cancelTitle"
          @blur="commitTitle"
        />
        <button
          v-else
          class="doc-title"
          data-action="edit-title"
          :disabled="!currentBundle"
          :title="currentBundle ? `点击改标题：${currentFilePath ?? ''}` : '先新建文章'"
          @click="startEditTitle"
        >
          <span class="title-text">{{ currentBundleName ?? '未打开产物' }}</span>
          <span v-if="currentBundle" class="title-pencil">✎</span>
        </button>
        <span v-if="autosaveError" class="autosave bad">自动保存失败</span>
        <span v-else-if="autosaveAt" class="autosave ok">已保存 {{ autosaveAt }}</span>
      </div>
      <div class="actions">
        <button v-if="view !== 'workspace'" class="ghost" data-action="view-workspace" @click="view = 'workspace'">
          工作台
        </button>
        <button v-else class="ghost" data-action="view-home" @click="view = 'home'">首页</button>
        <!-- 工作台（旧三栏）专用：这些是编辑器/稿件的操作，首页与写作模式不需要（会被各自界面承担） -->
        <template v-if="view === 'workspace'">
          <button class="primary" data-action="new-article" @click="newArticle">新建文章</button>
          <select
            v-if="currentDrafts.length > 0"
            class="draft-picker"
            data-action="draft-picker"
            :value="currentFilePath ?? ''"
            title="切换稿"
            @change="switchDraft(($event.target as HTMLSelectElement).value)"
          >
            <option v-for="d in currentDrafts" :key="d.path" :value="d.path">
              v{{ d.version }}{{ d.version === currentDraftVersion ? '（当前）' : '' }}
            </option>
          </select>
          <button class="ghost" data-action="new-draft" :disabled="!currentBundle" @click="newDraftVersion">另存新稿</button>
          <button class="ghost" @click="openDoc">打开</button>
          <button class="ghost" data-action="save" @click="requestSave">保存</button>
          <button class="ghost" data-action="new-conversation" @click="newConversation">新对话</button>
          <button class="ghost" data-action="memory" @click="memoryOpen = true; loadMemories()">
            记忆 {{ memoryPendingCount }}
          </button>
        </template>
        <!-- 全局入口：任何视图都在 -->
        <button class="ghost" data-action="space-open" @click="openSpace">空间</button>
        <button class="ghost" data-action="products" @click="productsOpen = !productsOpen">
          产物 {{ bundles.length }}
        </button>
        <button v-if="busy" class="ghost" @click="abortTurn">停止</button>
        <!-- M1a-3：登录进一级（未登录=主色按钮），旧左下面板在写作模式替换前保留 -->
        <button v-if="!auth.loggedIn" class="primary" data-action="login-open" @click="openAuth('login')">
          登录
        </button>
        <button v-else class="ghost" data-action="account-chip" :title="`已登录：${authName}`" @click="openAuth('login')">
          {{ authName ? authName.slice(0, 6) : '账号' }}
        </button>
      </div>
    </header>

    <main class="body" :class="{ 'body-single': view !== 'workspace' }">
      <HomeModules
        v-if="view === 'home'"
        :workspace-name="workspace?.name"
        :file-count="moduleStatsTotal"
        :space-ready="Boolean(workspace)"
        :stats="moduleStats"
        :snapshot="smartness"
        @enter="enterModule"
        @open-space="openSpace"
      />
      <WritingMode
        v-else-if="view === 'writing'"
        :editor="editor"
        :nodes="treeNodes"
        :space-name="workspace?.name"
        :doc-title="currentBundleName ?? undefined"
        :saved-at="autosaveAt"
        :autosave-error="autosaveError"
        :busy="busy"
        :markers="changeMarkers"
        :version-label="currentDraftVersion ? `v${currentDraftVersion}` : undefined"
        @send="writingSend"
        @save="requestSave"
        @new-doc="newArticle"
        @open-file="openTreeFile"
        @exit="exitWriting"
        @jump="jumpToEdit"
        @accept="acceptEditGroup"
        @reject="rejectEditGroup"
        @accept-all="applyProposal"
        @reject-all="rejectAllEdits"
      />
      <template v-else>
      <aside class="sidebar">
        <div class="sidebar-head">
          <span class="sidebar-title">{{ workspace?.name ?? '方寸空间' }}</span>
          <button class="mini" title="刷新文件树" data-action="refresh-tree" @click="loadWorkspaceTree">↻</button>
        </div>
        <div class="tree">
          <button
            v-for="row in treeRows"
            :key="row.node.path"
            class="tree-row"
            :class="{ dir: row.node.type === 'dir' }"
            :style="{ paddingLeft: `${10 + row.depth * 14}px` }"
            :title="row.node.path"
            @click="row.node.type === 'dir' ? toggleTreeDir(row.node.path) : openTreeFile(row.node.path)"
          >
            <span class="tree-icon">{{
              row.node.type === 'dir' ? (expandedTree.has(row.node.path) ? '▾' : '▸') : '·'
            }}</span>
            <span class="tree-name">{{ row.node.name }}</span>
          </button>
          <div v-if="treeRows.length === 0" class="tree-empty">
            {{ workspace ? '空间里还没有文件' : '先选择空间' }}
          </div>
        </div>
        <div class="sidebar-foot">
          <button class="user-chip" data-action="user-menu" @click="userMenuOpen = !userMenuOpen">
            <span class="avatar">{{ authName ? authName.slice(0, 1) : '?' }}</span>
            <span class="user-name">{{ authName || '未登录' }}</span>
          </button>
          <div v-if="userMenuOpen" class="user-menu">
            <template v-if="!auth.loggedIn">
              <button data-action="login" @click="openAuth('login')">登录</button>
              <button v-if="!auth.hasAccount" data-action="register" @click="openAuth('register')">注册</button>
            </template>
            <button data-action="settings" @click="openSettings(); userMenuOpen = false">设置</button>
            <button v-if="auth.loggedIn" data-action="logout" @click="logoutAuth">退出登录</button>
          </div>
        </div>
      </aside>

      <section class="chat">
        <div ref="chatEl" class="messages">
          <div v-if="messages.length === 0" class="welcome">
            <h1>今天写点什么？</h1>
            <p>对话取证 → 插入产物 → 成稿。每条数据都带来源与 as_of。</p>
            <div class="quick">
              <button class="primary" @click="newArticle">＋ 新建投研文章</button>
              <button class="ghost" @click="quickCommand('/quote')">查一只票 /quote</button>
              <button class="ghost" @click="openDoc">打开本地文本</button>
            </div>
            <div class="hint">
              输入 <code>/</code> 看全部命令 · <code>/dragon 002268</code> 龙虎榜 · <code>/report 600519</code> 研报
            </div>
            <div v-if="appStatus && !appStatus.tokenPresent" class="setup-cta">
              还没有配置模型：
              <button class="mini" data-action="settings-cta" @click="openSettings">选择使用方式</button>
            </div>
          </div>

          <div v-if="foldedChat.hidden > 0" class="fold-note">
            已折叠更早的 {{ foldedChat.hidden }} 条消息
            <button class="mini" data-action="unfold" @click="chatExpanded = true">展开</button>
          </div>
          <div v-else-if="chatExpanded && messages.length > CHAT_FOLD_LIMIT" class="fold-note">
            已展开全部 {{ messages.length }} 条
            <button class="mini" @click="chatExpanded = false">收起</button>
          </div>

          <div v-for="m in foldedChat.visible" :key="m.id" class="msg" :class="m.role" :data-role="m.role">
            <div class="role">{{ m.role }}</div>

            <details v-if="m.role === 'reasoning'" class="reasoning">
              <summary>思考（{{ m.text.length }} 字）</summary>
              <pre class="reasoning-body">{{ m.text }}</pre>
            </details>

            <div v-else-if="m.role === 'assistant'" class="text md-body" v-html="mdHtml(m)"></div>

            <div v-else-if="m.role === 'proposal' && m.proposal" class="proposal-card history">
              <div class="proposal-head">
                <strong>改稿提议</strong>
                <span v-if="m.proposal.reason" class="proposal-reason">{{ m.proposal.reason }}</span>
              </div>
              <div v-for="(e, i) in m.proposal.edits" :key="i" class="proposal-edit">
                <div v-if="m.proposal.edits.length > 1" class="proposal-edit-index">第 {{ i + 1 }} 处</div>
                <div class="proposal-diff">
                  <div class="proposal-side old"><span>原文</span><pre>{{ e.find }}</pre></div>
                  <div class="proposal-side new"><span>改为</span><pre>{{ e.replace }}</pre></div>
                </div>
              </div>
              <div class="proposal-history-note">历史记录 · 不可再应用</div>
            </div>

            <div v-else-if="m.card" class="tool-card">
              <div class="tc-head">
                <span class="tc-title">{{ m.card.title }}</span>
                <span class="tc-badge" :class="m.card.status">{{ cardStatusLabel(m.card.status) }}</span>
                <span class="tc-asof">{{ m.card.asOf || '—' }}</span>
              </div>
              <details class="tc-detail">
                <summary>输入 / 输出</summary>
                <pre v-if="m.card.input" class="tc-pre">{{ m.card.input }}</pre>
                <pre v-if="m.card.output" class="tc-pre">{{ m.card.output }}</pre>
              </details>
              <div v-if="m.approvalId" class="tc-approval">
                <span v-if="!m.approvalDecision" class="tc-approval-wait">
                  需要审批（{{ m.approvalRisk }}）
                </span>
                <div v-if="!m.approvalDecision" class="tc-approval-actions">
                  <button class="mini" @click="decideApproval(m, 'reject')">拒绝</button>
                  <button class="primary" @click="decideApproval(m, 'approve')">允许</button>
                </div>
                <span v-else class="tc-approval-done">
                  {{ m.approvalDecision === 'approved' ? '已允许' : '已拒绝' }}
                </span>
              </div>
            </div>

            <div v-else class="text">{{ m.text }}</div>

            <div v-if="m.path" class="pathrow">
              <code class="filepath">{{ m.path }}</code>
              <button class="mini" @click="copyPath(m.path, `msg-${m.id}`)">
                {{ copiedKey === `msg-${m.id}` ? '已复制' : '复制' }}
              </button>
            </div>

            <div v-if="m.evidence" class="evidence-row">
              <div class="ev-head">
                <span class="ev-tag">证据 · {{ m.evidence.kind }}</span>
                <span class="ev-src">{{ m.evidence.source }}</span>
              </div>
              <div class="ev-sum">{{ m.evidence.summary }}</div>
              <div class="ev-meta">
                数据时间 {{ m.evidence.dataTime ?? '—' }} · as_of {{ m.evidence.asOf }}
              </div>
              <button class="mini" data-action="insert-evidence" @click="insertEvidence(m)">插入到文章</button>
            </div>

            <pre v-if="m.meta && !m.card" class="meta">{{ m.meta }}</pre>

            <button v-if="m.retryable" class="mini retry" data-action="retry" @click="retryLast()">重试</button>
          </div>
        </div>

        <div v-if="!rawMode && selectionText" class="selection-bar" data-testid="selection-bar">
          <span>已选中 {{ selectionText.length }} 字</span>
          <button class="mini" data-action="bold-selection" @click="boldSelection">加粗</button>
          <button class="mini" data-action="rewrite-selection" @click="prefillSelectionRewrite">改写选中</button>
          <button class="mini" @click="clearSelection">取消</button>
        </div>

        <div v-if="busy && editPending" class="progress-hint">正在生成改稿提议…（可能需要 1–2 分钟）</div>

        <div v-if="proposal" class="proposal-card" data-testid="artifact-proposal">
          <div class="proposal-head">
            <strong>建议修改</strong>
            <span v-if="proposal.reason" class="proposal-reason">{{ proposal.reason }}</span>
          </div>
          <div v-for="(e, i) in proposal.edits" :key="i" class="proposal-edit">
            <div v-if="proposal.edits.length > 1" class="proposal-edit-index">第 {{ i + 1 }} 处</div>
            <div class="proposal-diff">
              <div class="proposal-side old"><span>原文</span><pre>{{ e.find }}</pre></div>
              <div class="proposal-side new"><span>改为</span><pre>{{ e.replace }}</pre></div>
            </div>
          </div>
          <div class="proposal-actions">
            <button class="ghost" @click="dismissProposal">放弃</button>
            <button class="primary" :disabled="proposalBusy || !proposal.docPath" @click="applyProposal">
              {{
                proposalBusy
                  ? '应用中…'
                  : !proposal.docPath
                    ? '只读预览不可应用'
                    : proposal.edits.length > 1
                      ? `应用 ${proposal.edits.length} 处修改`
                      : '应用到文章'
              }}
            </button>
          </div>
        </div>
        <div v-if="lastAppliedPath" class="undo-bar">
          已应用修改
          <button class="mini" @click="undoApply">撤销</button>
        </div>

        <div class="composer" :data-busy="busy ? '1' : '0'">
          <div v-if="paletteVisible" class="palette">
            <div class="palette-group">命令</div>
            <button
              v-for="(c, i) in filteredCommands"
              :key="c.cmd"
              class="palette-item"
              :class="{ active: i === paletteIndex }"
              @mousedown.prevent="acceptCommand(c)"
            >
              <code class="p-cmd">{{ c.cmd }}</code>
              <span class="p-title">{{ c.title }}</span>
              <span class="p-hint">{{ c.hint }}</span>
            </button>
            <template v-if="toolList.length > 0">
              <div class="palette-group">已注册工具（模型可调）</div>
              <div v-for="t in toolList" :key="t.name" class="palette-tool">
                <code class="p-cmd">{{ t.name }}</code>
                <span class="p-hint">{{ t.title }} · risk={{ t.risk }}</span>
              </div>
            </template>
            <div class="palette-foot">↑↓ 选择 · Enter/空格 采纳（/read 会直接弹文件选择）· Esc 清空</div>
          </div>
          <div class="chips">
            <button v-for="c in QUICK_COMMANDS" :key="c" class="chip" @click="quickCommand(c)">{{ c }}</button>
          </div>
          <div class="composer-row">
            <textarea
              ref="composerEl"
              v-model="instruction"
              rows="2"
              placeholder="直接提问，或打 / 选命令、点上方快捷命令"
              @keydown="onComposerKeydown"
            />
            <button class="primary" :disabled="busy" @click="send">{{ busy ? '生成中…' : '发送' }}</button>
          </div>
        </div>
      </section>

      <section class="workspace">
        <div class="pane-head">
          <span class="pane-title">产物区</span>
          <span v-if="currentDraftVersion" class="draft-tag">v{{ currentDraftVersion }}</span>
          <div v-if="currentFilePath" class="filebar">
            <code class="filepath">{{ currentFilePath }}</code>
            <button class="mini" @click="copyPath(currentFilePath, 'pane')">
              {{ copiedKey === 'pane' ? '已复制' : '复制路径' }}
            </button>
          </div>
          <span class="pane-actions">
            <button class="mini" data-action="factcheck" @click="runFactcheck">事实核查</button>
            <button class="mini" data-action="style" @click="captureStyle">文风画像</button>
            <button v-if="styleProfile" class="mini warn" data-action="style-off" @click="clearStyle">文风注入：开 ×</button>
          </span>
        </div>
        <div v-if="factcheckResult" class="factcheck-bar">
          <span class="fc-summary">{{ factcheckResult.summary }}</span>
          <button class="mini" data-action="insert-factcheck" @click="insertFactcheck">插入核查结果</button>
          <button class="mini" @click="factcheckResult = null">关闭</button>
        </div>
        <div v-if="recoveryOffer" class="recovery-bar">
          <span class="rb-text">
            发现未保存内容（{{ timeLabel(recoveryOffer.mtime) }}），比当前稿新
          </span>
          <button class="mini" data-action="recover" @click="restoreRecovery">恢复</button>
          <button class="mini" @click="discardRecovery">忽略</button>
        </div>
        <div class="editor-wrap">
          <textarea
            v-if="rawMode"
            v-model="rawContent"
            class="raw-editor"
            spellcheck="false"
            :readonly="rawReadonly"
            @input="scheduleRawSave"
          />
          <EditorContent v-else :editor="editor" class="editor" />
          <div v-if="!currentFilePath" class="pane-empty">
            <p class="pe-title">还没有打开产物</p>
            <p class="pe-hint">新建一篇文章，或从左侧列表选一篇。写下的内容会自动保存到 <code>04-article/draft-vN.md</code>。</p>
            <button class="primary" data-action="new-article-empty" @click="newArticle">＋ 新建一篇文章</button>
          </div>
        </div>
      </section>
      </template>
    </main>

    <footer class="statusbar">
      <span class="dot" :class="{ busy }" />
      <span class="status-text">{{ status }}</span>
      <span class="sep">|</span>
      <span>{{ agentState }}</span>
      <span v-if="usage" class="sep">|</span>
      <span v-if="usage" class="muted">用量 {{ formatTokens(usage.total) }}</span>
      <span v-if="workspace" class="sep">|</span>
      <span v-if="workspace" class="muted" :title="workspace.spaceRoot">空间 {{ workspace.name }}</span>
      <span class="spacer" />
      <span v-if="appStatus" class="muted">
        {{ appStatus.provider }}<template v-if="appStatus.model">/{{ appStatus.model }}</template> · token
        {{ appStatus.tokenPresent ? `已配（${tokenSourceLabel}）` : '未配' }} · 沙箱 {{ appStatus.sandboxed ? '开' : '关' }}
      </span>
      <span class="sep">|</span>
      <span class="muted pathhint" :title="appStatus?.configPath ?? ''">
        config {{ appStatus?.configPath ? `…${appStatus.configPath.slice(-30)}` : '—' }}
      </span>
    </footer>

    <div v-if="onboarding !== 'none'" class="onboarding">
      <div class="ob-card">
        <header class="ob-head">
          <span class="ob-logo">方寸 <span>Fangcun</span></span>
          <span class="ob-step">{{ onboarding === 'language' ? '1 / 3' : onboarding === 'directory' ? '2 / 3' : '3 / 3' }}</span>
        </header>

        <section v-if="onboarding === 'language'" class="ob-body">
          <h2>选择语言</h2>
          <p class="ob-note">目录名会按这个语言生成；之后切换界面语言不会改目录名。</p>
          <div class="ob-langs">
            <button class="ob-lang" :class="{ active: onboardingLocale === 'zh-CN' }" @click="chooseOnboardingLocale('zh-CN')">
              <strong>中文</strong>
              <span>00-中枢 / 10-工作与办公 / 20-知识资产 …</span>
            </button>
            <button class="ob-lang" :class="{ active: onboardingLocale === 'en-US' }" @click="chooseOnboardingLocale('en-US')">
              <strong>English</strong>
              <span>00-Hub / 10-Work / 20-Knowledge …</span>
            </button>
          </div>
        </section>

        <section v-else-if="onboarding === 'directory'" class="ob-body">
          <h2>选择你的空间目录</h2>
          <p class="ob-note">方寸会在这个目录里创建「方寸空间」并读写文件。建议选一个长期沉淀资料的地方。</p>
          <div class="ob-path"><code>{{ pickedDir ?? '还没有选择目录' }}</code></div>
          <div class="ob-actions">
            <button class="ghost" @click="pickWorkspaceDir">选择目录</button>
            <button class="primary" :disabled="!pickedDir || onboardingBusy" @click="initWorkspaceNow">
              {{ onboardingBusy ? '初始化中…' : '初始化空间' }}
            </button>
          </div>
          <p v-if="onboardingError" class="ob-error">{{ onboardingError }}</p>
        </section>

        <section v-else class="ob-body">
          <h2>空间已就绪</h2>
          <p class="ob-note">{{ workspace?.spaceRoot }}</p>
          <div class="ob-table">
            <table>
              <thead>
                <tr><th>路径</th><th>用途</th><th>AI 读</th><th>AI 写</th><th>人可改</th></tr>
              </thead>
              <tbody>
                <tr v-for="e in workspaceScaffold" :key="e.key">
                  <td><code>{{ e.path }}</code></td>
                  <td>{{ e.purpose }}</td>
                  <td>{{ aiReadLabel(e) }}</td>
                  <td>{{ aiWriteLabel(e) }}</td>
                  <td>{{ e.userEditable ? '✓' : '—' }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <div class="ob-actions">
            <button class="primary" data-action="onboarding-done" @click="finishOnboarding">开始使用</button>
          </div>
        </section>
      </div>
    </div>

    <SpaceBrowser
      v-if="spaceOpen"
      :nodes="treeNodes"
      :space-root="workspace?.spaceRoot"
      :space-name="workspace?.name"
      @close="spaceOpen = false"
      @open="openFromSpace"
      @grant="grantSpaceFile"
    />

    <div v-if="productsOpen" class="drawer-overlay" @click.self="productsOpen = false">
      <aside class="products-drawer" role="dialog" aria-label="产物">
        <header class="drawer-head">
          <strong>产物</strong>
          <div class="drawer-head-actions">
            <button class="mini" data-action="new-article-drawer" @click="newArticle(); productsOpen = false">＋ 新建</button>
            <button class="mini" @click="productsOpen = false">关闭</button>
          </div>
        </header>
        <div class="rail-list">
          <button
            v-for="b in bundles"
            :key="b.path"
            class="rail-item"
            :class="{ active: b.dir === currentBundle }"
            :title="b.path"
            @click="openBundle(b.path); productsOpen = false"
          >
            <span class="rail-name">{{ b.title ?? bundleTitle(b) }}</span>
            <span class="rail-time">{{ mtimeLabel(b.mtime) }}</span>
          </button>
          <div v-if="bundles.length === 0" class="rail-empty">还没有产物<br />点「＋」新建一篇</div>
        </div>
        <div v-if="versions.length > 0" class="rail-versions">
          <div class="rail-sub">版本 {{ versions.length }}（保存即版本）</div>
          <button
            v-for="ver in versions.slice(-5).reverse()"
            :key="ver.v"
            class="rail-item"
            data-action="version-item"
            :title="`${sourceLabel(ver.source)} · ${ver.at}`"
            @click="restoreVersion(ver)"
          >
            <span class="rail-name">v{{ ver.v }} · {{ sourceLabel(ver.source) }}</span>
            <span class="rail-time">{{ ver.at.slice(11, 16) }}</span>
          </button>
        </div>
        <footer class="drawer-foot">稿 {{ currentDrafts.length }} · 版本 {{ versions.length }} · 工具 {{ toolList.length }}</footer>
      </aside>
    </div>

    <!-- 保存三选一：有未决改动时不许静默覆盖（spec FR-6） -->
    <div v-if="saveConfirm" class="save-confirm-overlay" data-action="save-confirm" @click.self="cancelSave">
      <div class="save-confirm-card">
        <h3 class="sc-title">还有 {{ saveConfirm.count }} 处改动没决定</h3>
        <p class="sc-note">直接保存会丢掉这些改动。要怎么处理？</p>
        <div class="sc-actions">
          <button class="primary" data-action="save-accept-all" :disabled="proposalBusy" @click="confirmAcceptAllSave">
            全部接受并保存
          </button>
          <button data-action="save-accepted-only" :disabled="proposalBusy" @click="confirmSaveAccepted">
            只存已接受的
          </button>
          <button class="ghost" data-action="save-cancel" @click="cancelSave">取消</button>
        </div>
      </div>
    </div>

    <div v-if="loginOpen" class="login-overlay" @click.self="loginOpen = false">
      <form class="login-card" @submit.prevent="submitAuth">
        <h2>{{ authMode === 'login' ? '登录' : '注册账号' }}</h2>
        <p class="login-note">
          {{
            authMode === 'login'
              ? '微信登录或使用方寸账号登录；登录状态加密保存在本机。'
              : '首次使用：设置用户名与密码（密码至少 6 位）。'
          }}
        </p>
        <button
          type="button"
          class="primary wechat-login"
          data-action="login-wechat"
          :disabled="authBusy"
          @click="submitWechat"
        >
          {{ authBusy ? '等待微信登录…' : '微信登录 / 扫码' }}
        </button>
        <p class="login-tip">首次微信登录自动创建账号；电脑已登录微信时可一键确认</p>
        <div class="login-or"><span>或使用账号密码</span></div>
        <label class="login-field">
          <span>用户名</span>
          <input v-model="authUsername" autocomplete="username" maxlength="32" placeholder="2–32 个字符" />
        </label>
        <label class="login-field">
          <span>密码</span>
          <input
            v-model="authPassword"
            type="password"
            :autocomplete="authMode === 'login' ? 'current-password' : 'new-password'"
            maxlength="200"
            placeholder="至少 6 位"
          />
        </label>
        <p v-if="authError" class="login-error">{{ authError }}</p>
        <div class="login-actions">
          <button type="button" class="ghost" @click="loginOpen = false">取消</button>
          <button type="submit" class="primary" :disabled="authBusy">
            {{ authBusy ? '处理中…' : authMode === 'login' ? '登录' : '注册并登录' }}
          </button>
        </div>
      </form>
    </div>

    <div v-if="memoryOpen" class="drawer-overlay" @click.self="memoryOpen = false">
      <aside class="products-drawer memory-drawer" role="dialog" aria-label="记忆">
        <header class="drawer-head">
          <strong>记忆</strong>
          <div class="drawer-head-actions">
            <button class="mini" @click="loadMemories">刷新</button>
            <button class="mini" @click="memoryOpen = false">关闭</button>
          </div>
        </header>
        <div class="memory-body">
          <section class="memory-section">
            <h3>待确认 {{ memoryPending.length }}</h3>
            <div v-if="memoryPending.length === 0" class="memory-empty">没有待确认的记忆</div>
            <div v-for="m in memoryPending" :key="m.id" class="memory-item">
              <div class="memory-text">{{ m.text }}</div>
              <div class="memory-meta">
                {{ m.kind }} · {{ m.confidence }}<span v-if="m.sensitivity === 'sensitive'"> · sensitive</span>
              </div>
              <div class="memory-actions">
                <button class="mini" :disabled="memoryBusy" @click="decideMemory(m, 'reject')">忽略</button>
                <button class="primary" :disabled="memoryBusy" @click="decideMemory(m, 'confirm')">确认</button>
              </div>
            </div>
          </section>
          <section class="memory-section">
            <h3>已记住 {{ memoryActive.length }}</h3>
            <div v-if="memoryActive.length === 0" class="memory-empty">AI 还没有记住任何东西</div>
            <div v-for="m in memoryActive" :key="m.id" class="memory-item">
              <div class="memory-text">{{ m.text }}</div>
              <div class="memory-meta">
                {{ m.kind }} · {{ m.confidence }}<span v-if="m.sensitivity === 'sensitive'"> · sensitive</span>
                <button class="mini memory-del" :disabled="memoryBusy" @click="decideMemory(m, 'forget')">删除</button>
              </div>
            </div>
          </section>
        </div>
      </aside>
    </div>

    <div v-if="settingsOpen" class="settings-overlay" @click.self="settingsOpen = false">
      <aside class="settings-panel" role="dialog" aria-label="设置">
        <header class="sp-head">
          <h2>设置</h2>
          <button class="mini" @click="settingsOpen = false">关闭</button>
        </header>
        <div class="sp-body">
          <section class="sp-section">
            <h3>模型凭证</h3>
            <label class="sp-radio">
              <input v-model="settingsForm.credentialMode" type="radio" value="platform" />
              平台统一体验账号
            </label>
            <p class="sp-note">用平台额度，按 token 本机计量（不是账单）。额度用完再决定要不要开通自己的账户。</p>
            <label class="sp-radio">
              <input v-model="settingsForm.credentialMode" type="radio" value="own" />
              我自己的 Token 账户
            </label>
            <div v-if="settingsForm.credentialMode === 'own'" class="sp-form">
              <label>Base URL<input v-model="settingsForm.baseUrl" placeholder="https://tokenhub.tencentmaas.com/v1" /></label>
              <label>模型<input v-model="settingsForm.model" placeholder="deepseek-v4-pro" /></label>
              <label>
                API Key
                <input
                  v-model="settingsForm.token"
                  type="password"
                  :placeholder="settings?.hasToken ? '已保存（留空则不修改）' : '粘贴你的 Key'"
                />
              </label>
              <p class="sp-warn">
                Key 以明文保存在 <code>{{ settings?.configPath }}</code>（权限 600），只留在本机。
              </p>
            </div>
            <p v-else class="sp-note">
              当前凭证来源：<code>{{
                settings?.tokenSource === 'llm-env'
                  ? settings?.credentialPath
                  : settings?.tokenSource === 'env'
                    ? '环境变量'
                    : settings?.tokenSource === 'config'
                      ? 'config.json'
                      : '未配置'
              }}</code>
            </p>
          </section>

          <section class="sp-section">
            <h3>体验额度</h3>
            <div class="sp-usage">
              <span>已用 {{ formatTokens(usage?.total) }} / {{ formatTokens(settings?.trialQuotaTokens) }}</span>
              <span>剩余 {{ formatTokens(usage?.remaining) }}</span>
              <span v-if="usage?.ledger">{{ usage.ledger.calls }} 回合</span>
            </div>
            <label class="sp-inline">
              额度（tokens）
              <input v-model.number="settingsForm.trialQuotaTokens" type="number" min="10000" max="50000000" step="10000" />
            </label>
            <button class="mini" @click="resetUsage">重置本机计量</button>
          </section>

          <section class="sp-section">
            <h3>索引目录</h3>
            <textarea
              v-model="settingsForm.indexRootsText"
              rows="3"
              placeholder="一行一个目录；/index 不带参数时用第一个"
            />
          </section>

          <section class="sp-section">
            <h3>空间</h3>
            <p v-if="workspace" class="sp-note">
              <strong>{{ workspace.name }}</strong><br />
              <code>{{ workspace.spaceRoot }}</code>
            </p>
            <p v-else class="sp-note">还没有选择空间（重启后会进入引导）。</p>
          </section>

          <section class="sp-section sp-paths">
            <h3>本机路径</h3>
            <p><span>产物</span><code>{{ settings?.artifactsDir }}</code></p>
            <p><span>配置</span><code>{{ settings?.configPath }}</code></p>
            <p><span>索引</span><code>{{ settings?.indexPath }}</code></p>
          </section>
        </div>
        <footer class="sp-foot">
          <button class="primary" :disabled="settingsSaving" @click="saveSettings">
            {{ settingsSaving ? '保存中…' : '保存' }}
          </button>
          <span class="sp-note">{{ settingsMsg }}</span>
        </footer>
      </aside>
    </div>
  </div>
</template>
<style>
html,
body,
#app {
  height: 100%;
  margin: 0;
}
body {
  font-family: -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Helvetica Neue', sans-serif;
  color: #1a1a1f;
  background: #ffffff;
}
</style>

<style scoped>
.app {
  --brand: #f97316;
  --accent: #0ea5a4;
  --text: #1a1a1f;
  --text-2: #6b7280;
  --line: rgba(0, 0, 0, 0.08);
  height: 100%;
  display: flex;
  flex-direction: column;
  color: var(--text);
  background: #fff;
}

/* ── 顶栏（一行，不换行；工具列表不再铺在这里，移到命令面板） ── */
.topbar {
  flex: 0 0 48px;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 0 12px;
  border-bottom: 1px solid var(--line);
  background: #fff;
}
.brand {
  display: flex;
  align-items: baseline;
  gap: 6px;
  flex-shrink: 0;
  /* M1a：品牌区是「回首页」按钮，清掉按钮默认样式，键盘仍可聚焦 */
  border: 0;
  background: transparent;
  padding: 0;
  font: inherit;
  color: inherit;
  cursor: pointer;
}
.brand:focus-visible {
  outline: 2px solid var(--brand);
  outline-offset: 3px;
  border-radius: 4px;
}
.brand .logo {
  font-size: 14px;
  font-weight: 700;
  letter-spacing: 0.02em;
}
.brand .sub {
  font-size: 10.5px;
  color: #9ca3af;
}
.topbar-center {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
}
.pack-select {
  height: 26px;
  max-width: 240px;
  padding: 0 6px;
  font-size: 11.5px;
  color: #374151;
  border: 1px solid rgba(0, 0, 0, 0.1);
  border-radius: 6px;
  background: #fff;
}
.doc-title {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  max-width: 360px;
  padding: 2px 6px;
  border: 1px solid transparent;
  border-radius: 5px;
  background: transparent;
  color: var(--text-2);
  font-size: 12px;
  cursor: pointer;
}
.doc-title:hover:not(:disabled) {
  border-color: rgba(0, 0, 0, 0.1);
  background: #f9fafb;
}
.doc-title:disabled {
  cursor: default;
  opacity: 0.7;
}
.title-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.title-pencil {
  flex-shrink: 0;
  font-size: 11px;
  color: #c4c9d1;
}
.doc-title:hover .title-pencil {
  color: var(--brand);
}
.title-input {
  width: 280px;
  max-width: 40vw;
  padding: 3px 6px;
  font: inherit;
  font-size: 12.5px;
  color: var(--text);
  border: 1px solid var(--brand);
  border-radius: 5px;
  outline: none;
}
.autosave {
  flex-shrink: 0;
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 4px;
}
.autosave.ok {
  color: #0b6b6a;
  background: #f0fbfa;
}
.autosave.bad {
  color: #b42318;
  background: #fef3f2;
}
.actions {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 6px;
}
button {
  font: inherit;
}
button.primary,
button.ghost {
  height: 28px;
  padding: 0 10px;
  font-size: 12px;
  border-radius: 6px;
  cursor: pointer;
  white-space: nowrap;
  line-height: 1;
}
button.primary {
  border: 1px solid var(--brand);
  background: var(--brand);
  color: #fff;
}
button.primary:hover {
  background: #ea6a0c;
}
button.ghost {
  border: 1px solid rgba(0, 0, 0, 0.12);
  background: #fff;
  color: #374151;
}
button.ghost:hover {
  background: #f9fafb;
}
button.primary:disabled,
button.ghost:disabled {
  opacity: 0.45;
  cursor: default;
}
.draft-picker {
  height: 28px;
  max-width: 96px;
  padding: 0 4px;
  font-size: 11.5px;
  border: 1px solid rgba(0, 0, 0, 0.12);
  border-radius: 6px;
  background: #fff;
  color: #374151;
}

/* ── 三栏：产物列表 / 对话 / 产物区 ── */
.body {
  flex: 1;
  display: grid;
  grid-template-columns: 216px minmax(360px, 40%) minmax(380px, 1fr);
  min-height: 0;
}
/* 首页 / 写作模式是单区视图：grid 会把唯一子元素塞进 216px 的第一列（实测首页被压成一条），
   这里改成 flex 并让孩子铺满 */
.body.body-single {
  display: flex;
}
.body.body-single > * {
  flex: 1;
  min-width: 0;
}
.chat,
.workspace {
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
/* 登录弹窗 */
.save-confirm-overlay {
  position: fixed;
  inset: 0;
  z-index: 80;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.2);
}
.save-confirm-card {
  width: 380px;
  max-width: 92vw;
  background: #fff;
  border-radius: 12px;
  padding: 18px 20px;
  box-shadow: 0 16px 40px rgba(0, 0, 0, 0.18);
}
.sc-title {
  margin: 0 0 6px;
  font-size: 15px;
}
.sc-note {
  margin: 0 0 14px;
  font-size: 12.5px;
  color: #6b7280;
  line-height: 1.5;
}
.sc-actions {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
  flex-wrap: wrap;
}
.sc-actions button {
  border: 1px solid rgba(0, 0, 0, 0.1);
  background: #fff;
  border-radius: 8px;
  padding: 6px 12px;
  font-size: 12.5px;
  cursor: pointer;
}
.sc-actions button.primary {
  border-color: var(--brand);
  color: var(--brand);
}
.rail-sub {
  margin: 10px 12px 4px;
  font-size: 10.5px;
  color: #9ca3af;
}
.login-overlay {
  position: fixed;
  inset: 0;
  z-index: 70;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.18);
}
.login-card {
  width: 360px;
  max-width: 90vw;
  background: #fff;
  border: 1px solid rgba(0, 0, 0, 0.08);
  border-radius: 12px;
  box-shadow: 0 18px 50px rgba(0, 0, 0, 0.12);
  padding: 20px;
}
.login-card h2 {
  margin: 0 0 6px;
  font-size: 17px;
}
.login-note {
  margin: 0 0 14px;
  font-size: 11.5px;
  line-height: 1.6;
  color: #6b7280;
}
.wechat-login {
  width: 100%;
  margin: 2px 0 6px;
}
.login-tip {
  margin: 0 0 12px;
  font-size: 11px;
  line-height: 1.6;
  color: #8a8f98;
}
.login-or {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 0 0 12px;
  font-size: 11px;
  color: #9aa0a6;
}
.login-or::before,
.login-or::after {
  content: '';
  flex: 1;
  height: 1px;
  background: rgba(0, 0, 0, 0.08);
}
.login-field {
  display: block;
  margin-bottom: 10px;
}
.login-field span {
  display: block;
  margin-bottom: 4px;
  font-size: 11px;
  color: #6b7280;
}
.login-field input {
  width: 100%;
  padding: 8px 10px;
  border: 1px solid rgba(0, 0, 0, 0.12);
  border-radius: 7px;
  font-size: 13px;
  outline: none;
}
.login-field input:focus {
  border-color: var(--brand);
}
.login-error {
  margin: 6px 0 0;
  font-size: 11.5px;
  color: #dc2626;
}
.login-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 14px;
}

/* 左栏：空间文件树 + 用户菜单 */
.sidebar {
  display: flex;
  flex-direction: column;
  min-height: 0;
  background: #fcfcfd;
  border-right: 1px solid var(--line);
}
.sidebar-head {
  flex: 0 0 38px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 10px;
  border-bottom: 1px solid rgba(0, 0, 0, 0.05);
}
.sidebar-title {
  font-size: 11.5px;
  color: #6b7280;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tree {
  flex: 1;
  overflow: auto;
  padding: 6px;
}
.tree-row {
  display: flex;
  align-items: center;
  gap: 4px;
  width: 100%;
  padding: 4px 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  text-align: left;
  font-size: 12px;
  color: var(--text);
  cursor: pointer;
}
.tree-row:hover {
  background: #f3f4f6;
}
.tree-row.dir {
  font-weight: 600;
}
.tree-icon {
  width: 10px;
  color: #9ca3af;
  flex: 0 0 10px;
}
.tree-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tree-empty {
  padding: 12px;
  font-size: 11px;
  color: #9ca3af;
}
.sidebar-foot {
  position: relative;
  border-top: 1px solid rgba(0, 0, 0, 0.06);
  padding: 8px;
}
.user-chip {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  cursor: pointer;
}
.user-chip:hover {
  background: #f3f4f6;
}
.avatar {
  width: 24px;
  height: 24px;
  border-radius: 50%;
  background: #e5e7eb;
  color: #6b7280;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
}
.user-name {
  font-size: 12px;
  color: #6b7280;
}
.user-menu {
  position: absolute;
  left: 8px;
  right: 8px;
  bottom: 52px;
  z-index: 20;
  background: #fff;
  border: 1px solid rgba(0, 0, 0, 0.08);
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.08);
  padding: 4px;
}
.user-menu button {
  display: block;
  width: 100%;
  padding: 7px 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  text-align: left;
  font-size: 12px;
  cursor: pointer;
}
.user-menu button:hover:not(:disabled) {
  background: #f5f5f5;
}
.user-menu button:disabled {
  color: #9ca3af;
  cursor: default;
}

/* 选区上下文条 */
.selection-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 8px 14px 0;
  padding: 6px 8px;
  border: 1px solid rgba(249, 115, 22, 0.3);
  border-radius: 8px;
  background: #fffaf5;
  font-size: 11.5px;
  color: #6b7280;
}

/* 右侧产物抽屉 */
.drawer-overlay {
  position: fixed;
  inset: 0;
  z-index: 30;
  display: flex;
  justify-content: flex-end;
  background: rgba(0, 0, 0, 0.08);
}
.products-drawer {
  width: 340px;
  max-width: 86vw;
  height: 100%;
  display: flex;
  flex-direction: column;
  background: #fff;
  border-left: 1px solid rgba(0, 0, 0, 0.08);
  box-shadow: -8px 0 24px rgba(0, 0, 0, 0.06);
}
.drawer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 14px;
  border-bottom: 1px solid rgba(0, 0, 0, 0.06);
  font-size: 13px;
}
.drawer-head-actions {
  display: flex;
  gap: 6px;
}
.memory-drawer {
  width: 380px;
}
.memory-body {
  flex: 1;
  overflow: auto;
  padding: 10px 12px 16px;
}
.memory-section h3 {
  margin: 10px 0 6px;
  font-size: 11.5px;
  color: #6b7280;
  font-weight: 600;
}
.memory-empty {
  font-size: 11.5px;
  color: #9ca3af;
  padding: 6px 0;
}
.memory-item {
  border: 1px solid rgba(0, 0, 0, 0.07);
  border-radius: 8px;
  padding: 8px 10px;
  margin-bottom: 8px;
  background: #fff;
}
.memory-text {
  font-size: 12.5px;
  line-height: 1.6;
}
.memory-meta {
  margin-top: 4px;
  font-size: 10.5px;
  color: #9ca3af;
  display: flex;
  align-items: center;
  gap: 8px;
}
.memory-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 6px;
}
.memory-del {
  margin-left: auto;
}

.drawer-foot {
  padding: 8px 14px;
  border-top: 1px solid rgba(0, 0, 0, 0.06);
  font-size: 11px;
  color: #9ca3af;
}

.chat {
  border-right: 1px solid var(--line);
}

/* 左栏 */
.rail {
  display: flex;
  flex-direction: column;
  min-height: 0;
  background: #fcfcfd;
  border-right: 1px solid var(--line);
}
.rail-head {
  flex: 0 0 38px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 12px;
  font-size: 11px;
  letter-spacing: 0.04em;
  color: #9ca3af;
  border-bottom: 1px solid rgba(0, 0, 0, 0.05);
}
.rail-list {
  flex: 1;
  overflow: auto;
  padding: 6px;
}
.rail-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
  width: 100%;
  text-align: left;
  padding: 7px 9px;
  border: 0;
  border-left: 2px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: var(--text);
  cursor: pointer;
}
.rail-item:hover {
  background: #f3f4f6;
}
.rail-item.active {
  background: #fff7ed;
  border-left-color: var(--brand);
}
.rail-name {
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.rail-time {
  font-size: 10px;
  color: #9ca3af;
}
.rail-empty {
  padding: 18px 10px;
  font-size: 11.5px;
  line-height: 1.7;
  color: #9ca3af;
}
.rail-foot {
  flex: 0 0 30px;
  display: flex;
  align-items: center;
  padding: 0 12px;
  font-size: 10.5px;
  color: #9ca3af;
  border-top: 1px solid rgba(0, 0, 0, 0.05);
}

/* 对话 */
.messages {
  flex: 1;
  overflow: auto;
  padding: 14px 16px;
}
.welcome {
  max-width: 460px;
  margin: 7vh auto 0;
}
.welcome h1 {
  margin: 0 0 8px;
  font-size: 20px;
  font-weight: 700;
}
.welcome p {
  margin: 0 0 16px;
  font-size: 12.5px;
  line-height: 1.7;
  color: var(--text-2);
}
.welcome .quick {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 16px;
}
.welcome .hint {
  font-size: 11px;
  line-height: 1.9;
  color: #9ca3af;
}
.welcome code {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  background: #f3f4f6;
  border-radius: 4px;
  padding: 1px 5px;
  font-size: 10.5px;
  color: #374151;
}
.msg {
  margin-bottom: 9px;
  font-size: 13px;
  line-height: 1.65;
}
.msg .role {
  font-size: 10px;
  letter-spacing: 0.06em;
  color: #c4c9d1;
  text-transform: uppercase;
  margin-bottom: 2px;
}
.msg .text {
  white-space: pre-wrap;
  word-break: break-word;
}
.msg.user .text {
  background: #fff7ed;
  border-radius: 8px;
  padding: 7px 10px;
}
.msg.system .text,
.msg.tool .text {
  color: #0b6b6a;
  font-size: 12px;
}
.msg.error .text {
  color: #dc2626;
  font-size: 12px;
}
.msg.reasoning .text {
  color: #9ca3af;
  font-size: 12px;
  font-style: italic;
}
.meta {
  margin: 4px 0 0;
  padding: 6px 8px;
  background: #f9fafb;
  border: 1px solid rgba(0, 0, 0, 0.06);
  border-radius: 6px;
  font-size: 11px;
  color: var(--text-2);
  white-space: pre-wrap;
  word-break: break-word;
}
.pathrow {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
  margin-top: 6px;
}
.filepath {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10.5px;
  line-height: 1.5;
  color: #6b7280;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pathrow .filepath {
  background: #f9fafb;
  border: 1px solid rgba(0, 0, 0, 0.06);
  border-radius: 4px;
  padding: 2px 6px;
  white-space: normal;
  word-break: break-all;
}
.evidence-row {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 4px;
  margin-top: 6px;
  padding: 8px 10px;
  border-left: 3px solid var(--accent);
  background: #f6fbfb;
  border-radius: 4px;
}
.ev-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
}
.ev-tag {
  font-size: 10.5px;
  color: #0b6b6a;
}
.ev-src {
  font-size: 10.5px;
  color: #6b7280;
}
.ev-sum {
  font-size: 11.5px;
  line-height: 1.55;
  color: #374151;
}
.ev-meta {
  font-size: 10px;
  color: #9ca3af;
}
.evidence-row .mini {
  align-self: flex-start;
  margin-top: 4px;
}

/* Markdown 消息（内容已由 core 白名单渲染，这里只做排版） */
.md-body {
  white-space: normal;
}
.md-body > :first-child {
  margin-top: 0;
}
.md-body > :last-child {
  margin-bottom: 0;
}
.md-body p {
  margin: 0 0 8px;
}
.md-body h1 {
  font-size: 17px;
  margin: 4px 0 8px;
}
.md-body h2 {
  font-size: 15.5px;
  margin: 12px 0 6px;
}
.md-body h3 {
  font-size: 14px;
  margin: 10px 0 4px;
}
.md-body h4 {
  font-size: 13px;
  margin: 8px 0 4px;
}
.md-body ul,
.md-body ol {
  margin: 0 0 8px;
  padding-left: 20px;
}
.md-body li {
  margin: 2px 0;
}
.md-body blockquote {
  margin: 8px 0;
  padding: 4px 10px;
  border-left: 3px solid var(--accent);
  background: #f6fbfb;
  color: #374151;
}
.md-body code {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  background: #f3f4f6;
  padding: 1px 5px;
  border-radius: 4px;
}
.md-body pre {
  margin: 8px 0;
  padding: 10px 12px;
  background: #0f172a;
  color: #e2e8f0;
  border-radius: 8px;
  overflow: auto;
}
.md-body pre code {
  background: transparent;
  color: inherit;
  padding: 0;
  font-size: 12px;
}
.md-body a {
  color: #0b6b6a;
  text-decoration: underline;
}
.md-body hr {
  border: 0;
  border-top: 1px solid rgba(0, 0, 0, 0.1);
  margin: 10px 0;
}
.md-body table {
  width: 100%;
  border-collapse: collapse;
  margin: 8px 0;
  font-size: 12.5px;
}
.md-body th,
.md-body td {
  border: 1px solid rgba(0, 0, 0, 0.08);
  padding: 5px 8px;
  text-align: left;
  vertical-align: top;
}
.md-body th {
  background: #f9fafb;
  font-weight: 600;
}

/* 工具结果卡片（默认折叠） */
.tool-card {
  border: 1px solid rgba(0, 0, 0, 0.08);
  border-radius: 8px;
  background: #fcfcfd;
  padding: 8px 10px;
}
.tc-head {
  display: flex;
  align-items: center;
  gap: 8px;
}
.tc-title {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11.5px;
  color: #374151;
}
.tc-badge {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 999px;
}
.tc-badge.running {
  background: #fff7ed;
  color: #b45309;
}
.tc-badge.ok {
  background: #f0fbfa;
  color: #0b6b6a;
}
.tc-badge.fail {
  background: #fef3f2;
  color: #b42318;
}
.tc-asof {
  margin-left: auto;
  font-size: 10px;
  color: #9ca3af;
}
.tc-detail summary {
  margin-top: 6px;
  font-size: 10.5px;
  color: #9ca3af;
  cursor: pointer;
}
.tc-pre {
  margin: 6px 0 0;
  padding: 8px;
  background: #fff;
  border: 1px solid rgba(0, 0, 0, 0.06);
  border-radius: 6px;
  font-size: 11px;
  max-height: 240px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
}

/* 思考（默认折叠） */
.reasoning summary {
  font-size: 11px;
  color: #9ca3af;
  cursor: pointer;
}
.reasoning-body {
  margin: 6px 0 0;
  font-size: 11.5px;
  color: #9ca3af;
  font-style: italic;
  white-space: pre-wrap;
  max-height: 240px;
  overflow: auto;
}

/* 折叠提示 */
.fold-note {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
  font-size: 11px;
  color: #9ca3af;
}

.mini.retry {
  margin-top: 6px;
  border-color: rgba(220, 38, 38, 0.4);
  color: #dc2626;
  background: #fff;
}

/* 输入区 */
.composer {
  position: relative;
  padding: 8px 12px 10px;
  border-top: 1px solid var(--line);
  background: #fff;
}
.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding-bottom: 6px;
}
.chip {
  flex-shrink: 0;
  height: 22px;
  padding: 0 8px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10.5px;
  color: var(--text-2);
  background: #f9fafb;
  border: 1px solid rgba(0, 0, 0, 0.08);
  border-radius: 999px;
  cursor: pointer;
}
.chip:hover {
  color: var(--brand);
  border-color: rgba(249, 115, 22, 0.4);
  background: #fff7ed;
}
.composer-row {
  display: flex;
  align-items: flex-end;
  gap: 8px;
}
.composer-row textarea {
  flex: 1;
  min-height: 56px;
  max-height: 180px;
  resize: none;
  padding: 8px 10px;
  font: inherit;
  font-size: 13px;
  line-height: 1.5;
  border: 1px solid rgba(0, 0, 0, 0.12);
  border-radius: 8px;
  outline: none;
}
.composer-row textarea:focus {
  border-color: var(--brand);
  box-shadow: 0 0 0 3px rgba(249, 115, 22, 0.08);
}
.composer-row button {
  height: 34px;
  padding: 0 14px;
}

/* 命令面板 */
.palette {
  position: absolute;
  left: 12px;
  right: 12px;
  bottom: 100%;
  margin-bottom: 6px;
  background: #fff;
  border: 1px solid rgba(0, 0, 0, 0.1);
  border-radius: 10px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.1);
  padding: 6px;
  max-height: 280px;
  overflow: auto;
  z-index: 10;
}
.palette-group {
  padding: 4px 8px;
  font-size: 10px;
  letter-spacing: 0.04em;
  color: #9ca3af;
  text-transform: uppercase;
}
.palette-item {
  display: flex;
  align-items: baseline;
  gap: 8px;
  width: 100%;
  text-align: left;
  padding: 6px 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text);
  cursor: pointer;
}
.palette-item.active,
.palette-item:hover {
  background: #fff7ed;
}
.palette-tool {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 4px 8px;
  font-size: 12px;
  color: var(--text-2);
}
.p-cmd {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  color: var(--brand);
  flex-shrink: 0;
}
.p-title {
  font-size: 12px;
  flex-shrink: 0;
}
.p-hint {
  font-size: 11px;
  color: #9ca3af;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.palette-foot {
  padding: 6px 8px 2px;
  font-size: 10px;
  color: #d1d5db;
  border-top: 1px solid rgba(0, 0, 0, 0.05);
  margin-top: 4px;
}

/* 产物区 */
.workspace {
  background: #fff;
}
.pane-head {
  flex: 0 0 40px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 14px;
  border-bottom: 1px solid rgba(0, 0, 0, 0.06);
  font-size: 11.5px;
  color: var(--text-2);
}
.pane-title {
  flex-shrink: 0;
  font-weight: 600;
  color: #374151;
}
.draft-tag {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: 4px;
  background: #f0fbfa;
  color: #0b6b6a;
  font-size: 10.5px;
}
.filebar {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
}
.pane-actions {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.editor-wrap {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.pane-empty {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 0 40px;
  text-align: center;
  background: #fff;
}
.pane-empty .pe-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: #374151;
}
.pane-empty .pe-hint {
  margin: 0 0 10px;
  max-width: 380px;
  font-size: 12px;
  line-height: 1.7;
  color: #9ca3af;
}
.pane-empty code {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  background: #f3f4f6;
  border-radius: 4px;
  padding: 1px 5px;
}
.mini {
  flex-shrink: 0;
  height: 22px;
  padding: 0 7px;
  font-size: 10.5px;
  border-radius: 4px;
  border: 1px solid rgba(249, 115, 22, 0.35);
  background: #fff;
  color: var(--brand);
  cursor: pointer;
  white-space: nowrap;
}
.mini:hover {
  background: #fff7ed;
}
.mini.warn {
  border-color: rgba(14, 165, 164, 0.5);
  color: #0b6b6a;
  background: #f0fbfa;
}
.recovery-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 14px;
  border-bottom: 1px solid rgba(249, 115, 22, 0.25);
  background: #fff7ed;
  font-size: 11.5px;
  color: #b45309;
}
.recovery-bar .rb-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.factcheck-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 14px;
  border-bottom: 1px solid rgba(0, 0, 0, 0.06);
  background: #fafafa;
  font-size: 11px;
  color: #374151;
}
.fc-summary {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.editor {
  flex: 1;
  overflow: auto;
  padding: 22px 28px;
}
.raw-editor {
  flex: 1;
  width: 100%;
  min-height: 60vh;
  border: 0;
  outline: none;
  resize: none;
  padding: 28px 40px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12.5px;
  line-height: 1.8;
  color: var(--text);
  background: #fff;
}
.editor :deep(.ProseMirror) {
  max-width: 720px;
  margin: 0 auto;
  min-height: 100%;
  outline: none;
  font-size: 14.5px;
  line-height: 1.8;
}
.editor :deep(.ProseMirror h1) {
  font-size: 22px;
  line-height: 1.4;
  margin: 0 0 12px;
}
.editor :deep(.ProseMirror h2) {
  font-size: 16px;
  margin: 22px 0 8px;
}
.editor :deep(.ProseMirror blockquote) {
  margin: 10px 0;
  padding: 6px 12px;
  border-left: 3px solid var(--accent);
  background: #f6fbfb;
  color: #374151;
}
.editor :deep(.ProseMirror p) {
  margin: 0 0 10px;
}
.editor :deep(.ProseMirror .is-editor-empty:first-child::before) {
  content: attr(data-placeholder);
  color: #c4c9d1;
  float: left;
  height: 0;
  pointer-events: none;
}

/* 没配模型时的入口 */
.setup-cta {
  margin-top: 14px;
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11.5px;
  color: #b45309;
}
.setup-cta .mini {
  height: 24px;
  border-color: rgba(249, 115, 22, 0.5);
}

/* 首启引导 */
.onboarding {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #fff;
}
.ob-card {
  width: 820px;
  max-width: 94vw;
  max-height: 88vh;
  display: flex;
  flex-direction: column;
  border: 1px solid rgba(0, 0, 0, 0.08);
  border-radius: 14px;
  box-shadow: 0 18px 60px rgba(0, 0, 0, 0.08);
  overflow: hidden;
}
.ob-head {
  flex: 0 0 52px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 20px;
  border-bottom: 1px solid rgba(0, 0, 0, 0.06);
}
.ob-logo {
  font-size: 15px;
  font-weight: 700;
}
.ob-logo span {
  margin-left: 6px;
  font-size: 11px;
  font-weight: 400;
  color: #9ca3af;
}
.ob-step {
  font-size: 11px;
  color: #9ca3af;
}
.ob-body {
  padding: 24px;
  overflow: auto;
}
.ob-body h2 {
  margin: 0 0 8px;
  font-size: 20px;
}
.ob-note {
  margin: 0 0 16px;
  font-size: 12.5px;
  line-height: 1.7;
  color: #6b7280;
}
.ob-langs {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}
.ob-lang {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 18px;
  text-align: left;
  border: 1px solid rgba(0, 0, 0, 0.1);
  border-radius: 10px;
  background: #fff;
  cursor: pointer;
}
.ob-lang:hover,
.ob-lang.active {
  border-color: var(--brand);
  background: #fff7ed;
}
.ob-lang strong {
  font-size: 15px;
}
.ob-lang span {
  font-size: 11px;
  color: #9ca3af;
  line-height: 1.6;
}
.ob-path {
  padding: 12px;
  border-radius: 8px;
  background: #f9fafb;
  border: 1px solid rgba(0, 0, 0, 0.06);
}
.ob-path code {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  color: #374151;
  word-break: break-all;
}
.ob-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 16px;
}
.ob-error {
  margin: 10px 0 0;
  font-size: 12px;
  color: #dc2626;
}
.ob-table {
  max-height: 46vh;
  overflow: auto;
  border: 1px solid rgba(0, 0, 0, 0.06);
  border-radius: 8px;
}
.ob-table table {
  width: 100%;
  border-collapse: collapse;
  font-size: 11.5px;
}
.ob-table th,
.ob-table td {
  padding: 7px 10px;
  text-align: left;
  border-bottom: 1px solid rgba(0, 0, 0, 0.05);
  vertical-align: top;
}
.ob-table th {
  position: sticky;
  top: 0;
  background: #fafafa;
  color: #6b7280;
  font-weight: 600;
}
.ob-table code {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10.5px;
  color: #374151;
}

/* 工具卡内审批 */
.tc-approval {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px dashed rgba(180, 83, 9, 0.3);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.tc-approval-wait {
  font-size: 11px;
  color: #b45309;
}
.tc-approval-actions {
  display: flex;
  gap: 8px;
}
.tc-approval-done {
  font-size: 11px;
  color: #6b7280;
}

/* 改稿进度 / 历史提议 */
.progress-hint {
  margin: 8px 14px 0;
  font-size: 11.5px;
  color: #b45309;
}
.rewrite-chip {
  border-color: rgba(249, 115, 22, 0.45);
  color: #b45309;
}
.proposal-card.history {
  margin: 6px 0;
  background: #fbfbfb;
  border-color: rgba(0, 0, 0, 0.08);
}
.proposal-history-note {
  font-size: 10.5px;
  color: #9ca3af;
  text-align: right;
}

/* 改稿提议 / 撤销条 */
.proposal-card {
  margin: 8px 14px 0;
  border: 1px solid rgba(249, 115, 22, 0.35);
  border-radius: 10px;
  background: #fffaf5;
  padding: 10px 12px;
}
.proposal-head {
  display: flex;
  gap: 8px;
  align-items: baseline;
  font-size: 12.5px;
}
.proposal-reason {
  color: #6b7280;
  font-size: 11.5px;
}
.proposal-diff {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
  margin: 8px 0;
}
.proposal-edit + .proposal-edit {
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px dashed rgba(0, 0, 0, 0.08);
}
.proposal-edit-index {
  font-size: 10.5px;
  color: #9ca3af;
}
.proposal-side {
  border: 1px solid rgba(0, 0, 0, 0.06);
  border-radius: 8px;
  background: #fff;
  padding: 6px 8px;
  min-width: 0;
}
.proposal-side > span {
  font-size: 10.5px;
  color: #9ca3af;
}
.proposal-side pre {
  margin: 4px 0 0;
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 11.5px;
  line-height: 1.6;
  max-height: 120px;
  overflow: auto;
  font-family: inherit;
}
.proposal-side.new pre {
  color: #0f766e;
}
.proposal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.undo-bar {
  margin: 6px 14px 0;
  font-size: 11.5px;
  color: #6b7280;
  display: flex;
  align-items: center;
  gap: 8px;
}

/* 设置抽屉 */
.settings-overlay {
  position: fixed;
  inset: 0;
  z-index: 40;
  display: flex;
  justify-content: flex-end;
  background: rgba(17, 24, 39, 0.28);
}
.settings-panel {
  width: 420px;
  max-width: 92vw;
  height: 100%;
  display: flex;
  flex-direction: column;
  background: #fff;
  border-left: 1px solid rgba(0, 0, 0, 0.08);
  box-shadow: -8px 0 24px rgba(0, 0, 0, 0.08);
}
.sp-head {
  flex: 0 0 46px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 16px;
  border-bottom: 1px solid rgba(0, 0, 0, 0.08);
}
.sp-head h2 {
  margin: 0;
  font-size: 14px;
  font-weight: 700;
}
.sp-body {
  flex: 1;
  overflow: auto;
  padding: 12px 16px;
}
.sp-section {
  padding: 12px 0;
  border-bottom: 1px solid rgba(0, 0, 0, 0.06);
}
.sp-section h3 {
  margin: 0 0 8px;
  font-size: 12px;
  font-weight: 600;
  color: #374151;
}
.sp-radio {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  margin: 4px 0;
  cursor: pointer;
}
.sp-note {
  margin: 4px 0;
  font-size: 11px;
  line-height: 1.6;
  color: #9ca3af;
}
.sp-note code,
.sp-paths code,
.sp-warn code {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10.5px;
  color: #374151;
  word-break: break-all;
}
.sp-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 8px 0 4px;
}
.sp-form label,
.sp-inline {
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 11px;
  color: #6b7280;
}
.sp-inline {
  flex-direction: row;
  align-items: center;
  gap: 8px;
}
.sp-form input,
.sp-inline input,
.sp-section textarea {
  padding: 6px 8px;
  font: inherit;
  font-size: 12px;
  border: 1px solid rgba(0, 0, 0, 0.12);
  border-radius: 6px;
  outline: none;
  background: #fff;
}
.sp-form input:focus,
.sp-inline input:focus,
.sp-section textarea:focus {
  border-color: #f97316;
}
.sp-inline input {
  width: 120px;
}
.sp-section textarea {
  width: 100%;
  resize: vertical;
  line-height: 1.6;
}
.sp-warn {
  margin: 0;
  font-size: 10.5px;
  line-height: 1.6;
  color: #b45309;
}
.sp-usage {
  display: flex;
  gap: 12px;
  margin-bottom: 8px;
  font-size: 11.5px;
  color: #374151;
}
.sp-paths p {
  display: flex;
  gap: 8px;
  margin: 4px 0;
  font-size: 10.5px;
  color: #9ca3af;
}
.sp-paths p span {
  flex-shrink: 0;
  width: 28px;
}
.sp-foot {
  flex: 0 0 54px;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 16px;
  border-top: 1px solid rgba(0, 0, 0, 0.08);
  background: #fafafa;
}

/* 状态栏 */
.statusbar {
  flex: 0 0 26px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 12px;
  font-size: 10.5px;
  color: var(--text-2);
  border-top: 1px solid var(--line);
  background: #fafafa;
}
.status-text {
  max-width: 46%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dot {
  flex-shrink: 0;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
}
.dot.busy {
  background: var(--brand);
}
.sep {
  color: #d1d5db;
}
.spacer {
  flex: 1;
}
.muted {
  color: #9ca3af;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pathhint {
  max-width: 30%;
}
</style>
