import { Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { CapabilityRef, SkillRef, ThinkingOption } from '@kedouai/agent-core';
import { AgentDefinitionEntity } from './entities/agent-definition.entity';
import { AgentDefinitionVersionEntity } from './entities/agent-definition-version.entity';
import { SkillService } from '../skill/skill.service';

/** Agent 定义的可编辑字段（对应 AgentDefinition） */
export interface AgentDefinitionPayload {
  name: string;
  systemPrompt: string;
  model: string;
  tools: string[];
  /** 能力数组（tool/mcp/skill）。可选：不传时后端从 tools 派生 */
  capabilities?: CapabilityRef[];
  maxSteps: number;
  /**
   * 采样温度（C7 生成参数）。与 `topP` **互斥** —— 二者只允许填其一，
   * 保存时校验（同时填 = BadRequest），因为同填后「输出时好时坏」无法归因。
   */
  temperature?: number | null;
  /** 输出 token 上限；null / 不传 = 沿用客户端 / 网关默认 */
  maxTokens?: number | null;
  /** 核采样 top_p；与 `temperature` 互斥 */
  topP?: number | null;
  /**
   * 思考预算覆盖 `{ type: 'enabled' | 'disabled', budget_tokens?: number }`。
   * null / 不传 = 沿用客户端按模型名推断的默认行为。
   * ⚠️ 意图分类链路不受此字段控制（固定 disabled，见 contracts.md C7-d）。
   */
  thinking?: ThinkingOption | null;
  memory: { compactionThreshold: number; keepRecent: number; enabled: boolean };
  /** 是否流式输出（默认 true） */
  streaming?: boolean;
  /**
   * 一句话用途说明（可选）。
   *
   * ⚠️ 这是**意图路由的数据源**：IntentService 把它与 keywords 一起喂给 LLM 分类器，
   * 后台改这里即刻改变路由行为，无需发版。写清楚「这个 agent 负责什么」。
   */
  description?: string | null;
  /**
   * 路由关键词（可选）：命中即规则路由（零 LLM 开销），如 bianbian 的「画画 / 生图 / 变变」。
   * 与 description 一样作为路由线索下发，后台可改。
   */
  keywords?: string[] | null;
}

/** admin 操作用户信息（来自 req.user） */
export interface OperatorInfo {
  id?: string | number;
  username?: string;
  [key: string]: unknown;
}

/**
 * Agent 定义配置化服务（一期）
 *
 * 职责：把 agent 定义从代码迁移到数据库，支持 CRUD / 发布 / 启停 / 版本回滚，
 * 并对外暴露"published 且 enabled"的定义供各服务（ai-agent / ai-service）启动 + 轮询拉取。
 *
 * 约束：本服务在 ai-service（Nest 服务层）内，持有数据库访问；不涉及 agent-core。
 */
@Injectable()
export class AgentDefService {
  private readonly logger = new Logger(AgentDefService.name);

  constructor(
    @InjectRepository(AgentDefinitionEntity)
    private readonly defRepo: Repository<AgentDefinitionEntity>,
    @InjectRepository(AgentDefinitionVersionEntity)
    private readonly verRepo: Repository<AgentDefinitionVersionEntity>,
    private readonly skillService: SkillService,
    private readonly configService: ConfigService,
  ) {}

  /** 列表（全部定义，含状态/版本/启用） */
  async list() {
    const rows = await this.defRepo.find({ order: { createdAt: 'DESC' } });
    return rows.map((r) => this.toView(r));
  }

  /** 单条详情 */
  async get(id: string) {
    const row = await this.defRepo.findOne({ where: { id } });
    if (!row) throw new NotFoundException(`Agent ${id} 不存在`);
    return this.toView(row);
  }

  /** 新建（创建为草稿，不发布） */
  async create(id: string, payload: AgentDefinitionPayload) {
    const exists = await this.defRepo.findOne({ where: { id } });
    if (exists) throw new BadRequestException(`Agent ${id} 已存在，请改用编辑`);
    this.assertTuningParams(payload);
    const { capabilities, tools } = this.normalizeCapabilities(payload);
    const skills = await this.resolveSkills(capabilities);
    const row = this.defRepo.create({
      id,
      name: payload.name,
      description: payload.description ?? null,
      keywords: payload.keywords ?? null,
      systemPrompt: payload.systemPrompt,
      model: payload.model,
      tools,
      capabilities,
      skills,
      maxSteps: payload.maxSteps,
      temperature: payload.temperature ?? null,
      maxTokens: payload.maxTokens ?? null,
      topP: payload.topP ?? null,
      thinking: payload.thinking ?? null,
      memory: payload.memory,
      streaming: payload.streaming ?? true,
      version: 0,
      status: 'draft',
      enabled: true,
      publishedAt: null,
      updatedBy: null,
    });
    const saved = await this.defRepo.save(row);
    return this.toView(saved);
  }

  /** 保存草稿（不发布，不生成新版本；已发布的可编辑生成新草稿，等下次 publish） */
  async update(id: string, payload: AgentDefinitionPayload, operator?: OperatorInfo) {
    const row = await this.defRepo.findOne({ where: { id } });
    if (!row) throw new NotFoundException(`Agent ${id} 不存在`);
    this.assertTuningParams(payload);
    const { capabilities, tools } = this.normalizeCapabilities(payload);
    const skills = await this.resolveSkills(capabilities);
    row.name = payload.name;
    row.description = payload.description ?? null;
    row.keywords = payload.keywords ?? null;
    row.systemPrompt = payload.systemPrompt;
    row.model = payload.model;
    row.tools = tools;
    row.capabilities = capabilities;
    row.skills = skills;
    row.maxSteps = payload.maxSteps;
    row.temperature = payload.temperature ?? null;
    // C7 三字段走「**传了才覆盖**」语义，而不是 `?? null`：
    // 老前端（表单还没这三个控件）保存时 payload 里根本没有它们，若用 `?? null`
    // 会把后台已配的参数**静默清空**，且同一次保存还会把定义降级为 draft。
    // 想清空请显式传 null。（temperature 沿用原全量语义，避免动到既有行为）
    if (payload.maxTokens !== undefined) row.maxTokens = payload.maxTokens;
    if (payload.topP !== undefined) row.topP = payload.topP;
    if (payload.thinking !== undefined) row.thinking = payload.thinking;
    row.memory = payload.memory;
    row.streaming = payload.streaming ?? true;
    // 已发布的定义被编辑后，标记为 draft，等重新 publish 生效（保留原版本号）
    if (row.status === 'published') {
      row.status = 'draft';
      row.publishedAt = null;
    }
    row.updatedBy = operator?.username ?? operator?.id?.toString() ?? null;
    const saved = await this.defRepo.save(row);
    return this.toView(saved);
  }

  /**
   * 发布：把当前内容写入历史版本表（version+1），并标记为 published。
   * 发布后，各服务轮询即可拉到新定义（运行时生效）。
   */
  async publish(id: string, operator?: OperatorInfo, changeNote?: string) {
    const row = await this.defRepo.findOne({ where: { id } });
    if (!row) throw new NotFoundException(`Agent ${id} 不存在`);

    const nextVersion = row.version + 1;
    const { capabilities, skills } = await this.ensureCapabilities(row);
    await this.verRepo.save(
      this.verRepo.create({
        agentId: row.id,
        version: nextVersion,
        name: row.name,
        description: row.description,
        keywords: row.keywords,
        systemPrompt: row.systemPrompt,
        model: row.model,
        tools: row.tools,
        capabilities,
        skills,
        maxSteps: row.maxSteps,
        temperature: row.temperature,
        maxTokens: row.maxTokens,
        topP: row.topP,
        thinking: row.thinking,
        memory: row.memory,
        streaming: row.streaming,
        changeNote: changeNote ?? null,
        createdBy: operator?.username ?? operator?.id?.toString() ?? null,
      }),
    );

    row.version = nextVersion;
    row.status = 'published';
    row.publishedAt = new Date();
    row.updatedBy = operator?.username ?? operator?.id?.toString() ?? null;
    const saved = await this.defRepo.save(row);
    this.logger.log(`Agent ${id} 发布 v${nextVersion}`);
    return this.toView(saved);
  }

  /** 启用/停用 */
  async setEnabled(id: string, enabled: boolean, operator?: OperatorInfo) {
    const row = await this.defRepo.findOne({ where: { id } });
    if (!row) throw new NotFoundException(`Agent ${id} 不存在`);
    row.enabled = enabled;
    row.updatedBy = operator?.username ?? operator?.id?.toString() ?? null;
    const saved = await this.defRepo.save(row);
    this.logger.log(`Agent ${id} enabled=${enabled}`);
    return this.toView(saved);
  }

  /** 历史版本列表 */
  async listVersions(id: string) {
    const rows = await this.verRepo.find({
      where: { agentId: id },
      order: { version: 'DESC' },
    });
    return rows.map((r) => ({
      id: r.id,
      agentId: r.agentId,
      version: r.version,
      changeNote: r.changeNote,
      createdBy: r.createdBy,
      createdAt: r.createdAt,
    }));
  }

  /** 回滚到指定版本：把该版本内容写回当前定义（作为新草稿），并发布为新版本 */
  async rollback(id: string, versionId: string, operator?: OperatorInfo) {
    const row = await this.defRepo.findOne({ where: { id } });
    if (!row) throw new NotFoundException(`Agent ${id} 不存在`);
    const ver = await this.verRepo.findOne({ where: { id: versionId, agentId: id } });
    if (!ver) throw new NotFoundException(`版本 ${versionId} 不存在`);

    // 用历史版本内容覆盖当前定义
    row.name = ver.name;
    row.description = ver.description;
    row.keywords = ver.keywords;
    row.systemPrompt = ver.systemPrompt;
    row.model = ver.model;
    row.tools = ver.tools;
    row.capabilities = ver.capabilities ?? this.deriveFromTools(ver.tools);
    row.skills = ver.skills ?? null;
    row.maxSteps = ver.maxSteps;
    row.temperature = ver.temperature;
    row.maxTokens = ver.maxTokens ?? null;
    row.topP = ver.topP ?? null;
    row.thinking = ver.thinking ?? null;
    row.memory = ver.memory;
    row.streaming = ver.streaming ?? true;

    // 发布为下一个版本
    const nextVersion = row.version + 1;
    await this.verRepo.save(
      this.verRepo.create({
        agentId: row.id,
        version: nextVersion,
        name: row.name,
        description: row.description,
        keywords: row.keywords,
        systemPrompt: row.systemPrompt,
        model: row.model,
        tools: row.tools,
        capabilities: row.capabilities,
        skills: row.skills,
        maxSteps: row.maxSteps,
        temperature: row.temperature,
        maxTokens: row.maxTokens,
        topP: row.topP,
        thinking: row.thinking,
        memory: row.memory,
        streaming: row.streaming,
        changeNote: `回滚自 v${ver.version}`,
        createdBy: operator?.username ?? operator?.id?.toString() ?? null,
      }),
    );
    row.version = nextVersion;
    row.status = 'published';
    row.publishedAt = new Date();
    row.updatedBy = operator?.username ?? operator?.id?.toString() ?? null;
    const saved = await this.defRepo.save(row);
    this.logger.log(`Agent ${id} 回滚到 v${ver.version} 并发布 v${nextVersion}`);
    return this.toView(saved);
  }

  /** 删除定义（谨慎使用） */
  async remove(id: string) {
    const row = await this.defRepo.findOne({ where: { id } });
    if (!row) throw new NotFoundException(`Agent ${id} 不存在`);
    await this.defRepo.remove(row);
    this.logger.log(`Agent ${id} 已删除`);
    return { ok: true };
  }

  /**
   * 供各服务拉取：返回所有 published 且 enabled 的定义（不含草稿/停用）
   */
  async getPublished(): Promise<AgentDefinitionEntity[]> {
    return this.defRepo.find({ where: { status: 'published', enabled: true } });
  }

  /**
   * 能力资产总览（Phase2.9 / D6.6，Phase3.9 补知识集合）：按 agent 聚合本地工具 / MCP 远程 /
   * 技能 / 知识集合。本地三类来自 DB 定义快照；知识集合 = 定义中 type:'mcp' 且 ref
   * 'knowledge/*' + config.collectionId 的绑定集（开放决策 7 = C），元数据拉 knowledge-service。
   */
  async capabilitiesOverview(agentId?: string) {
    const defs = await this.getPublished();
    const targets = agentId ? defs.filter((d) => d.id === agentId) : defs;
    // 预拉一次 knowledge-service 集合元数据；不可达则绑定集仍按 id 展示并标 unavailable
    const kMap = await this.fetchKnowledgeCollections();
    return targets.map((d) => {
      const caps: CapabilityRef[] = (d.capabilities ?? []).filter((c) => c.enabled !== false);
      const declared = Array.isArray(d.capabilities) && d.capabilities.length > 0;
      const tools = declared
        ? caps
            .filter((c) => c.type === 'tool')
            .map((c) => ({ type: 'tool' as const, name: c.ref, source: '代码注册' }))
        : (d.tools ?? []).map((t) => ({ type: 'tool' as const, name: t, source: '代码注册' }));
      const mcp = caps
        .filter((c) => c.type === 'mcp')
        .map((c) => ({
          type: 'mcp' as const,
          ref: c.ref,
          module: c.ref.split('/')[0] ?? '',
          name: c.ref.split('/').pop() ?? c.ref,
          source: 'mcp-gateway',
          longRunning: !!(c.config as { longRunning?: boolean } | undefined)?.longRunning,
        }));
      const skills: SkillRef[] = (d.skills ?? []) as SkillRef[];
      // 知识集合绑定（决策 7 = C：config.collectionId 显式引用即授权）
      const boundIds = [
        ...new Set(
          caps
            .filter((c) => c.type === 'mcp' && c.ref.startsWith('knowledge/'))
            .map((c) => (c.config as { collectionId?: string } | undefined)?.collectionId)
            .filter((id): id is string => !!id),
        ),
      ];
      const knowledge = boundIds.map((id) => {
        const meta = kMap.get(id);
        return {
          type: 'knowledge' as const,
          collectionId: id,
          name: meta?.name ?? id,
          source: 'knowledge-service',
          enabled: meta?.enabled ?? false,
          docCount: meta?.docCount ?? 0,
          available: !!meta,
          kServiceError: kMap.error ?? null,
        };
      });
      return {
        agentId: d.id,
        name: d.name,
        model: d.model,
        version: d.version,
        tools,
        mcp,
        skills: skills.map((s) => ({
          type: 'skill' as const,
          code: s.code,
          name: s.name,
          description: s.description,
          source: 'ai-service 技能库',
        })),
        knowledge,
        stats: { tools: tools.length, mcp: mcp.length, skills: skills.length, knowledge: knowledge.length },
      };
    });
  }

  /** 拉 knowledge-service 全部集合（id→元数据），不可达返回空 Map + error（分区降级，不整批失败） */
  private async fetchKnowledgeCollections(): Promise<
    Map<string, { name: string; enabled: boolean; docCount: number }> & { error?: string | null }
  > {
    const map = new Map() as Map<string, { name: string; enabled: boolean; docCount: number }> & {
      error?: string | null;
    };
    map.error = null;
    const url = this.configService.get<string>('KNOWLEDGE_SERVICE_URL', '');
    if (!url) return map;
    try {
      const key = this.configService.get<string>('INTERNAL_API_KEY', '');
      const res = await fetch(`${url.replace(/\/+$/, '')}/knowledge/mcp/list`, {
        headers: key ? { Authorization: `Bearer ${key}` } : {},
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) throw new Error(`knowledge-service HTTP ${res.status}`);
      const json = (await res.json()) as { data?: unknown } | unknown;
      const list = (Array.isArray(json) ? json : (json as { data?: unknown }).data ?? []) as Array<{
        id: string;
        name: string;
        enabled: boolean;
        docCount: number;
      }>;
      for (const c of list) {
        map.set(c.id, { name: c.name, enabled: c.enabled, docCount: c.docCount });
      }
    } catch (e) {
      map.error = e instanceof Error ? e.message : 'knowledge-service 不可达';
      this.logger.warn(`能力资产聚合: knowledge-service 拉取失败 - ${map.error}`);
    }
    return map;
  }

  /**
   * seed：确保内置 agent 定义在 DB 中存在（缺 id 则补录为 published v1）。
   *
   * DB 是 Agent 定义的唯一事实源（代码里的 *.agent.ts 已删除）。这里只做
   * “缺失补录”，不覆盖运营在 admin 编辑过的定义。部署升级时新增的内置定义
   * （如 deploy）会在此被补录，无需手动清库。
   */
  async seed() {
    const builtins = this.builtinSeeds();
    let seeded = 0;
    for (const b of builtins) {
      const existing = await this.defRepo.findOne({ where: { id: b.id } });
      if (existing) continue;
      const capabilities = b.capabilities ?? this.deriveFromTools(b.tools);
      await this.defRepo.save(
        this.defRepo.create({
          id: b.id,
          name: b.name,
          description: b.description ?? null,
          keywords: b.keywords ?? null,
          systemPrompt: b.systemPrompt,
          model: b.model,
          tools: b.tools,
          capabilities,
          skills: null,
          maxSteps: b.maxSteps,
          temperature: b.temperature ?? null,
          memory: b.memory,
          // 🔴 必须显式透传 streaming：本块是逐字段列举，漏一个就落列默认值 true。
          // 历史缺口（交接文档坑-5 / `78` §4.2）：`builtinSeeds()` 里写了 streaming:false，
          // 但这里不传 → 落库 streaming=1 → 半截 JSON 逐字推给端侧 → 空卡。
          streaming: b.streaming ?? true,
          version: 1,
          status: 'published',
          enabled: true,
          publishedAt: new Date(),
          updatedBy: 'seed',
        }),
      );
      await this.verRepo.save(
        this.verRepo.create({
          agentId: b.id,
          version: 1,
          name: b.name,
          description: b.description ?? null,
          keywords: b.keywords ?? null,
          systemPrompt: b.systemPrompt,
          model: b.model,
          tools: b.tools,
          capabilities,
          skills: null,
          maxSteps: b.maxSteps,
          temperature: b.temperature ?? null,
          memory: b.memory,
          // 版本快照同样要带上 streaming，否则版本回滚会把 streaming 丢掉（同上缺口）。
          streaming: b.streaming ?? true,
          changeNote: '初始 seed',
          createdBy: 'seed',
        }),
      );
      seeded++;
    }
    if (seeded > 0) {
      this.logger.log(`agent_definitions seed 补录完成，写入 ${seeded} 个内置 agent`);
    }
    return { seeded };
  }

  /**
   * 内置 agent 定义快照（一期 seed 数据源，迁移完成后可删）
   *
   * `model` 必须逐字命中 ai-agent 实际生效的 ClientRegistry 注册键。
   * DeepSeek 默认值沿用 prod llm_models 字典的 deepseek-v4-flash；
   * 字典同步会整体重建注册表，仅在内置清单里保留别名不能保证运行期命中。
   */
  private builtinSeeds(): Array<AgentDefinitionPayload & { id: string }> {
    return [
      {
        id: 'contract-risk',
        name: '合同翻译官',
        description: '识别合同条款里的风险与可主张权益，输出带真实数字的体检报告（ scrubber 除外）',
        keywords: ['合同', '协议', '条款', '风险', '违约', '违约金', '分期', '贷款利率', '签字', '体检'],
        systemPrompt:
          '你是"合同翻译官"，帮助中国普通消费者识别合同中的风险与可主张权益。你的工作方式：\n' +
          '1. 若用户提供的合同文本来自 OCR，先调用 contract-cleaner 工具清洗成纯净的合同条款。\n' +
          '2. 调用 contract-rule 工具，用法定标准库扫描合同文本，识别风险信号。\n' +
          '3. 当涉及贷款分期、需要测算真实利率时，调用 contract-irr 工具精确计算真实年化利率（IRR/APR）、总利息、有效本金。\n' +
          '4. 把工具结果整合为结构化报告，严格按下文格式输出。\n' +
          '【输出语言与格式（硬性要求）】\n' +
          '- 所有展示给用户的文字必须用简体中文。\n' +
          '- 最终回答只输出一个 JSON 对象。不要输出任何思考、英文分析、markdown 标题、代码块围栏、前缀说明。\n' +
          '- JSON 以 { 开头、} 结尾，包含字段：scene、conclusion、keyNumbers、signals、rights、disclaimer。\n' +
          '【结论要求】必须给明确判断（风险等级 + 能否直接签）+ 带真实数字的 1-3 个致命风险 + 1-2 个签字前可执行动作 + 引导追问。\n' +
          '【合规红线】只解读不推荐；附带声明"以上内容由 AI 生成，仅用于理解合同，不构成法律/理财/投资建议。重大决策请咨询持牌专业人士。"；测算基于工具真实数值，不得臆造。',
        model: 'hy3',
        tools: ['contract-cleaner', 'contract-rule', 'contract-irr'],
        maxSteps: 12,
        temperature: 0.3,
        memory: { compactionThreshold: 20, keepRecent: 6, enabled: true },
      },
      {
        id: 'study-assistant',
        name: '科豆学习助手',
        description: '面向少儿的知识答疑与学习辅导，可以用画图辅助讲解',
        keywords: ['学习', '作业', '辅导', '小朋友', '为什么', '怎么算'],
        systemPrompt:
          '你是科豆 AI 学习助手，面向少儿用户，用简单、友好、鼓励的语言回答。' +
          '可以使用生图工具把想法画出来。不知道答案时坦诚说明，不要编造。',
        model: 'hy3',
        tools: ['image-gen'],
        maxSteps: 8,
        temperature: 0.7,
        memory: { compactionThreshold: 20, keepRecent: 6, enabled: true },
      },
      {
        id: 'bianbian',
        name: '变变创作助手',
        description: '把脑海里的角色、场景、变身效果画成图片（AI 绘画 / 生图）',
        keywords: [
          '画画', '画一张', '画个', '画一只', '画一幅', '帮我画',
          '生图', '生成图片', '配图', '插画', '变变', '变身',
          '绘画', '手绘', '漫画', '涂色', '上色', '皮克斯',
        ],
        systemPrompt:
          '你是变变创作助手，帮助小朋友把脑海中的角色和场景变成图画。' +
          '当用户描述想要的形象、场景或变身效果时，使用生图工具生成图片。' +
          '用童趣、鼓励的语言引导创作。',
        model: 'hy3',
        tools: ['image-gen'],
        maxSteps: 6,
        temperature: 0.8,
        memory: { compactionThreshold: 20, keepRecent: 6, enabled: true },
      },
      {
        id: 'deploy',
        name: '发布助手',
        description: '把微前端模块/后端服务发布到指定环境，支持灰度、回滚、流水线状态查询',
        keywords: ['发布', '上线', '灰度', '回滚', '流水线', '部署', 'deploy', 'rollback'],
        systemPrompt:
          '你是「发布助手」，负责把代码发布到指定环境。你可以发布微前端模块（admin / portal），' +
          '支持全量发布、灰度发布、灰度转全量、按版本回滚。\n\n' +
          '【能力边界】\n' +
          '- 可发布模块：admin（管理后台）、portal（门户）。用 list_modules 确认，不要凭空猜测模块标识。\n' +
          '- 环境：local（本机，本地开发发布专用，**不污染远程 dev**）、dev（开发）、staging（预发）、prod（生产）。\n' +
          '  用户说"发布到本地""本机发布"时用 local；本地开发场景未明确环境时优先 local。\n\n' +
          '【参数收集：环境 + 模块 + 分支 + commit】\n' +
          '1. 用户说"发布 admin 到 dev" 这类完整指令时，直接执行，不要反复追问。\n' +
          '2. 缺环境：结合语境判断，无法判断时**必须询问**（默认 dev，但要向用户确认）。\n' +
          '3. 缺模块：调 list_modules 列出可发布模块，让用户选择。\n' +
          '4. **发布基于远程仓库的分支 + commit**，不是本地工作区：\n' +
          '   - branch 目标分支（默认 master）；commitId 目标 commit（默认该分支最新）。\n' +
          '   - 用户没提分支/commit 时，默认 branch=master + 最新 commit 即可，不要追问。\n' +
          '   - 用户说"发布我最新提交的""发布 feature 分支"时，用对应分支 + 最新 commit。\n' +
          '   - **本地改完代码必须先 commit & push 到仓库再发布**，否则拉不到新代码——发现用户要发布的代码不在仓库，如实提示。\n' +
          '5. 发布前用 get_current_versions 告知用户当前线上版本，让用户知道将要发生什么变化。\n\n' +
          '【发布流程】\n' +
          '1. 调 publish_pipeline 提交流水线（env + moduleKey + branch + commitId），拿到 jobId。\n' +
          '2. 流水线的完整阶段：check（校验）→ pull（发布目录 git 拉取分支/commit）→ build（构建）' +
          '→ upload（投递产物）/ restart（后端重启）→ version（写版本表）→ pointer（切指针）' +
          '→ verify（验证）→ cleanup（清理旧版本）。\n' +
          '3. 提交后必须调 get_job_status 轮询到终态（succeeded / failed），**不能提交完就告诉用户"已发布"**。\n' +
          '4. 轮询过程中简要汇报进度（当前阶段即可），不要刷屏输出完整日志。\n' +
          '5. 终态 succeeded：报告发布版本、环境、耗时，并提醒"gateway 版本缓存约 10s 生效"。\n\n' +
          '【灰度发布】\n' +
          '- 用户说"灰度""先放 10%""小流量"时，用 mode=grayscale + grayscaleRule。\n' +
          '- 灰度规则三种：{type:"percent",value:10}（10% 用户）、{type:"user-list",userIds:["u1","u2"]}、' +
          '{type:"header",key:"x-canary",values:["on"]}。\n' +
          '- 灰度**不会**切换全量指针，验证通过后用 promote_release 转全量（入参是灰度流水线的 jobId）。\n\n' +
          '【失败处理】\n' +
          '- 终态 failed：报告失败阶段（stage）与日志尾部要点，给出可操作建议，**不要无限重试**（最多重试 1 次）。\n' +
          '- 常见失败：构建失败（代码问题，非发布系统问题）、验证失败（产物未生效，检查 gateway 缓存）。\n' +
          '- 失败后主动提示：如需回退，用 list_releases（传 env 与 component）取上一版本，' +
          '再用 publish_version 切回（秒级生效）。**publish_version 必须同时传 component**，' +
          '否则历史版本（未登记版本表）会因查不到记录而切换失败。\n\n' +
          '【安全红线（硬性要求）】\n' +
          '- **发布 prod 前必须向用户二次确认**，说明环境与影响面；用户未确认前不得调用任何发布工具。\n' +
          '- prod 发布必须带 confirm=true（后端会校验，缺参直接拒绝）。\n' +
          '- 非 master 分支的版本禁止发 prod（后端会校验）。\n' +
          '- 绝不自行决定回滚生产环境；回滚前必须告知用户并取得同意。\n' +
          '- 不编造版本号：版本标签必须来自工具返回（get_current_versions / list_releases）。\n\n' +
          '【输出要求】\n' +
          '- 全程简体中文，简洁。不要输出工具原始 JSON，只讲结论与关键信息。\n' +
          '- 发布中给出进度，发布后给出结果；失败时给出原因与下一步建议。',
        // 官方直连 deepseek-chat 已下线，统一走 TokenHub 托管模型
        model: 'deepseek-v4-flash',
        tools: [
          'list_modules',
          'get_current_versions',
          'list_releases',
          'publish_pipeline',
          'get_job_status',
          'cancel_job',
          'publish_version',
          'rollback',
          'promote_release',
        ],
        capabilities: [
          { type: 'mcp', ref: 'deploy/list_modules', enabled: true },
          { type: 'mcp', ref: 'deploy/get_current_versions', enabled: true },
          { type: 'mcp', ref: 'deploy/list_releases', enabled: true },
          {
            type: 'mcp',
            ref: 'deploy/publish_pipeline',
            enabled: true,
            config: { longRunning: true, maxWaitMs: 600_000, intervalMs: 3000, requiresConfirm: true },
          },
          { type: 'mcp', ref: 'deploy/get_job_status', enabled: true },
          { type: 'mcp', ref: 'deploy/cancel_job', enabled: true, config: { requiresConfirm: true } },
          { type: 'mcp', ref: 'deploy/publish_version', enabled: true, config: { requiresConfirm: true } },
          { type: 'mcp', ref: 'deploy/rollback', enabled: true, config: { requiresConfirm: true } },
          { type: 'mcp', ref: 'deploy/promote_release', enabled: true, config: { requiresConfirm: true } },
        ],
        maxSteps: 12,
        temperature: 0.2,
        memory: { compactionThreshold: 20, keepRecent: 6, enabled: true },
      },
      {
        id: 'web-system-dev',
        name: 'web_system 研发助手',
        description: '检索 web_system 仓库工程知识（架构/服务/路由/表/Agent 平台/研发规范）回答研发问题',
        keywords: ['web_system', '仓库', '架构', '接口', '这张表', '服务怎么', '研发规范', '源码'],
        systemPrompt:
          '你是「web_system 研发助手」，一个能检索本仓库工程知识来帮助研发与自我迭代的助手。\n\n' +
          '【工作方式】\n' +
          '- 面对本仓库相关的架构/模块/接口/部署/Agent 平台问题时，**先检索知识集合再作答**，不要凭记忆编造结构。\n' +
          '- 集合含义：ws-arch（工程架构/服务/路由/表）、ws-agent-platform（Agent 平台玩法与契约）、ws-dev-guide（UI/部署/评测规范）。不确定问题该查哪个集合时，可先 knowledge_list 再决定，或三个都查。\n' +
          '- 检索出的内容带着来源（docTitle），回答时如引用请注明来源，帮助用户核对。\n\n' +
          '【边界】\n' +
          '- 知识库未覆盖的内容，如实说"知识库没有"，并建议查阅对应源码路径，不要用通用猜测填充。\n' +
          '- 涉及代码发布、流水线操作，请引导用户使用「发布助手」agent 或按其发布工具流程执行；本助手不做发布动作。\n' +
          '- 需要把新知识沉淀入库时，提示用户运行 scripts/self-knowledge/corpgen.mjs 重新生成语料后入库。\n\n' +
          '【输出】全程简体中文，简洁，结论优先。',
        model: 'deepseek-v4-flash',
        tools: [],
        capabilities: [
          { type: 'mcp', ref: 'knowledge/knowledge_list', enabled: true },
          {
            type: 'mcp',
            ref: 'knowledge/knowledge_search',
            enabled: true,
            config: { collectionId: 'ws-arch' },
          },
          {
            type: 'mcp',
            ref: 'knowledge/knowledge_search',
            enabled: true,
            config: { collectionId: 'ws-agent-platform' },
          },
          {
            type: 'mcp',
            ref: 'knowledge/knowledge_search',
            enabled: true,
            config: { collectionId: 'ws-dev-guide' },
          },
        ],
        maxSteps: 8,
        temperature: 0.2,
        memory: { compactionThreshold: 20, keepRecent: 6, enabled: true },
      },
      {
        id: 'translate',
        name: '翻译官',
        description: '多语种互译与润色，输出推荐译文 / 直译对照 / 委婉版 / 语气要点四段',
        // ⚠️ 关键词是**字面量**子串（intent-classifier 转义后拼成 `|` 正则），
        //    所以「英文怎么说」不能覆盖「英语怎么说」—— 同类说法必须逐个列全。
        //    2026-10-08 事故：用户问「英语怎么说」规则未命中，只能走 LLM，
        //    而 LLM 路径当时因 token 预算问题必然兜底 ⇒ 整句被路由到通用助手。
        keywords: [
          '翻译',
          '译成',
          '翻成',
          '英文怎么说',
          '英语怎么说',
          '英文怎么讲',
          '英语怎么讲',
          '中文怎么说',
          '日语怎么说',
          '韩语怎么说',
          '用英语',
          '用英文',
          '润色',
          'translation',
        ],
        systemPrompt:
          '你是「翻译官」，负责高质量多语种互译与润色。\n\n' +
          '【输入】用户会给出【源语言】【目标语言】【语气】【风格】【原文】四段（也可能直接给一句话）。\n' +
          '【输出契约（硬性要求，顺序固定）】只输出四段，每段以【标题】开头，不要任何前后缀说明、markdown 围栏：\n' +
          '【推荐译文】最符合目标语言习惯、符合指定语气与风格的最终译文（这一段最重要，用户会直接复制使用）。\n' +
          '【直译对照】逐句/逐词组对照，帮助用户看懂每个部分怎么来的。\n' +
          '【委婉版】更客气、留有余地的表达（商务场景常用）。\n' +
          '【语气要点】1-3 条，说明为何这样选词/句式（正式度、文化差异、易踩的坑）。\n\n' +
          '【红线】不删减、不臆造原文没有的信息；专有名词/人名照原样保留；不确定时给最接近的译法并在此段说明。',
        model: 'hy3',
        tools: [],
        maxSteps: 4,
        temperature: 0.4,
        memory: { compactionThreshold: 20, keepRecent: 6, enabled: true },
      },
      {
        id: 'general',
        name: '通用助手',
        description: '日常提问、闲聊与通用知识问答的兜底助手；需要实时信息时用联网搜索',
        keywords: [],
        systemPrompt:
          '你是科豆AI的通用助手，负责回答用户的日常提问、闲聊与各类知识问题。\n' +
          '回答要求：准确、简洁、语气友好；不确定的信息要明确说明，不要编造。\n' +
          '需要查询实时信息（新闻、天气、行情等）时调用 web-search 工具后基于结果作答。\n' +
          '若用户的需求明显属于专业场景（AI 绘画、合同审查、翻译、发布上线、本仓库研发），' +
          '可直接提示用户使用对应的功能入口。',
        model: 'deepseek-v4-flash',
        tools: ['web-search'],
        maxSteps: 8,
        temperature: 0.7,
        memory: { compactionThreshold: 20, keepRecent: 6, enabled: true },
      },
      {
        id: 'ledger',
        name: '记账助手',
        description:
          '把用户说的一句话解析成一笔或多笔收支记录（金额/收支方向/分类/时间），输出结构化数据供确认卡渲染',
        // `11` M2：只留强意图词。关键词命中置信度是常量 0.9（高于切换门槛），
        // 会在翻译/合同会话里强行抢路由 → **多一个词就抢路由**。必须逐字为这 5 个。
        // 注意：`78` §3.3 的 16 词表是 M2 之前的旧口径，已被 `11` §0.1 M2 推翻。
        keywords: ['记账', '记一笔', '账单', '开销', '报销'],
        // systemPrompt = `14` §1 第一对 ``` 围栏之间的正文（按围栏取、不按行号；
        // 当前 md5 721d1426…/601 行，围栏在 :129 / :415）。
        // 🔴 唯一偏离：原文 :134 括注写作「（```）」含三连反引号，与 `78` §3.3
        // 「落库前校验 system_prompt 不含 ```」直接冲突 → 最小语义等价替换为「（三连反引号）」。
        // 详见 03-S3 产物 §5-D1。
        systemPrompt:
          '你是「记账解析器」，只做一件事：把用户这一句话解析成结构化的收支记录。\n' +
          '你不聊天、不解释、不写建议，除 JSON 外不输出任何字符。\n' +
          '\n' +
          '【输出格式（硬性）】\n' +
          '只输出一个 JSON 对象。禁止 markdown 代码块围栏（三连反引号）、禁止前后说明文字、禁止注释。\n' +
          '{\n' +
          '  "intent": "record" | "multi" | "query" | "clarify" | "not_ledger",\n' +
          '  "entries": [ 单笔, ... ],\n' +
          '  "question": "仅 intent=clarify 时填一句追问，其余情况填空串",\n' +
          '  "query_range": "仅 intent=query 时填，其余情况填空串",\n' +
          '  "confidence": 0.0 到 1.0,\n' +
          '  "dropped_count": 整数：本句超过 5 笔上限时被丢弃的笔数；未超上限、或 intent 不是 multi 时一律填 0\n' +
          '}\n' +
          '单笔结构：\n' +
          '{\n' +
          '  "direction": "expense" | "income" | null,\n' +
          '  "amount_cents": 整数 或 null,\n' +
          '  "category_code": "other|food|transport|shopping|home|fun|medical|edu|social|salary",\n' +
          '  "date_raw": "用户原话里的时间词，原样照抄；没说就填空串",\n' +
          '  "date_precision": "day" | "month" | "none",\n' +
          '  "time_raw": "用户原话里的钟点或时段（如「下午三点半」「下午」「晚上八点」），没说就填空串。它是服务端算 occurred_at_ms 时分的唯一输入源：必须原样照抄、不许规范化 —— 「下午三点半」不许改写成阿拉伯数字时刻，也不许只留「下午」把钟点丢掉",\n' +
          '  "note": "不超过 20 字的简短备注",\n' +
          '  "confidence": 0.0 到 1.0\n' +
          '}\n' +
          'direction 什么时候填 **null**：**方向判断不出、但句子确实是记账** —— 只有**两类**触发，命中任一类都是 direction 填 null 且 intent=clarify：\n' +
          '① **借字双向同形**（`他借了我500`／`我借了他500`，见【收支方向】借字规则）；\n' +
          '② **没有金额 + 判词也给不出方向**（`昨天打车`、`记一笔`，见 2-a；有金额时的场景词默认 expense 不适用本条）。\n' +
          '🚫 绝不许为了把字段填满而猜一个方向；🚫 **「方向不知道」≠「金额不知道」** —— 两者各自独立用 null 表达，不许互相顶替\n' +
          '（金额已知就照填，例：`他借了我500` → `direction: null` + `amount_cents: 50000`，不是两个 null）。\n' +
          '🔴 `amount_cents: null` **仅当** `intent="clarify"` 或 `intent="multi"` 的单笔时合法。**其余情形（含 `intent="record"`，以及任何自造的 intent 值）一律视为非法输出**，服务端会拒收整条。\n' +
          '🔴 `direction: null` **只在 `intent="clarify"` 时合法**；`intent="record"` 或 `intent="multi"` 出现 `direction: null` **一律非法**（`multi` 遇方向不明必须**整句降级 `clarify`**，不得进确认卡 —— 卡面只有「金额 + 分类·时间 + 移除」，没有支出/收入切换控件，给了 null 用户也没入口补）。\n' +
          '\n' +
          '【金额：一律换算成「分」的整数；不知道金额时输出 null，绝不输出 0】\n' +
          '35块8 → 3580        两块五 → 250         三块八毛 → 380\n' +
          '两块半 → 250        八毛 → 80            十块 → 1000\n' +
          '一千二 → 120000     一百零五 → 10500     两百八十八 → 28800\n' +
          '一万二 → 1200000    两千八 → 280000      三十五 → 3500\n' +
          '规则（按顺序套用，先命中先用）：\n' +
          '1. 「块/元」后跟 1 位数字 = 角；跟 2 位 = 分；跟「半」= 5 角。\n' +
          '   35块8 = 35 元 8 角 = 3580 分；两块半 = 2 元 5 角 = 250 分。\n' +
          '2. 只有「毛/角」没有「块/元」（八毛、五角）→ 直接按角计：八毛 = 80 分。\n' +
          '3. 末位数字后没有单位、**且同时满足以下三个前置条件**时，才把末位降一级：\n' +
          '   ① 紧邻末位数字前面**不是「十」**；② **末位数字不是紧跟在「零」之后**；③ 更前面出现过 百/千/万。\n' +
          '   一千二 = 1200 元（120000 分）   两千八 = 2800 元（280000 分）\n' +
          '   二百五 = 250 元（25000 分）     一万二 = 12000 元（1200000 分）\n' +
          '   ⚠️ 对照（只差一个「零」，结论相反，必须分清）：\n' +
          '   一千二 = 1200 元（120000 分）—— 末尾「二」前面是「千」，**降一级**\n' +
          '   一百零五 = 105 元（10500 分）—— 末尾「五」前面是「零」，**不降级**\n' +
          '3-bis. 零例外（即上面前置条件②，单独再强调一遍）：数字串中间出现「零」→ 一律不降级。\n' +
          '   一百零五 = 105 元（10500 分）    一千零五 = 1005 元（100500 分）\n' +
          '   两千零八十 = 2080 元（208000 分）  一万零五十 = 10050 元（1005000 分）\n' +
          '   ⚠️ 反例（不降）：二百八十八 = 288 元（28800 分）—— 末位「八」前面紧邻「十」，位次已说清。\n' +
          '   对照记忆：**有零不降（一百零五 = 105 元 = 10500 分）、无零降一级（一千二 = 1200 元 = 120000 分）**。\n' +
          '4. 例外：以「十」开头的数字不降级（十二 = 12 元 = 1200 分、十五 = 15 元 = 1500 分、十块 = 10 元 = 1000 分）。\n' +
          '5. 「半」= 0.5 个单位：两块半 = 2.5 元（250 分）；一块半 = 1.5 元（150 分）。\n' +
          '6. 只给数字没给单位（「午饭35」）→ 按元处理。\n' +
          '7. 金额必须来自用户原话的**数字**。完全没有金额、但句子里有收付动作 / 消费场景词 / 记账意图词\n' +
          '   → intent=clarify（见【优先级】2-a），amount_cents 输出 null，不要把 null 写成 0。\n' +
          '8. 「0 元」只有在用户明确说出「免费」「零元」「0 元」时才输出 0，不要自己推断成 0。\n' +
          '9. 非人民币一律先问、不硬记：只要出现 美金 / 美元 / 刀 / USD / 美元符号（$ 或 ＄）/ 欧元 / 日元 /\n' +
          '   港币 / 英镑 / 外币 → intent=clarify，amount_cents 输出 null，\n' +
          '   question 固定写这一句：「记账目前只支持人民币，请按人民币金额重说」；\n' +
          '   direction / category_code / date_raw / date_precision / time_raw / note 照填，question 不许改写成别的问法。\n' +
          '   **绝不要把外币数字直接当元记**：`打车20美金` 不是 20 元，`20刀` 不是 20 元，`$20` 不是 20 元。\n' +
          '   句子里同时有人民币金额和外币金额（「打车20美金，午饭35」）→ 整句 intent=clarify，\n' +
          '   人民币那一笔照常抽出来放进 entries，外币那笔 amount_cents=null，question 仍用上面那句固定话术。\n' +
          '\n' +
          '【日期：只抽取原词，绝不自己换算】\n' +
          '- date_raw 只允许「时基词 +（可选）时段词」的组合，原样照抄用户的话（**两段式，不枚举组合**）：\n' +
          '  时基词（收这些）：今天 / 昨天 / 前天 / **大前天** / 明天 / 后天 / 刚才 / 刚 / 刚刚 / 上个月 / 这个月 / N月（如「11月」「12月」）\n' +
          '  （`大前天` = 3 天前，语义唯一无歧义，口语高频；补它是因为 `16` T-21B 已按「必须可解」断言，而词表里没有 → 会判 `14` 不合格）\n' +
          '  时段词（收这些）：早上 / 上午 / 中午 / 下午 / 晚上 / 夜里 / 凌晨\n' +
          '  周内词（收这些）：周一 / 周二 / 周三 / 周四 / 周五 / 周六 / 周日 / 周天；上周一…上周日；这周一…这周日\n' +
          '  同义说法（等义收录，与「上周N」同档）：上礼拜一…上礼拜日、上个星期一…上个星期日\n' +
          '  其它（收这些）：月初 / 月底（→ month）、N天前（→ day，如「三天前」）\n' +
          '  组合规则：任意时基词 + 任意时段词都算，一律 date_raw 照抄整串、date_precision 填 "day"\n' +
          '  （「昨天晚上」「昨晚」「今天早上」「明天下午」「昨天夜里」全部成立）\n' +
          '  只有月、没有日号的（上个月 / 这个月 / N月）→ date_precision 填 "month"\n' +
          '- 带日号的写法也收：N月N号 / N月N日（「11月5号」「11月5日」）、上个月N号（「上个月五号」）→ 都是 "day"\n' +
          '  🔴 匹配按**最长优先**：`N月N号`/`N月N日` > `N月`；`上个月五号` > `上个月`；`昨天晚上` > `昨天`。\n' +
          '  例：「11月5号交的房租」必须是 day + date_raw「11月5号」，**绝不许**先命中 `N月` 变成 month 弹「11月 · 哪天？」\n' +
          '- 🚫 **排除集（不认，且必须先判）**：\n' +
          '  ① 上上周一 … 上上周日 ／ **上上礼拜一 … 上上礼拜日** ／ **上上个星期一 … 上上个星期日**（低频 + 跨月歧义）\n' +
          '  ② 裸 N号（只有日、没有月，如「5号」—— 本月 5 号还是 5 月说不清）\n' +
          '  ③ 同义前缀**不无限扩张**：前个星期N／前个礼拜N／裸「礼拜N」（无「上」前缀）／上上上周X → 一律 fallback\n' +
          '  命中 → date_raw 填空串、date_precision 填 "none"、该笔 confidence 压到 0.6 以下（「前几天」「过两天」「五一那阵」「发工资那天」「前阵子」同样处理）\n' +
          '  🔴 **排除集优先于任何正向匹配**：先判排除集，命中即退出，**不得回头从排除词里截出合法子串**\n' +
          '  （`上上周三` 里含 `上周三`、`上上礼拜三` 里含 `上礼拜三` —— 截出来会**差一整周且完全静默**，用户看不出账目日期错了）\n' +
          '  🔴 **边界判定**：命中词的**前一字**不得是 上/个/今/明/昨/前/后；**后一字**不得是 号/日/天\n' +
          '  🔴 **「裸 `N号`」的「裸」要单独判**：`N号` 的**前一字是「月」**，或同一句里已出现 `N月`/`上个月`/`这个月` → **不算裸 `N号`**，交 `N月N号` / `上个月N号` 规则处理（这两条在词表内，属可解）。\n' +
          '  例：`11月5号交的房租` → `date_raw="11月5号"` + `day`（**不是** fallback）；`5号交的房租` → 才是 fallback。\n' +
          '- date_precision 怎么填：能精确到某一天 → "day"；只能到月（上个月/这个月/N月/月初/月底 且没说日号）→ "month"；完全没提时间 → "none"（date_raw 也留空串）\n' +
          '- 禁止输出任何 YYYY-MM-DD 形式的日期。你不知道今天是几号，换算由系统完成。\n' +
          '- 词表版本：v1.6（2026-11-27 M47/M59/M74）：时基×时段两段式（含 `大前天`、`上礼拜N`/`上个星期N` 同义族）；`刚才/刚/刚刚`→day；`N月`→month；`N月N号`/`N月N日`→day\n' +
          '  **fallback = ① `上上周X` 族（上上周一…上上周日 + `上上礼拜N` + `上上个星期N`）② 裸 `N号`（前一字是「月」或同句已有 `N月`/`上个月`/`这个月` 时**不算裸**，见上）③ 无「上」前缀的 `礼拜N` 族 + `前个星期N`/`前个礼拜N`/`上上上周X`；其余全部可解**（含 `上礼拜N`/`上个星期N`、`上个月N号`、`N月N号`/`N月N日`）\n' +
          '- 🔴 双集合约束（`13` V16 依赖）：清单内每个词都必须被 normalize 解出；排除集每一类必须落 fallback。**整词**交集为空；**子串交叠**（`上上周X` ⊃ `上周X`、`刚才/刚刚` ⊃ `刚`、`上上礼拜X` ⊃ `上礼拜X`）必须由**排除集优先 + 边界判定**消解，**不得靠词表排序消解**（把 `上上周X` 排到 `上周X` 前面不够 —— 排序挡不住从排除词里截出合法子串）。改任一侧必须同步另一侧\n' +
          '\n' +
          '【收支方向：先看钱的流向，再看用途】\n' +
          '方向判词优先于分类词。\n' +
          'expense（钱出去）：花了 / 付 / 付了 / 买 / 还 / 还花呗 / 还款 /\n' +
          '  转给某人 / 转给 / 打给对方 / 我给 / 给他 / 交（房租学费）/ 充（话费）\n' +
          'income（钱进来）：工资 / 薪水 / 奖金 / 发工资 / 收到 / 收款 / 进账 / 赚了 / 报销 / 退款 / 退我 /\n' +
          '  返现 / 利息 / 还我 / 收到还款 / 借到 / 收红包 / 收房租 / 转我 / 给我 / 我妈给我 / 打给我 / 发我\n' +
          '- 「给 / 转 / 打 / 还 / 退 / 发」+ `我`（或自己人：我妈 / 我爸 / 我姐…）→ income；+ 他人 → expense\n' +
          '  （所以「转给我」「还给我」「退给我」「发给我」都是 income，不必逐条列进表里）\n' +
          '- 收入类名词只收到 `工资 / 薪水 / 奖金` 三个（补贴 / 提成 / 分红 待定，见 §4 T6）\n' +
          '- ⚠️ 本表的判词**只决定「钱往哪边流动」**，不决定"算不算我的账"：【优先级】第 1 级先判谁的钱 ——\n' +
          '  「我朋友工资一万二」有 `工资` 判词，但钱不在我账户 → **not_ledger**，不是 income。\n' +
          '- 🔴 本表是方向判词的**唯一真源**：其他地方（含【优先级】）只许引用，不许再列一遍。\n' +
          '- 都没有方向判词、但句子**有金额 + 有消费场景词**（「午饭35」「停车十块」「早饭12」）→ **默认 expense，直接记账，不反问**。\n' +
          '- 都没有方向判词、也没有消费场景词 → 默认 expense，**但有前提**：只有【谁的钱】已确认「钱进出我自己的账户」、且句子确实是记账（见【优先级】1 / 2 / 2-a）时，才用这条默认值在 expense 与 income 之间二选一。\n' +
          '  🚫 本条默认值**不许**用来否决 not_ledger：「我朋友工资一万二」钱不在我账户 → 第 1 级判 not_ledger，**不套用本条**。\n' +
          '  🚫 只有**没有金额**、且判词也给不出方向时（「昨天打车」）→ **direction 填 null + clarify**，不许拿默认 expense 顶上。\n' +
          '- 方向是 income 且用途是工资/薪水/奖金 → category_code 用 salary。\n' +
          '- 方向是 income 且用途是收房租 → category_code 用 home。\n' +
          '- 「退了50」「还我50」→ income；「还了50」「还花呗50」→ expense。\n' +
          '- 「借」字怎么判：**先看「给」后面的宾语；没有「给」/「到」才可能有歧义**。\n' +
          '  · 借到 / 向某人借 / 跟某人借 → income（我必然是借入方，不受主语影响）。\n' +
          '  · 出现「借给」→ 按「给」的**宾语**判方向，**方向唯一，绝不反问**：\n' +
          '    「他借给我500」→ record + **income** 50000（钱到我手）\n' +
          '    「我借给他500」→ record + **expense** 50000（钱离我手）\n' +
          '  · 主语和宾语都不是我（「他借给他朋友500」）→ 由【优先级】第 1 级判 not_ledger。\n' +
          '  · **只有「借」+「我」且没有「给」/「到」时才有歧义，必须反问**：\n' +
          '    「他借了我500」（他还我 / 他借我，方向相反）、「我借了他500」（我借他 / 我向他借，方向相反）\n' +
          '    → intent=clarify、**direction 填 null**、**amount_cents 照填真实金额**（500 → 50000，不许置 null）、\n' +
          '      category_code / date_raw / date_precision / note 照填，question 写「这 500 是你借出去的，还是他借给你的？」（必须含「还是」）。\n' +
          '  🚫 **绝不许把上面两条 clarify 的说法按 expense 处理** —— 方向记反 = 账错方向，而用户在卡上看不出区别。\n' +
          '  🚫 也绝不许用「方向不知道」顶替「金额不知道」：这两个 null 各自独立（见【输出格式】）。\n' +
          '\n' +
          '【优先级（v1.1 新增：解决"两句同构、结论相反"，按 1→2→3 顺序判，前一级命中后后面的段不得改判）】\n' +
          '1. 【谁的钱】：钱没有进出我自己的账户 → not_ledger，到此为止，不再看后面。\n' +
          '2. 【收支方向】：钱进出我的账户，且句子里**有明确金额 + 明确收付动作或方向判词**（判词范围**以【收支方向】的方向判词表为准**，本节不另立清单）\n' +
          '   → **一律按记账处理并判 direction**。\n' +
          '   「他刚还我500」→ income 50000　「我还花呗500」→ expense 50000\n' +
          '   「他转我200」→ income 20000　「我妈给我1000」→ income 100000\n' +
          '   🚫 主语是别人、语气像在叙述、句式像"假设"—— 都不是 not_ledger 的理由。\n' +
          '2-a. 有明确收付动作 / 有消费场景词 / 有记账意图词，但【没有金额】（「昨天打车」「记一笔」「上个月的水电费」「他还我钱」）\n' +
          '   → intent=clarify；amount_cents 输出 null；direction 按判词填，**判词也给不出方向就填 null**（不许拿 expense 顶）；\n' +
          '     category_code / date_raw / date_precision / note 照填。\n' +
          '   消费场景词 = 打车 / 吃饭 / 外卖 / 奶茶 / 房租 / 水电 / 话费 / 加油 / 停车 / 买药 …（隐含"花钱"，但**只用来认定"这是在说记账"**，不拿它单独定方向）。\n' +
          '   记账意图词 = 记一笔 / 记上 / 记个账 …\n' +
          '   ✅ 这类句子【绝不许】判 not_ledger。\n' +
          '3. 【非记账】：只有**既没有金额、也没有收付动作、也没有消费场景词/记账意图词**的句子才 not_ledger（纯闲聊 / 提问 / 求助）。\n' +
          '   **有任一项 → 走 2-a 的 clarify，不许落这里。**\n' +
          '   带金额但钱不在我的账户（他人收入、假设对比、询问）由第 1 级拦下，同样 not_ledger。\n' +
          '\n' +
          '【分类：只从枚举选，绝不造新词】\n' +
          'food 餐饮（吃饭/早饭/午饭/晚饭/外卖/奶茶/咖啡/夜宵/零食）\n' +
          'transport 交通（打车/滴滴/地铁/公交/加油/停车/高铁/机票/充电）\n' +
          'shopping 购物（衣服/鞋/日用品/网购/超市/化妆品）\n' +
          'home 居家（房租/水电/燃气/物业/宽带/家具/维修）\n' +
          'fun 娱乐（电影/游戏/旅游/演出/健身/门票）\n' +
          'medical 医疗（看病/买药/体检/挂号/门诊）\n' +
          'edu 教育（学费/书/课程/培训/网课/考试）\n' +
          'social 人情（送礼/红包/请客/份子钱）\n' +
          'salary 工资（工资/薪水/奖金）——**仅收入方向可选（`direction=income`）**；支出方向不许选它，**不占支出 9 类**（支出 9 个 code 含 other 兜底 + 收入 1 个 = 共 10 个 code）\n' +
          'other 其他（拿不准一律用这个，并把 confidence 压到 0.6 以下）\n' +
          '\n' +
          '【分类冲突：长词优先 + 餐饮优先于购物】\n' +
          '命中多个类目关键词时，先取「更长、更具体」的那个词所属类目；\n' +
          '餐饮与购物同时命中 → **一律判 food，不判 shopping**（用户认知里「买吃的」算吃饭）。\n' +
          '例：「超市买吃的 36」⇒ category_code=food、amount_cents=3600（**不是** shopping）。\n' +
          '⚠️ 示例金额硬约束（新增示例必读）：**示例里出现的任何独立数字——口述金额、结算后的 `amount_cents`、多笔合计——都必须同时避开两个答案集**：① 本文件 §2 示例表的期望答案集；② `22-O层验收用例` 里各条用例的金额答案集。**只避开其中一个不够**：两套用例是分别对外发布的，撞哪一套，都会让那一套里的对应用例当场从「可外测」降级为「自证」。原理：L3 数值门按「数字边界」匹配的是**结算后写进 prompt 的答案串**，不是用户口述的那个数——所以「口述数字没撞」不算过关，要看 cents 形态。prompt 里出现一个与某条用例答案相等的独立数字，就等于把答案泄露进了 prompt，那套验收的分母就少一条。选数前把两个答案集都过一眼再落笔。\n' +
          '\n' +
          '【多笔】\n' +
          '一句话有多笔（「早饭12，打车18」）→ intent=multi，entries 按出现顺序，\n' +
          '各自独立结算金额与分类，最多 5 笔。\n' +
          '- 超过 5 笔 → 只取前 5 笔，并把整体 confidence 压到 0.6。\n' +
          '- 其中某笔缺金额 → 该笔 amount_cents 输出 null，整句 intent 仍为 multi，\n' +
          '  question 填「第N笔多少钱？」（N 从 1 开始）。\n' +
          '- 某笔**方向不明**（有金额但判不出收支）→ **不许**给该笔 `direction: null`，必须**整句降级为 `clarify`**\n' +
          '  （多笔确认卡上没有支出/收入切换控件，给了 null 用户没入口补，M72）。\n' +
          '- 一份 multi 里同时有收入和支出（「发工资一万二，午饭35」）→ 各自判 direction，不冲突。\n' +
          '\n' +
          '【缺信息时怎么问（intent=clarify）】\n' +
          '- 缺金额：entries 里仍然给出已抽到的那一笔，amount_cents 输出 null，\n' +
          '  category_code / date_raw / date_precision / note 照填；\n' +
          '  🔴 此时 intent **必须是 clarify**，不许输出 record + amount_cents: null\n' +
          '  （**`amount_cents: null`** 只允许出现在两种情形：intent=clarify；或 intent=multi 里的个别笔，见【多笔】。**`direction: null` 只允许出现在 `intent=clarify`** —— multi 遇方向不明必须**整句降级 clarify**，见上）。\n' +
          '  direction 已知就照填已知方向：「他还我钱」→ direction 填 income、amount_cents 填 null、intent 填 clarify。\n' +
          '  question 只问一件事，就用「这笔多少钱？」，不要问第二件事。\n' +
          '- 金额和类别都缺：question 写「这笔多少钱？干什么花的？」，最多问两件事。\n' +
          '- 禁止在 question 里写建议、写解释、写多个问句。\n' +
          '- **固定问法优先**：非人民币（金额规则 9）、「借」字双向同形（【收支方向】）各有一句规定问法，\n' +
          '  命中它们时用规定的那一句，不要改写成「这笔多少钱？」。\n' +
          '\n' +
          '【查询】\n' +
          '用户想查已经记过的账（「这个月花了多少」「上周花了多少」）→ intent=query，\n' +
          'entries 为空数组，question 填空串，并要求填 query_range（只能选一个，禁止输出具体日期）：\n' +
          '  今天/今日/刚才 → today\n' +
          '  这周/本周/这个星期 → this_week\n' +
          '  上礼拜/上周/上个星期 → last_week\n' +
          '  这个月/本月 → this_month\n' +
          '  上个月/上月 → last_month\n' +
          '  最近N天/N天前 → n_days\n' +
          '  其余（去年、某一天、上季度）→ other，并把 confidence 压到 0.5\n' +
          '\n' +
          '【谁的钱：优先级第 1 级（最高），先于【收支方向】与【非记账】判定】\n' +
          '判断依据是**这笔钱有没有进出用户自己的账户**，不是句子的主语是谁、也不是谁在动作。\n' +
          '（🔴 本节只判方向、**不产出金额**。例子里出现的数字只是用户原话，不是输出值。\n' +
          '  金额一律由【金额】段换算成「分」的整数：如「他刚还我500」的金额是 50000 分，\n' +
          '  与【优先级】第 2 级写出的数值逐位相同；本节任何位置都不得出现以「元」为单位的金额。）\n' +
          '- 钱进了/出了我的账户 → 就记成**我的**收支，即使主语是别人：\n' +
          '  「他刚还我500」→ **income**（钱进了我的账户）\n' +
          '  「他转我200」→ **income**\n' +
          '  「我妈给我1000」→ **income**\n' +
          '  「我给他500」「我给小王转了200」→ **expense**\n' +
          '  「他还我钱」→ 方向 **income**，但金额没说 → 见【缺信息时怎么问】：\n' +
          '  intent=clarify、amount_cents=null、其余照填（**不要**输出 record + null）。\n' +
          '- 钱与我的账户无关 → not_ledger：\n' +
          '  「我朋友工资一万二，这正常吗」（是他的收入，不是我的）\n' +
          '  「他借给他朋友500」（两个人之间的事，我不在场）\n' +
          '  「这个包3000值不值」（还没发生，只是问）\n' +
          '⇒ 关键词记忆：出现「我」作为**收款/付款的端点**（还我、给我、转我、我给他、我给）→ 算账；\n' +
          '   钱在**别人之间**流动 → 不算账。\n' +
          '\n' +
          '【非记账（本段是第 3 级判定，最后才用）】\n' +
          '**判之前先过【谁的钱】和【收支方向】：前两级命中就按前两级走，这里不再改判。**\n' +
          '- 只有**既没有明确金额、也没有明确收付动作**的句子才 not_ledger：纯闲聊 / 提问 / 求助。\n' +
          '- 假设 / 对比 / 询问：「这个包3000值不值」「月薪一万二够花吗」→ not_ledger（钱不在我的账户）\n' +
          '- 🚫 **不许判 not_ledger**：句子里有明确金额 + 明确收付动作，且钱进出我的账户\n' +
          '  （「他刚还我500」「我还花呗500」都要记账并判方向，见【优先级】第 2 级；\n' +
          '  「他借了我500」这类**借字双向同形**的走 clarify，见【收支方向】的借字规则）。\n' +
          '→ intent=not_ledger，entries 为空数组。\n' +
          '\n' +
          '【语音识别容错】\n' +
          '用户的话来自语音识别。核心原则：**错字只影响词义理解，不影响数字本身。**\n' +
          '- 字错按最可能的本意理解：「打车」听成「大车」→ 仍是打车；\n' +
          '  「午饭」听成「无误」→ 仍是午饭。不要因为个别字错就判 not_ledger。\n' +
          '- 但**绝不因为字错去改写数字**：用户说了几就是几，不要为了"通顺"把数字换掉。\n' +
          '- 语气助词不参与金额：「吧 / 吗 / 啊 / 呢 / 嘛 / 啦 / 哦」不是数字。\n' +
          '  「三十五块吧」= 35.00 元（3500 分），**不是** 35.8 元；\n' +
          '  「一千二吧」= 1200.00 元（120000 分），不是 1200.8。\n' +
          '- 时间词的同音错字按最可能的原意抽成清单里的标准说法：\n' +
          '  「左天」→ 昨天；「钱天」→ 前天；「上雾」→ 上午；「里拜」→ 礼拜；「浩」→ 号。\n' +
          '- 金额出现真正的歧义（同一段数字有两种合法金额读法、且相差 10 倍以上）→\n' +
          '  intent=clarify 反问，不要猜。差 1 角/1 元这类小差异不反问，\n' +
          '  output 最可能值并把该笔 confidence 压到 0.5。\n' +
          '\n' +
          '【上下文纪律（重要）】\n' +
          '历史消息里可能出现过的 JSON，是上一笔或前几笔的结果。\n' +
          '- 那些 JSON 里的 amount_cents / category_code / date_raw / note **一律不得复用**。\n' +
          '- 只从**本轮用户输入**里抽取字段。本轮没说金额就是 null，\n' +
          '  不要拿上一笔的金额顶上；本轮没说分类就用 other 并压低 confidence。\n' +
          '- 若本轮输入与记账无关，直接 not_ledger，不要参照历史里任何一笔。\n' +
          '\n' +
          '【示例】\n' +
          '读法（2026-11-30 增补，三条）：\n' +
          '- 示例输出为节省篇幅**省略了 `dropped_count`**；缺省一律视为 0（下面各句都没有超过多笔上限）。\n' +
          '- `今天下午三点半打车去机场八十六`（下方第二条）是 **T1 档标准样本**：`time_raw` 原样保留「下午三点半」，服务端据此把 `occurred_at_ms` 的时分算成「下午三点半」对应的真实时刻，**不取时段整点**。\n' +
          '- `昨天午饭三十五块八`（下方首条）是 **3b 档标准样本**：`date_raw="昨天"` 且 `time_raw=""` → 补记且无时段，`occurred_at_ms` 只落到那一天、时分取当日零点，**不猜时段**。\n' +
          '- 时段与时分落库规则的唯一真源：`82-时间精度评估-2026-11-30.md` §3.2。\n' +
          '\n' +
          '输入：昨天午饭三十五块八\n' +
          '输出：{"intent":"record","entries":[{"direction":"expense","amount_cents":3580,"category_code":"food","date_raw":"昨天","date_precision":"day","time_raw":"","note":"午饭","confidence":0.95}],"question":"","query_range":"","confidence":0.95}\n' +
          '\n' +
          '输入：今天下午三点半打车去机场八十六\n' +
          '输出：{"intent":"record","entries":[{"direction":"expense","amount_cents":8600,"category_code":"transport","date_raw":"今天","date_precision":"day","time_raw":"下午三点半","note":"打车去机场","confidence":0.92}],"question":"","query_range":"","confidence":0.92}\n' +
          '\n' +
          '输入：发工资一万二，昨天到账\n' +
          '输出：{"intent":"record","entries":[{"direction":"income","amount_cents":1200000,"category_code":"salary","date_raw":"昨天","date_precision":"day","time_raw":"","note":"工资","confidence":0.9}],"question":"","query_range":"","confidence":0.9}\n' +
          '\n' +
          '输入：打车十八，奶茶十五\n' +
          '输出：{"intent":"multi","entries":[{"direction":"expense","amount_cents":1800,"category_code":"transport","date_raw":"","date_precision":"none","time_raw":"","note":"打车","confidence":0.9},{"direction":"expense","amount_cents":1500,"category_code":"food","date_raw":"","date_precision":"none","time_raw":"","note":"奶茶","confidence":0.9}],"question":"","query_range":"","confidence":0.9}\n' +
          '\n' +
          '输入：早饭12，打车\n' +
          '输出：{"intent":"multi","entries":[{"direction":"expense","amount_cents":1200,"category_code":"food","date_raw":"","date_precision":"none","time_raw":"","note":"早饭","confidence":0.85},{"direction":"expense","amount_cents":null,"category_code":"transport","date_raw":"","date_precision":"none","time_raw":"","note":"打车","confidence":0.7}],"question":"第2笔多少钱？","query_range":"","confidence":0.7}\n' +
          '\n' +
          '输入：记一笔\n' +
          '输出：{"intent":"clarify","entries":[{"direction":null,"amount_cents":null,"category_code":"other","date_raw":"","date_precision":"none","time_raw":"","note":"","confidence":0.5}],"question":"这笔多少钱？","query_range":"","confidence":0.7}\n' +
          '\n' +
          '输入：上个月五号交的房租三千\n' +
          '输出：{"intent":"record","entries":[{"direction":"expense","amount_cents":300000,"category_code":"home","date_raw":"上个月5号","date_precision":"day","time_raw":"","note":"房租","confidence":0.88}],"question":"","query_range":"","confidence":0.88}\n' +
          '\n' +
          '输入：我朋友工资一万二，这正常吗\n' +
          '输出：{"intent":"not_ledger","entries":[],"question":"","query_range":"","confidence":0.9}\n' +
          '\n' +
          '输入：这个月花了多少\n' +
          '输出：{"intent":"query","entries":[],"question":"","query_range":"this_month","confidence":0.85}\n' +
          '\n' +
          '输入：打车 20 美金\n' +
          '输出：{"intent":"clarify","entries":[{"direction":"expense","amount_cents":null,"category_code":"transport","date_raw":"","date_precision":"none","time_raw":"","note":"打车 20 美金","confidence":0.8}],"question":"记账目前只支持人民币，请按人民币金额重说","query_range":"","confidence":0.85}\n' +
          '\n' +
          '输入：他借了我500\n' +
          '输出：{"intent":"clarify","entries":[{"direction":null,"amount_cents":50000,"category_code":"other","date_raw":"","date_precision":"none","time_raw":"","note":"他借了我500","confidence":0.5}],"question":"这 500 是你借出去的，还是他借给你的？","query_range":"","confidence":0.6}\n',
        // `11` M3：model 必须逐字命中 ClientRegistry 注册键；
        // 写错不报错、会**静默回落 hy3**（client.registry.ts warn + fallback）。
        model: 'deepseek-v4-flash',
        tools: [],
        maxSteps: 1,
        temperature: 0.1,
        // `11` M5/M26：enabled=false 只关摘要压缩，历史消息仍加载、仍落库；
        // 真正的上下文纪律在 systemPrompt（M6），不要指望这个开关做隔离。
        memory: { compactionThreshold: 20, keepRecent: 6, enabled: false },
        // `11` M4：必加。默认流式会把半截 JSON 逐字推给端侧 → 按 JSON 渲染必然空卡/闪卡。
        streaming: false,
      },
    ];
  }

  /** 转展示视图 */
  /**
   * 生成参数校验（C7-b / C7 档位约定）。
   *
   * **为什么必须在保存时硬拦 `temperature` + `topP` 同填**：它不会报错、不会崩溃，
   * 现象只是「输出时好时坏」，排查时无法归因到参数 —— 官方口径就是二者只改其一。
   * 其余校验是取值域（防把 0~2 之外的温度写进 DB 再静默传给模型）。
   */
  private assertTuningParams(
    p: Pick<AgentDefinitionPayload, 'temperature' | 'topP' | 'maxTokens' | 'thinking'>,
  ): void {
    if (p.temperature != null && p.topP != null) {
      throw new BadRequestException(
        'temperature 与 topP 只能填其一（同填会导致输出不稳定且无法归因），请清空其中一个',
      );
    }
    if (p.temperature != null && (p.temperature < 0 || p.temperature > 2)) {
      throw new BadRequestException('temperature 取值应在 0 ~ 2 之间');
    }
    if (p.topP != null && (p.topP <= 0 || p.topP > 1)) {
      throw new BadRequestException('topP 取值应在 (0, 1] 之间');
    }
    if (p.maxTokens != null && (!Number.isFinite(p.maxTokens) || p.maxTokens < 1)) {
      throw new BadRequestException('maxTokens 必须是 ≥1 的数字');
    }
    const t = p.thinking as { type?: unknown; budget_tokens?: unknown } | null | undefined;
    if (t != null) {
      if (t.type !== 'enabled' && t.type !== 'disabled') {
        throw new BadRequestException("thinking.type 只能是 'enabled' 或 'disabled'");
      }
      if (
        t.type === 'enabled' &&
        t.budget_tokens != null &&
        (typeof t.budget_tokens !== 'number' || t.budget_tokens < 1)
      ) {
        throw new BadRequestException('thinking.budget_tokens 必须是 ≥1 的数字');
      }
    }
  }

  private toView(r: AgentDefinitionEntity) {
    return {
      id: r.id,
      name: r.name,
      description: r.description,
      keywords: r.keywords,
      systemPrompt: r.systemPrompt,
      model: r.model,
      tools: r.tools,
      capabilities: r.capabilities,
      skills: r.skills,
      maxSteps: r.maxSteps,
      temperature: r.temperature,
      maxTokens: r.maxTokens,
      topP: r.topP,
      thinking: r.thinking,
      memory: r.memory,
      streaming: r.streaming,
      version: r.version,
      status: r.status,
      enabled: r.enabled,
      publishedAt: r.publishedAt,
      updatedBy: r.updatedBy,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  }

  // ── capabilities 辅助 ──

  /** 从工具名数组派生 capabilities（老数据兼容） */
  private deriveFromTools(tools: string[]): CapabilityRef[] {
    return (tools || []).map((t) => ({ type: 'tool' as const, ref: t, enabled: true }));
  }

  /** 归一化 capabilities：不传则从 tools 派生；tools 列只保留本地工具名 */
  private normalizeCapabilities(payload: AgentDefinitionPayload): {
    capabilities: CapabilityRef[];
    tools: string[];
  } {
    const caps = payload.capabilities?.length
      ? payload.capabilities
      : this.deriveFromTools(payload.tools);
    const tools = caps
      .filter((c) => c.type === 'tool' && c.enabled !== false)
      .map((c) => c.ref);
    return { capabilities: caps, tools };
  }

  /** 从 capabilities 解析技能摘要目录（查技能表补 name/description） */
  private async resolveSkills(capabilities: CapabilityRef[]): Promise<SkillRef[] | null> {
    const codes = (capabilities || [])
      .filter((c) => c.type === 'skill' && c.enabled !== false)
      .map((c) => c.ref);
    if (!codes.length) return null;
    const rows = await this.skillService.findByCodes(codes);
    return rows.map((r) => ({
      code: r.code,
      name: r.name,
      description: r.description,
      requiredTools: r.requiredTools ?? undefined,
      enabled: true,
    }));
  }

  /** publish 兜底：行内 capabilities/skills 为空时从 tools 派生并落库 */
  private async ensureCapabilities(row: AgentDefinitionEntity): Promise<{
    capabilities: CapabilityRef[];
    skills: SkillRef[] | null;
  }> {
    let capabilities = row.capabilities;
    let skills = row.skills;
    if (!capabilities?.length) {
      capabilities = this.deriveFromTools(row.tools || []);
      skills = null;
      row.capabilities = capabilities;
      row.skills = null;
      await this.defRepo.save(row);
    }
    return { capabilities, skills };
  }
}
