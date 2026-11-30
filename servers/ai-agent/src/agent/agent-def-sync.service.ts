import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AgentRegistry,
  AgentDefinition,
  CapabilityRef,
  SkillRef,
  ToolRegistry,
  ClientRegistry,
  McpToolMeta,
  ThinkingOption,
} from '@kedouai/agent-core';
import { McpService } from '../mcp/mcp.service';
import { diffUncoveredModels } from './model-coverage';
import { BUILTIN_TOKENHUB_MODELS, ModelCatalogService } from './model-catalog.service';

/**
 * 需要 collectionId 入参的 knowledge 工具（按集合操作 → 必须显式绑定集合）。
 *
 * 其余 knowledge 工具（knowledge_list / knowledge_status）是**集合无关**的：
 * 它们的可见性取决于「该 agent 是否绑定了至少一个集合」，而不是它自己带 collectionId
 * （开放决策 7 = C 的原意：不绑定任何集合的 agent 无知识工具可调）。
 * 早期实现对本集合外的工具也强制要求 config.collectionId，导致 knowledge_list 被跳过注册。
 */
export const KNOWLEDGE_COLLECTION_SCOPED_TOOLS = new Set([
  'knowledge_search',
  'knowledge_ingest',
  'knowledge_delete',
]);

/** 逗号分隔的 model 配置 → 去重后的数组（与 model-catalog 的解析口径一致） */
function splitModelIds(raw: string | undefined): string[] {
  const seen = new Set<string>();
  for (const item of (raw || '').split(',')) {
    const v = item.trim();
    if (v) seen.add(v);
  }
  return [...seen];
}

/**
 * Agent 定义同步器（一期）
 *
 * 从 ai-service `GET /internal/agent-definitions` 拉取 published 且 enabled 的定义，
 * 转成 AgentDefinition 后 `AgentRegistry.upsert()` 覆盖本地注册表。
 *
 * 生命周期由宿主 AgentModule 控制：先注册代码内置定义（upsert 兜底），再调用
 * `start()` 做首次同步 + 定时轮询，保证 DB 定义优先于代码定义。
 *
 * 额外职责：对定义中的 mcp 能力做懒加载注册（幂等），让 capabilities 里的
 * mcp:module/tool 变成可被 Agent 引擎调用的远程工具。
 *
 * 分层约束：本服务在 Nest 服务层，只通过 HTTP 拉取 ai-service；不直接碰数据库。
 */
@Injectable()
export class AgentDefSyncService {
  private readonly logger = new Logger(AgentDefSyncService.name);
  private readonly endpoint: string;
  private readonly pollMs: number;
  private timer?: ReturnType<typeof setInterval>;
  private started = false;
  /** 「MCP 网关未配置」告警只打一次，避免每个 agent 定义轮询时刷屏 */
  private mcpUnavailableWarned = false;
  /**
   * 上次已告警的缺口集合签名（`missing.join(',')`）。
   * 同一缺口只报一次（30s 轮询否则刷屏）；缺口集合变化或消失后清空，让复发能再报。
   * 取代原按 `agentId:model` 逐条去重的 `warnedModels`——聚合告警下逐条 key 没有意义。
   */
  private warnedCoverageSignature: string | null = null;

  constructor(
    private readonly configService: ConfigService,
    private readonly agentRegistry: AgentRegistry,
    private readonly toolRegistry: ToolRegistry,
    private readonly mcpService: McpService,
    private readonly clientRegistry: ClientRegistry,
    /** 仅用于读取「当前生效来源 db|env|builtin」措辞；缺失时判据照常工作 */
    @Optional() private readonly modelCatalog?: ModelCatalogService,
  ) {
    const base = this.configService.get<string>('AI_SERVICE_URL', 'http://localhost:6003');
    this.endpoint = `${base.replace(/\/$/, '')}/internal/agent-definitions`;
    this.pollMs = Number(this.configService.get('AGENT_DEF_POLL_MS', '30000')) || 30000;
  }

  /** 由宿主模块在注册内置定义后调用：首次同步 + 启动轮询 */
  start(): void {
    if (this.started) return;
    this.started = true;
    void this.sync();
    this.timer = setInterval(() => {
      if (this.started) void this.sync();
    }, this.pollMs);
    this.logger.log(`Agent 定义同步已启动：${this.endpoint}（每 ${this.pollMs}ms 轮询）`);
  }

  /** 由宿主模块在销毁时调用：停止轮询 */
  stop(): void {
    this.started = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async sync(): Promise<void> {
    try {
      const res = await fetch(this.endpoint, { signal: AbortSignal.timeout(10000) });
      if (!res.ok) {
        this.logger.warn(`拉取 Agent 定义失败: status=${res.status}`);
        return;
      }
      const rows = (await res.json()) as Array<Record<string, unknown>>;
      if (!Array.isArray(rows)) {
        this.logger.warn('Agent 定义响应格式异常（非数组）');
        return;
      }
      let updated = 0;
      const defs: AgentDefinition[] = [];
      for (const row of rows) {
        const def = this.toAgentDefinition(row);
        if (!def) continue;
        this.agentRegistry.upsert(def);
        this.registerMcpCapabilities(def);
        defs.push(def);
        updated++;
      }
      // 覆盖判据必须看「全部引用 × 生效清单」的全景，所以放在循环之后统一判一次，
      // 而不是每个 def 判一次（逐条判不出「清单缺项 vs 引用写错」）。
      this.assertCatalogCoverage(defs);
      if (updated > 0) {
        this.logger.log(`Agent 定义同步完成，覆盖 ${updated} 个`);
      }
    } catch (e) {
      this.logger.warn(`Agent 定义同步异常: ${(e as Error).message}`);
    }
  }

  /**
   * 跨层覆盖判据：agent 引用的 model 是否真的落在**当前生效清单**里。
   *
   * 为什么不能沿用逐条 `assertModelRegistered`（2026-11-30 实测教训）：
   * 逐条判定只能回答「这个 key 在注册表里吗」，答不上「**为什么不在**」。
   * 于是 59 小时里攒下 125 条措辞像「某个 agent 配错了 model」的 ERROR，
   * 而真因是**当前生效清单缺项**——兜底链第 2 级只配了 2 项、缺 deepseek-v4-flash，
   * 且「第 2 级有值就不再往第 3 级走」，于是永远缺。校验点（引用 vs 注册表）与
   * 清单来源（DB/env/builtin）不在同一层，是分层断裂。
   *
   * 本方法把「生效清单」与「全部引用」一次性对齐，并**把原因分两类**写进同一条日志：
   * ① agent 引用了任何一级清单里都不存在的 id（定义写错，去改 agent）；
   * ② 该 id 在配置级候选里存在、却没进当前生效清单（清单来源/优先级问题）。
   */
  private assertCatalogCoverage(defs: AgentDefinition[]): void {
    // 生效清单 = 注册表里**全部**已注册 key，而不是 catalog.getState().models。
    // 🔴 hy3 由 Hy3Client 单独注册、刻意不在字典 / TOKENHUB_MODELS / BUILTIN 任何一级
    // 清单里（设计如此，apply() 还会把混进清单的 hy3 剔掉以免覆盖 Hy3Client）。
    // 若拿清单当基准，所有引用 hy3 的 agent 都会被误报成缺口 → 每 30s 一条假 ERROR。
    // 注册表 key 与 `get()` / `getOrFallback()` 的查找语义严格同义：查得到才算覆盖。
    const registeredModels = this.clientRegistry.listModels().map((m) => m.id);

    // 首轮就绪判断：catalog 首次同步是异步的（module 里 `void sync()`），且本服务
    // start() 排在它之前。此时 registry 还是启动初值（env/内置），据此报缺口是纯噪音。
    const state = this.modelCatalog ? this.modelCatalog.getState() : null;
    if (state && state.lastSyncAt == null) return;

    const missing = diffUncoveredModels(
      registeredModels,
      defs.map((d) => d.model),
    );
    if (!missing.length) {
      // 缺口消失 → 允许下次复发时重新告警
      this.warnedCoverageSignature = null;
      return;
    }
    const signature = missing.join(',');
    if (this.warnedCoverageSignature === signature) return;
    this.warnedCoverageSignature = signature;

    const missingSet = new Set(missing);
    const affectedAgents = defs.filter((d) => missingSet.has(String(d.model || '').trim())).length;

    // 原因分类基准 = 配置级候选（代码内置 ∪ env）。出现在这里但没进生效清单 =
    // 清单来源问题；完全不在这里 = agent 引用了不存在的 model。
    const configured = new Set([
      ...splitModelIds(BUILTIN_TOKENHUB_MODELS),
      ...splitModelIds(this.configService.get<string>('TOKENHUB_MODELS')),
    ]);
    const unknownRef = missing.filter((m) => !configured.has(m));
    const catalogGap = missing.filter((m) => configured.has(m));
    const reasons: string[] = [];
    if (unknownRef.length) {
      reasons.push(
        `① 「agent 引用了不存在的 model」=[${unknownRef.join(', ')}]` +
          `（该 id 在字典/TOKENHUB_MODELS/内置清单里都不存在，请改 agent 定义）`,
      );
    }
    if (catalogGap.length) {
      reasons.push(
        `② 「当前生效清单缺该 model」=[${catalogGap.join(', ')}]` +
          `（配置里存在但未生效，查模型清单一/二/三级来源与优先级）`,
      );
    }

    this.logger.error(
      `Agent 模型未注册（跨层覆盖判据）：${affectedAgents} 个 agent 受影响、` +
        `缺失 ${missing.length} 个 model，运行期会静默回退 hy3。` +
        `当前来源=${state?.source ?? 'unknown'}；缺失=[${missing.join(', ')}]；` +
        `已注册=[${registeredModels.join(', ')}]；原因分类：${reasons.join('；')}`,
    );
  }

  private toAgentDefinition(row: Record<string, unknown>): AgentDefinition | null {
    const id = String(row.id ?? '');
    const name = String(row.name ?? '');
    const systemPrompt = String(row.systemPrompt ?? '');
    const model = String(row.model ?? '');
    if (!id || !name || !systemPrompt || !model) {
      this.logger.warn(`Agent 定义缺必要字段，跳过: id=${id || 'unknown'}`);
      return null;
    }
    const memory = (row.memory as { compactionThreshold?: number; keepRecent?: number; enabled?: boolean }) ?? {};

    const capabilities = Array.isArray(row.capabilities)
      ? (row.capabilities as CapabilityRef[])
      : undefined;
    const skills = Array.isArray(row.skills) ? (row.skills as SkillRef[]) : undefined;

    // 本地工具 + MCP 工具名（mcp 用短名，注册/调用都走短名）
    const localTools = capabilities
      ? capabilities.filter((c) => c.type === 'tool' && c.enabled !== false).map((c) => c.ref)
      : Array.isArray(row.tools)
        ? (row.tools as string[])
        : [];
    const mcpTools = capabilities
      ? capabilities
          .filter((c) => c.type === 'mcp' && c.enabled !== false)
          .map((c) => c.ref.split('/').pop() || c.ref)
      : [];

    return {
      id,
      name,
      // 意图路由线索：由后台定义提供，随 30s 轮询实时生效（不要在本服务里写默认值）
      description: row.description != null ? String(row.description) : null,
      keywords: Array.isArray(row.keywords) ? (row.keywords as string[]) : null,
      systemPrompt,
      model,
      // 版本快照（Phase2.3：随定义下发，供回放/遥测/成本统计区分版本）
      version: row.version != null ? Number(row.version) : undefined,
      tools: [...localTools, ...mcpTools],
      capabilities,
      skills,
      maxSteps: Number(row.maxSteps) || 10,
      // C7 生成参数：一律 null 兜底（null = 沿用客户端默认，行为与未配置一致）
      temperature: typeof row.temperature === 'number' ? row.temperature : null,
      maxTokens: typeof row.maxTokens === 'number' ? row.maxTokens : null,
      topP: typeof row.topP === 'number' ? row.topP : null,
      thinking: this.parseThinking(row.thinking),
      streaming: row.streaming === false ? false : true,
      memory: {
        compactionThreshold: Number(memory.compactionThreshold) || 20,
        keepRecent: Number(memory.keepRecent) || 6,
        enabled: memory.enabled !== false,
      },
    };
  }

  /**
   * 解析思考开关（C7 thinking 列，D1 值域收紧）。
   *
   * 合法形状仅 `{"type":"enabled"}` / `{"type":"disabled"}`（值域 enabled|disabled|null）。
   * 存量值若带 `budget_tokens`，运行时读作显式 budget（向后兼容，UI 不暴露）。
   * 非法形状按 NULL 处理并 WARN（防联调期旧形状污染）——null = 未配置，
   * 走优先级链下层（env → 形态默认），与「未配置」语义一致。
   */
  private parseThinking(raw: unknown): ThinkingOption | null {
    if (raw == null) return null;
    if (typeof raw !== 'object') {
      this.logger.warn(`thinking 列形状非法（${typeof raw}），按 NULL 处理`);
      return null;
    }
    const t = raw as { type?: unknown; budget_tokens?: unknown };
    if (t.type !== 'enabled' && t.type !== 'disabled') {
      this.logger.warn(`thinking.type 值域非法（${JSON.stringify(t.type)}），按 NULL 处理`);
      return null;
    }
    const opt: ThinkingOption = { type: t.type };
    if (typeof t.budget_tokens === 'number' && Number.isFinite(t.budget_tokens)) {
      opt.budget_tokens = t.budget_tokens;
    }
    return opt;
  }

  /**
   * 按定义中的 mcp 能力注册懒加载远程工具（幂等）。
   * 注册名 = mcp:module/tool 的 tool 短名；schema 宽松（MCP 网关侧校验参数）。
   */
  private registerMcpCapabilities(def: AgentDefinition): void {
    if (!this.mcpService.isAvailable()) {
      // 未配置 MCP 网关时静默跳过会导致「服务健康但工具全丢」——运行时才报「工具未注册」，
      // 排查成本高（真实事故：dev 环境 .env 缺 MCP_GATEWAY_URL）。这里显式告警一次。
      if (!this.mcpUnavailableWarned) {
        this.mcpUnavailableWarned = true;
        this.logger.warn(
          'MCP_GATEWAY_URL 未配置：所有 mcp 类能力（如 knowledge_list/knowledge_search）将被跳过注册，' +
            '运行时调用会报「工具未注册」。请在 .env 配置 MCP_GATEWAY_URL（如 http://127.0.0.1:6006）后重启本服务。',
        );
      }
      return;
    }
    // 配置已恢复时重置告警标志，便于下一次异常时再次告警
    this.mcpUnavailableWarned = false;
    const mcpCaps = (def.capabilities ?? []).filter((c) => c.type === 'mcp' && c.enabled !== false);

    // 知识集合绑定（开放决策 7 = C）：按集合操作的知识工具（search/ingest/delete）调用时
    // collectionId 必须 ∈ 本定义 capabilities 里显式绑定的集合集（config.collectionId）。
    // 缺 collectionId 的**按集合操作**能力视为装配错误 → 跳过注册（宁可明确错误，不静默放行全部集合）。
    const boundCollectionsByTool = new Map<string, string[]>();
    for (const cap of mcpCaps) {
      const [module, tool] = cap.ref.split('/');
      if (module !== 'knowledge' || !tool) continue;
      if (!KNOWLEDGE_COLLECTION_SCOPED_TOOLS.has(tool)) continue;
      const raw = (cap.config ?? {}) as { collectionId?: unknown };
      if (typeof raw.collectionId !== 'string' || !raw.collectionId) {
        this.logger.warn(`knowledge 能力缺少 config.collectionId，跳过注册: ${cap.ref}`);
        continue;
      }
      const arr = boundCollectionsByTool.get(tool) ?? [];
      arr.push(raw.collectionId);
      boundCollectionsByTool.set(tool, arr);
    }
    // 是否绑定了至少一个集合 —— 集合无关的知识工具（knowledge_list/status）的注册前提
    const hasKnowledgeBinding = boundCollectionsByTool.size > 0;

    for (const cap of mcpCaps) {
      const [module, tool] = cap.ref.split('/');
      if (!module || !tool) continue;
      if (module === 'knowledge') {
        const scoped = KNOWLEDGE_COLLECTION_SCOPED_TOOLS.has(tool);
        // 按集合操作但未绑定集合（收集阶段已 WARN）：不注册，避免"注册了却必然被拒"
        if (scoped && !boundCollectionsByTool.has(tool)) continue;
        // 集合无关的知识工具：agent 未绑定任何集合则不注册（决策 7 = C：无绑定即无知识工具）
        if (!scoped && !hasKnowledgeBinding) {
          this.logger.warn(`agent 未绑定任何知识集合，跳过注册集合无关知识工具: ${cap.ref}`);
          continue;
        }
      }
      if (this.toolRegistry.has(tool)) continue;
      const meta: McpToolMeta = {
        name: tool,
        module,
        description: `MCP 远程工具 ${cap.ref}`,
        inputSchema: { type: 'object', properties: {} },
      };
      // 能力级运行时配置：longRunning 时自动轮询长任务到终态
      const runtime = (cap.config ?? {}) as {
        longRunning?: boolean;
        maxWaitMs?: number;
        timeoutMs?: number;
        intervalMs?: number;
      };
      try {
        const binding = module === 'knowledge'
          ? { allowedCollections: boundCollectionsByTool.get(tool) }
          : undefined;
        this.mcpService.registerMcpTool(this.toolRegistry, meta, runtime, binding);
        this.logger.log(
          `已注册 MCP 能力（懒加载）: ${cap.ref}${runtime.longRunning ? ' [长任务]' : ''}`,
        );
      } catch (err) {
        this.logger.warn(`MCP 能力注册跳过（可能冲突）: ${cap.ref} - ${(err as Error).message}`);
      }
    }
  }
}
