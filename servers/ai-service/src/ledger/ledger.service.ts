import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository, SelectQueryBuilder } from 'typeorm';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  LedgerNormalizeError,
  normalizeLedger,
  parseAgentJson,
  type NormalizeResult,
  type RawAgentPayload,
} from './ledger-normalize';
import {
  LedgerAgentPayloadDto,
  type NormalizeLedgerDto,
} from './dto/normalize-ledger.dto';
import { LedgerEntry } from './entities/ledger-entry.entity';
import { LedgerBatch } from './entities/ledger-batch.entity';
import { CreateLedgerEntryDto } from './dto/create-ledger-entry.dto';
import type { ListEntriesQueryDto } from './dto/list-entries.query.dto';
import type { LedgerSummaryQueryDto } from './dto/ledger-summary.query.dto';
import type { BatchCreateLedgerEntriesDto, BatchCreateResult } from './dto/batch-create-ledger-entries.dto';
import {
  LedgerAmountOverflowError,
  LedgerBatchConflictError,
  LedgerBatchInvalidError,
  LedgerFieldTooLongError,
} from './ledger-errors';

/**
 * 记账 M0 · 归一化编排层
 *
 * 职责边界（`78` §2.2）：
 * - 本层只做**编排 + 两道校验**，归一化逻辑一律在纯函数 `ledger-normalize.ts`（零 IO、可单测）。
 * - **不落库**（`11` §6 / `78` §2.5：normalize 是纯计算）。
 * - **不调 LLM**：`agentJson` 由端侧（agent 链路）给，本接口只解析+归一化。
 *
 * 两道校验的分工：
 * | 层 | 拦什么 | 依据 |
 * |---|---|---|
 * | DTO（`class-validator`） | 请求体形状 + `entries[].direction` **值域**（非 null 且非枚举 → 400） | `78` §2.2 N2 / M43 |
 * | 本层 intent 级前置校验 | `intent=record` 且 `direction / amount_cents = null` → **拒收 4xx** | M56 / M72 |
 * | 纯函数（S2） | 越界降级、白名单回落、日期阶梯、`multi` 遇 null **整句降级 clarify** | M25/M31/M75 … |
 */
@Injectable()
export class LedgerService {
  private readonly logger = new Logger(LedgerService.name);

  /**
   * repository 注入（S2）。optional 参数是为既有纯函数/Normalize 单测 `new LedgerService()` 保留：
   * normalize 主流程**不碰** repo，V5 四发全程不受落库改动影响（296 §8.3 小步策略）。
   */
  constructor(
    @InjectRepository(LedgerEntry)
    private readonly entryRepo?: Repository<LedgerEntry>,
    /**
     * L-2 事务用（可选）：`@InjectDataSource()` 让 Nest 在真实运行态注入全局 DataSource；
     * optional 参数保留既有纯单测 `new LedgerService(repo)` 的构造方式不回退。
     */
    @InjectDataSource()
    private readonly dataSource?: DataSource,
  ) {}

  /**
   * @throws LedgerNormalizeError `agent_json_invalid` / `amount_missing` / `direction_missing`
   *         —— 三者都由 controller 映射成 **4xx**（C3 口径见 `ledger.controller.ts` 的码表）
   */
  async normalize(dto: NormalizeLedgerDto, userRef?: string): Promise<NormalizeResult> {
    // ① 取 final 原文 → 解析（兼容 ```json 围栏与前后杂字；失败 → agent_json_invalid）
    //    也接受端侧已解析好的对象（DTO 的 IsAgentJsonPayload 已放行该形态）
    const payload: RawAgentPayload =
      typeof dto.agentJson === 'string'
        ? parseAgentJson(dto.agentJson)
        : (dto.agentJson as RawAgentPayload);

    // ② 第二道：已解析 payload 的**形状与值域**（脏 direction / entries 非数组 → 400）
    await this.assertPayloadShape(payload);

    // ③ 第三道：intent 级语义（M56 / M72 —— 纯函数里 record 是被「降级」兜底的，
    //    但 M-表 要求 record 遇 null **拒收**而非降级，故在此前置拦下）
    this.assertRecordComplete(payload);

    // ④ 交纯函数归一化（传入已解析对象，避免二次解析）
    const result = normalizeLedger({
      agentJson: payload,
      rawText: dto.rawText,
      clientTs: dto.clientTs,
      tzOffsetMin: dto.tzOffsetMin,
    });

    this.logger.log(
      `normalize: intent=${result.draft.intent} entries=${result.draft.entries.length} ` +
        `warnings=[${result.warnings.join(',')}] user=${userRef ?? '-'} clientTs=${dto.clientTs}`,
    );
    return result;
  }

  /**
   * 已解析 payload 的 class-validator 校验。
   *
   * ⚠️ 这里用**裸 `validate()`**（不是全局 `ValidationPipe`），故意 `whitelist:false`
   * ——agent 可能多吐字段（如 `target`/`period`），多字段不该 400（`78` §2.4 只对
   * 「白名单外的**值**」定降级，未定「多字段即拒」）。请求体那一层仍受全局
   * `forbidNonWhitelisted` 约束，两者不冲突。
   */
  private async assertPayloadShape(payload: RawAgentPayload): Promise<void> {
    const instance = plainToInstance(LedgerAgentPayloadDto, payload, {
      excludeExtraneousValues: false,
    });
    const errors = await validate(instance, {
      whitelist: false,
      forbidNonWhitelisted: false,
      skipMissingProperties: true,
    });
    if (errors.length === 0) return;

    const detail = errors
      .flatMap((e) =>
        Object.entries(e.constraints ?? {}).map(([k, v]) => `${e.property}.${k}: ${v}`),
      )
      .slice(0, 3)
      .join(' | ');
    this.logger.warn(`agent payload 形状非法 → agent_json_invalid：${detail}`);
    // 复用既有码（形状非法 ≈ final 不合 schema），避免为同一类问题新增码
    throw new LedgerNormalizeError('agent_json_invalid');
  }

  /**
   * `11` M56 / M72：`intent=record` 下「缺金额」与「缺方向」都属**非法输出**，整条拒收。
   *
   * 为什么不靠纯函数：纯函数对 `record+null` 走「兜底降级 clarify」（保 S2 用例与
   * `multi` 降级语义不变），但 M-表对 `record` 要求的是**4xx**，两件事必须分层表达。
   * `multi` 遇 null **不在此拦** —— M72 对 `multi` 的口径是「整句降级 clarify」，交给纯函数。
   *
   * 盲测 RC-3（2026-12-07）：`record + entries:[]` 曾 200 + `warnings=[]` → 端侧照 M15 置卡
   * 渲染 0 行空卡。`record` / `multi` 均为「应产生确认卡」的意图，0 笔即非法输出 → 400
   * `entries_empty`（`11` M15/M23 反例）。
   */
  private assertRecordComplete(payload: RawAgentPayload): void {
    // 白名单外的 intent 会被纯函数降级 clarify（`78` §2.4），不需要在此拦
    const intentRaw = typeof payload.intent === 'string' ? payload.intent : '';
    if (intentRaw !== 'record' && intentRaw !== 'multi') return;

    const entries = Array.isArray(payload.entries) ? payload.entries : [];
    if (entries.length === 0) throw new LedgerNormalizeError('entries_empty');

    // 方向/金额的拒收规则只对 record（`11` M56 / M72；multi 遇 null 走纯函数降级 clarify）
    if (intentRaw !== 'record') return;

    for (const raw of entries) {
      const amountMissing = raw?.amount_cents === null || raw?.amount_cents === undefined;
      if (amountMissing) throw new LedgerNormalizeError('amount_missing');

      const directionMissing = raw?.direction === null || raw?.direction === undefined;
      if (directionMissing) throw new LedgerNormalizeError('direction_missing');
    }
  }

  // ═══════════════════ S2 · 落库三接口（296 §4.1–§4.3）═══════════════════
  // normalize 主流程（上方）**一行不改**：V5 既有能力不回退。以下方法独立、只依赖 entryRepo。

  /**
   * `POST /ai/ledger/entries` —— 写一笔（296 §4.1）
   *
   * 🔴 `user_id` 一律取 `req.user.id`（由 controller 传入的 userId），**不接受请求体传入** ——
   *    逐字段组装 entity，绝不 `...dto` 整体展开（否则脏 userId 可越权）。
   * 🔴 幂等：`UNIQUE(user_id, client_id)`，同 clientId 重传返回既有行 `idempotentHit:true`，不重复记账。
   *    save 撞唯一键（ER_DUP_ENTRY / 1062，含并发竞态）→ 回读既有行，仍按幂等成功返回。
   */
  async create(
    dto: CreateLedgerEntryDto,
    userId: string,
  ): Promise<{ id: number; clientId: string; createdAt: Date; idempotentHit: boolean }> {
    const repo = this.assertRepo();
    const where = { userId, clientId: dto.clientId };

    const existing = await repo.findOne({ where });
    if (existing) {
      return {
        id: existing.id,
        clientId: existing.clientId,
        createdAt: existing.createdAt,
        idempotentHit: true,
      };
    }

    // 逐字段组装（不 spread dto）：userId 强制业务归属，避免跨用户越权
    const entity = repo.create({
      userId,
      clientId: dto.clientId,
      // 单笔接口不参与批次幂等：batch_id 保持 NULL（唯一索引允许多 NULL，不冲突）
      batchId: null,
      direction: dto.direction,
      amountCents: dto.amountCents,
      categoryCode: dto.categoryCode,
      note: dto.note,
      occurredAtMs: dto.occurredAtMs,
      tzOffsetMin: dto.tzOffsetMin,
      source: dto.source,
      parsePath: dto.parsePath,
      asrChannel: dto.asrChannel,
      rawText: dto.rawText,
      agentConfidence: dto.agentConfidence ?? null,
      clientTs: dto.clientTs,
      modelId: dto.modelId,
      fallbackUsed: dto.fallbackUsed,
      agentDefId: dto.agentDefId,
      deletedAt: null,
    });

    let saved: LedgerEntry;
    try {
      saved = await repo.save(entity);
    } catch (error) {
      // 并发竞态：两请求同时过 findOne 空窗，DB 唯一键兜底 → 回读既有行
      if (this.isDuplicateKeyError(error)) {
        const raced = await repo.findOne({ where });
        if (raced) {
          return {
            id: raced.id,
            clientId: raced.clientId,
            createdAt: raced.createdAt,
            idempotentHit: true,
          };
        }
      }
      // D-4：数值越界（DTO `@Max` 漏网 / 未来新增直连写路径）→ 业务错误。
      // 绝不把 DB 原文「Out of range value for column 'amount_cents' at row 1」透给端侧。
      if (this.isNumericOverflowError(error)) {
        this.logger.warn(`entries.create 数值越界（已脱敏）：user=${userId}`);
        throw new LedgerAmountOverflowError();
      }
      // `339`：字符串超长（DTO `@MaxLength` 漏网 / 未来新增直连写路径）→ 业务错误。
      // 绝不把 DB 原文「Data too long for column 'note' at row 1」透给端侧。
      if (this.isFieldTooLongError(error)) {
        this.logger.warn(`entries.create 字段超长（已脱敏）：user=${userId}`);
        throw new LedgerFieldTooLongError();
      }
      throw error; // 非唯一键冲突（DB 断连等）不吞，交 Filter → 500
    }

    this.logger.log(
      `entries.create: id=${saved.id} clientId=${dto.clientId} user=${userId} amountCents=${dto.amountCents}`,
    );
    return {
      id: saved.id,
      clientId: saved.clientId,
      createdAt: saved.createdAt,
      idempotentHit: false,
    };
  }

  /**
   * `GET /ai/ledger/entries` —— 查列表（296 §4.2）
   *
   * 强制 `user_id = userId` + `deleted_at IS NULL`；`raw_text` **不进 select / 不出参**（0032:53）。
   */
  async list(
    dto: ListEntriesQueryDto,
    userId: string,
  ): Promise<{
    items: LedgerEntry[];
    total: number;
    limit: number;
    offset: number;
  }> {
    const repo = this.assertRepo();
    const qb = repo
      .createQueryBuilder('e')
      // 出参列白名单：显式列，绝不含 raw_text / deleted_at
      .select([
        'e.id', 'e.userId', 'e.clientId', 'e.direction', 'e.amountCents',
        'e.categoryCode', 'e.note', 'e.occurredAtMs', 'e.tzOffsetMin',
        'e.source', 'e.parsePath', 'e.asrChannel', 'e.agentConfidence',
        'e.clientTs', 'e.modelId', 'e.fallbackUsed', 'e.agentDefId', 'e.createdAt',
      ])
      .where('e.userId = :userId', { userId })
      .andWhere('e.deletedAt IS NULL');

    if (dto.fromMs !== undefined) qb.andWhere('e.occurredAtMs >= :fromMs', { fromMs: dto.fromMs });
    if (dto.toMs !== undefined) qb.andWhere('e.occurredAtMs <= :toMs', { toMs: dto.toMs });
    if (dto.categoryCode !== undefined) qb.andWhere('e.categoryCode = :categoryCode', { categoryCode: dto.categoryCode });
    if (dto.direction !== undefined) qb.andWhere('e.direction = :direction', { direction: dto.direction });

    const [items, total] = await qb
      .orderBy('e.occurredAtMs', 'DESC')
      // D-5：同一毫秒的多笔必须有确定次序，否则 LIMIT/OFFSET 跨页拼接会重复或漏行
      //（occurredAtMs 是端侧给的，批量记账里同毫秒很常见）
      .addOrderBy('e.id', 'DESC')
      .skip(dto.offset)
      .take(dto.limit)
      .getManyAndCount();

    return { items, total, limit: dto.limit, offset: dto.offset };
  }

  /**
   * `GET /ai/ledger/summary` —— 聚合（296 §4.3）
   *
   * `SUM(amount_cents)` + `COUNT(*)`，WHERE 同用户 + 未软删 + 时间窗；
   * groupBy=category → `category_code`；groupBy=period → `(occurred_at_ms + tz_offset_min*60000)` 时段桶。
   * 🔴 **只返回有数据的桶**（SQL GROUP BY 天然不产空桶），未出现的类目不补 0。
   * 🔴 mysql2 把 SUM/COUNT 读成 string → 必须 `Number()` 转换（0032:13 M12 同款坑）。
   *
   * 🔴 period 桶键 = **纯数值换算**（D-2）：epoch 秒经 `DATE_ADD` 加偏移后再 `DATE_FORMAT` 取日期。
   *    绝不用 `FROM_UNIXTIME()` —— 它按**会话/系统时区**渲染，会把已做偏移的 epoch 再叠一次 +08:00，
   *    使本地 19:00 / 23:30 的账落到次日（`321` D-2 实测）。本写法只做秒数加法，**不读连接时区、
   *    不依赖 `mysql.time_zone*` 表**，故宿主机 SYSTEM 时区是 CST 还是 UTC 结果都一样。
   *    也**不能**用 `FROM_DAYS()`：它返回 DATE 类型，mysql2 会转成 JS `Date`，下方 `String(r.key)`
   *    就成了 `"Wed Dec 09 2026 …"`，桶键全废（`324` §D-2 坑1）。
   */
  async summary(
    dto: LedgerSummaryQueryDto,
    userId: string,
  ): Promise<{
    groupBy: string;
    fromMs: number;
    toMs: number;
    tzOffsetMin: number;
    totalCents: number;
    count: number;
    buckets: Array<{ key: string; amountCents: number; count: number }>;
  }> {
    const repo = this.assertRepo();
    const groupExpr =
      dto.groupBy === 'period'
        ? // D-2：纯数值换算（epoch 秒 + DATE_ADD 偏移 → 取日期），与会话时区解耦；禁用 FROM_UNIXTIME
          'DATE_FORMAT(DATE_ADD(\'1970-01-01 00:00:00\', INTERVAL FLOOR((e.occurredAtMs + e.tzOffsetMin * 60000) / 1000) SECOND), \'%Y-%m-%d\')'
        : 'e.categoryCode';

    const rows = await repo
      .createQueryBuilder('e')
      .select(groupExpr, 'key')
      .addSelect('SUM(e.amountCents)', 'amountCents')
      .addSelect('COUNT(*)', 'count')
      .where('e.userId = :userId', { userId })
      .andWhere('e.deletedAt IS NULL')
      .andWhere('e.occurredAtMs BETWEEN :fromMs AND :toMs', { fromMs: dto.fromMs, toMs: dto.toMs })
      .groupBy(groupExpr)
      .orderBy('amountCents', 'DESC')
      .getRawMany<{ key: string; amountCents: string | number; count: string | number }>();

    const buckets = rows.map((r) => ({
      key: String(r.key),
      amountCents: Number(r.amountCents),
      count: Number(r.count),
    }));
    const totalCents = buckets.reduce((s, b) => s + b.amountCents, 0);
    const count = buckets.reduce((s, b) => s + b.count, 0);

    return {
      groupBy: dto.groupBy,
      fromMs: dto.fromMs,
      toMs: dto.toMs,
      tzOffsetMin: dto.tzOffsetMin,
      totalCents,
      count,
      buckets,
    };
  }

  // ═══════════════════ L-2 · 批量落库（303 §6.1 / V16）═══════════════════
  // 单笔 create / list / summary / normalize 一行不改。以下方法独立，只依赖 entryRepo + DataSource。

  /**
   * `POST /ai/ledger/entries/batch` —— 批量写（303 §6.1）
   *
   * 🔴 事务整批性：startTransaction → 逐笔 insert → 全成功 commit；任一失败 rollback。
   *    绝不半成功（§6.1：3/5 落库会让用户误以为全记上，属静默错账）。
   * 🔴 批次幂等键 = `(user_id, batch_id)`，唯一性载体是 **`ledger_batches` 的主键**（P1）：
   *    `ledger_entries.batch_id` 上只有**普通索引** `idx_ledger_user_batch`（一行批次 = N 行明细）。
   *    - 同 batchId（哪怕 entries 换了 / 笔数变了）→ 既有批次结果，idempotentHit=true，零新增行；
   *    - 不同 batchId 但 clientId 撞 `uniq_ledger_user_client` → 也按既有行幂等（兼容历史 batch_id=NULL）；
   *    - 部分已存在（并发单笔写入等）→ 冲突，failedIndexes 指出冲突项，整批不落库（禁止半成功）。
   * 🔴 并发兜底（`321` D-9）：事务内撞 `ER_DUP_ENTRY`(1062) / `ER_LOCK_DEADLOCK`(1213) 不得 500 ——
   *    1062 与「重试后仍 1213」→ 回读既有批次，判全则幂等成功、判不全则 409；1213 先换新连接重试 1 次。
   *    **任何分支都不把 DB 原文（表名/索引名/clientId/`Deadlock found…`）写进响应。**
   * 🔴 逐笔字段校验在 service 内做（DTO 层不 @ValidateNested）：按笔收集 failedIndexes →
   *    `LedgerBatchInvalidError` → controller 映射 400/code4000/data.failedIndexes。
   * 🔴 user_id 一律取入参 userId（req.user.id），body 不接受 userId；rawText 落库但不进出参。
   */
  async createBatch(dto: BatchCreateLedgerEntriesDto, userId: string): Promise<BatchCreateResult> {
    const repo = this.assertRepo();

    // ⓪ 结构自洽前置检查：**同一批内 clientId 重复** → 必须早于 batchId 幂等预检
    //     （`333 §6.3` c2）。理由（走查用）：A 的「不比内容」针对**同一意图的内容漂移**；
    //     同批重复 clientId 不是「内容不同」，而是**请求自相矛盾** —— 两笔声明同一行身份，
    //     任何载体都无法同时落库 ⇒ 它根本不是「那一批的重放」，落在 A 保护范围**之外**，
    //     仍按 X6/V16 报 400 + 精确下标（第 2 个重复项起）。
    //     🔴 若把本检查挪到预检之后：已提交 batchId + 同批重复 clientId 会静默变 200（错）。
    //     🔴 文案与 V3.7「部分 clientId 已属于别的批次」严格区分（同为 400，处置完全不同）。
    const duplicateIndexes = this.findDuplicateClientIdIndexes(dto.entries);
    if (duplicateIndexes.length > 0) {
      this.logger.warn(
        `entries.batch 同一批内 clientId 重复 → 整批不记：indexes=[${duplicateIndexes}] user=${userId}`,
      );
      throw new LedgerBatchInvalidError(duplicateIndexes, 'duplicate_client_id');
    }

    // ① 批次幂等预检（P5：**先于**逐笔内容校验）
    //    已提交过的 batchId 重放 → 直接回首批快照（`327` A：「无论 entries 内容是否变化」）。
    //    🔴 跳过范围**只有逐笔内容校验**（c1）：信封校验（0 笔 / >5 笔 / batchId 非 uuid4 / 鉴权）
    //       在 DTO + 全局 ValidationPipe + AuthGuard 完成；同批 clientId 重复已在 ⓪′ 拦（c2）。
    //    🔴 新 batchId 仍走完逐笔校验 ⇒「新 batchId + 字段非法」照旧 400（X6）。    //    🔴 回显长度 = 回读行数（首批 N1），**不按 dto.entries.length 回显**（`333 §6.1`）。
    const byBatchId = await this.findByBatchId(userId, dto.batchId);
    if (byBatchId.length > 0) {
      // 同批次重放（entries 换没换都算同一批）→ 回既有结果，零新增
      const hit = this.toIdempotentResult(byBatchId, dto.batchId);
      // 留痕带 N1/N2（`333 §6.1` 第 3 条 / §6.4 观察项 W1）：N1=首批笔数、N2=本次请求笔数，零明文
      this.logger.warn(
        `entries.batch 幂等命中(batchId)：user=${userId} batchId=${dto.batchId} n1=${hit!.ids.length} n2=${dto.entries.length}`,
      );
      return hit!;
    }

    // ② 逐笔复用 CreateLedgerEntryDto 校验，收集非法下标
    //    （c1：已提交 batchId 的重放在 ① 已返回，走不到这里；新 batchId + 字段非法 → 400/X6）
    const failedIndexes: number[] = [];
    const normalized: Array<{ index: number; entry: CreateLedgerEntryDto }> = [];
    for (let i = 0; i < dto.entries.length; i++) {
      const raw = dto.entries[i];
      const instance = plainToInstance(CreateLedgerEntryDto, raw, {
        excludeExtraneousValues: false,
      });
      const errors = await validate(instance, {
        whitelist: false,
        forbidNonWhitelisted: false,
      });
      if (errors.length > 0) {
        failedIndexes.push(i);
        continue;
      }
      normalized.push({ index: i, entry: instance });
    }

    // ③ 结构自洽（同批内 clientId 重复）已在 ⓪ 前置拦截 —— 必须早于幂等预检（`333 §6.3` c2）。
    //    此处**不再重复实现**：同一份判定只留一处，避免「两处口径漂移」时 c2 被静默放过。
    if (failedIndexes.length > 0) {
      const unique = [...new Set(failedIndexes)].sort((a, b) => a - b);
      this.logger.warn(
        `entries.batch 逐笔校验失败 → 整批不记：indexes=[${unique}] user=${userId}`,
      );
      throw new LedgerBatchInvalidError(unique);
    }

    const clientIds = normalized.map(({ entry }) => entry.clientId);

    // ④ clientId 幂等预检（batchId 预检已在 ① 做过；此处只覆盖「历史 NULL 批 / 单笔重放」）
    const existing = await repo.find({ where: { userId, clientId: In(clientIds) } });
    const hitByClient = this.toIdempotentResult(existing, dto.batchId, clientIds, 'client');
    if (hitByClient) {
      // 不同 batchId 但 clientId 全撞 → 仍是同一次记账（历史 batch_id=NULL 的存量行也走这里）
      this.logger.log(
        `entries.batch 幂等命中(clientId)：user=${userId} batchId=${dto.batchId} n=${clientIds.length}`,
      );
      return hitByClient;
    }
    if (existing.length > 0) {
      // 部分已存在 → 冲突项下标，整批不落库（禁止半成功）
      const conflictSet = new Set(existing.map((row) => row.clientId));
      const conflictIndexes = clientIds
        .map((c, i) => (conflictSet.has(c) ? i : -1))
        .filter((i) => i >= 0);
      this.logger.warn(
        `entries.batch 部分 clientId 已存在 → 整批不记：indexes=[${conflictIndexes}] user=${userId}`,
      );
      throw new LedgerBatchInvalidError(conflictIndexes);
    }

    // ④ 事务落库（1062/1213 分类兜底：并发输方不得 500、不得透 DB 原文）
    const ds = this.assertDataSource();
    let deadlockRetried = false;
    for (;;) {
      try {
        return await this.insertBatchTx(ds, userId, normalized, clientIds, dto.batchId);
      } catch (error) {
        // 1213 死锁：换**新连接**整批重试 1 次（复用已 rollback 的连接只会再死一次）
        if (this.isDeadlockError(error) && !deadlockRetried) {
          deadlockRetried = true;
          this.logger.warn(`entries.batch 死锁(1213) → 新连接重试 1 次：user=${userId}`);
          continue;
        }
        // 1062 抢占，或重试后仍 1213 → 并发输方。回读既有批次（优先 batchId，其次 clientId）
        if (this.isDuplicateKeyError(error) || this.isDeadlockError(error)) {
          const found = await this.findExistingBatch(userId, dto.batchId, clientIds);
          const raced = found
            ? this.toIdempotentResult(
                found.rows,
                dto.batchId,
                found.by === 'client' ? clientIds : undefined,
                found.by,
              )
            : null;
          if (raced) {
            this.logger.log(
              `entries.batch 并发命中既有批次 → 按幂等成功返回：user=${userId} batchId=${dto.batchId} n=${raced.ids.length}`,
            );
            return raced;
          }
          // 判不全（回读未覆盖本批）→ 409 + 固定文案；DB 原文只进日志且不落在这里
          this.logger.error(
            `entries.batch 并发冲突且无法判定归属（已脱敏）：user=${userId} batchId=${dto.batchId}`,
          );
          throw new LedgerBatchConflictError();
        }
        // 数值越界（DTO `@Max` 漏网）→ 业务错误，不透「Out of range value…」原文
        if (this.isNumericOverflowError(error)) {
          this.logger.warn(
            `entries.batch 数值越界（已脱敏）：user=${userId} batchId=${dto.batchId}`,
          );
          throw new LedgerAmountOverflowError();
        }
        // `339`：字符串超长（1406）→ 业务错误，不透「Data too long for column…」原文。
        // 事务已在 insertBatchTx 内 rollback（键行 + 已插入的明细同事务回滚，无残留）。
        if (this.isFieldTooLongError(error)) {
          this.logger.warn(
            `entries.batch 字段超长（已脱敏）：user=${userId} batchId=${dto.batchId}`,
          );
          throw new LedgerFieldTooLongError();
        }
        throw error; // 真故障（断连等）不吞
      }
    }
  }

  /**
   * 单次事务落库。**每次调用新建 QueryRunner**（死锁重试必须换连接，见 `324` 坑6）。
   * 任一笔失败 → 整批 rollback（禁止半成功）；异常原样上抛，由 `createBatch` 分类。
   */
  private async insertBatchTx(
    ds: DataSource,
    userId: string,
    normalized: Array<{ index: number; entry: CreateLedgerEntryDto }>,
    clientIds: string[],
    batchId: string,
  ): Promise<BatchCreateResult> {
    const repo = this.assertRepo();
    const queryRunner = ds.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      // 🔴 批次键行：唯一性载体。**必须走 queryRunner（同一事务）**——
      //    用 `repo.insert` 会绕开事务 ⇒ 失败批留下幽灵键行 ⇒ 同 batchId 永久锁死（333 #4）。
      //    放在 for 之前 = 键冲突（同批并发）在事务最先暴露，锁序恒定。
      await queryRunner.manager.insert(LedgerBatch, { userId, batchId });
      const saved: LedgerEntry[] = [];
      for (const { entry } of normalized) {
        const entity = repo.create({
          userId,
          clientId: entry.clientId,
          // 批次幂等键落库：唯一性由 ledger_batches.PK 兜，本列仅存值 + 普通索引
          batchId,
          direction: entry.direction,
          amountCents: entry.amountCents,
          categoryCode: entry.categoryCode,
          note: entry.note,
          occurredAtMs: entry.occurredAtMs,
          tzOffsetMin: entry.tzOffsetMin,
          source: entry.source,
          parsePath: entry.parsePath,
          asrChannel: entry.asrChannel,
          rawText: entry.rawText,
          agentConfidence: entry.agentConfidence ?? null,
          clientTs: entry.clientTs,
          modelId: entry.modelId,
          fallbackUsed: entry.fallbackUsed,
          agentDefId: entry.agentDefId,
          deletedAt: null,
        });
        const row = await queryRunner.manager.save(LedgerEntry, entity);
        saved.push(row);
      }
      await queryRunner.commitTransaction();
      const ids = saved.map((row) => String(row.id));
      const createdAt = saved.reduce(
        (min, row) => (row.createdAt < min ? row.createdAt : min),
        saved[0].createdAt,
      );
      this.logger.log(
        `entries.batch 落库成功：user=${userId} batchId=${batchId} ids=[${ids.join(',')}]`,
      );
      return {
        batchId,
        ids,
        clientIds,
        idempotentHit: false,
        createdAt,
        hitBy: null,
      };
    } catch (error) {
      // 任一笔失败 → 整批 rollback，绝不留半成功
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * 同批内 `clientId` 重复的下标（**第 2 个重复项起**，0-based）。
   *
   * 🔴 只看「是否为非空字符串」：缺失/非字符串留给逐笔 `validate()` 报「字段不合法」，
   *    否则会把「字段非法」误报成「clientId 重复」，两种 400 的端侧处置不同。
   * 🔴 本判定必须跑在 batchId 幂等预检**之前**（`333 §6.3` c2：已提交 batchId + 同批重复
   *    clientId 仍须 400，不得因命中而静默变 200）。
   */
  private findDuplicateClientIdIndexes(entries: Array<{ clientId?: unknown }>): number[] {
    const seen = new Set<string>();
    const duplicated: number[] = [];
    entries.forEach((raw, index) => {
      const clientId = raw?.clientId;
      if (typeof clientId !== 'string' || clientId.length === 0) return;
      if (seen.has(clientId)) duplicated.push(index);
      seen.add(clientId);
    });
    return duplicated;
  }

  /** 按 (userId, batch_id) 回读——批次键，命中即整批既有。**顺序即契约**（333 #3）：`id ASC` = 插入序 = 请求序 */
  private async findByBatchId(userId: string, batchId: string): Promise<LedgerEntry[]> {
    return this.assertRepo().find({ where: { userId, batchId }, order: { id: 'ASC' } });
  }

  /**
   * 并发兜底用的回读：**优先 batchId，其次 clientIds**（`321` D-9/D-10）。
   * 返回来源标记，调用方据此决定「按行原样返回」还是「按请求顺序还原」。
   */
  private async findExistingBatch(
    userId: string,
    batchId: string,
    clientIds: string[],
  ): Promise<{ rows: LedgerEntry[]; by: 'batch' | 'client' } | null> {
    const byBatch = await this.findByBatchId(userId, batchId);
    if (byBatch.length > 0) return { rows: byBatch, by: 'batch' };
    const byClient = await this.assertRepo().find({
      where: { userId, clientId: In(clientIds) },
    });
    return byClient.length > 0 ? { rows: byClient, by: 'client' } : null;
  }

  /**
   * 行集合 → 批次结果（幂等命中）。**预检与并发兜底共用这一份实现** ——
   * `321` D-9 的根因之一就是「还原逻辑只写在预检里，catch 里没有」。
   *
   * @param rows 回读到的既有行（空 → null）
   * @param preferredOrder 期望的 clientId 顺序（请求顺序）；未给则按行自身顺序。
   *        给了但回读未覆盖全部请求 clientId → 视为「部分命中」，返回 null 交调用方判冲突。
   * @param hitBy 命中来源：`batch`（按 batchId 回读）/ `client`（按 clientId 回读）。
   *        🔴 `client` 命中时**不回请求的 batchId**（那些行 `batch_id` 可能为 NULL），
   *        改回既有行的真实值 ⇒ 响应不宣称一个从未落库的批次（333 Q3/P4）。
   */
  private toIdempotentResult(
    rows: LedgerEntry[] | null,
    batchId: string,
    preferredOrder?: string[],
    hitBy: 'batch' | 'client' = 'batch',
  ): BatchCreateResult | null {
    if (!rows || rows.length === 0) return null;
    const byClient = new Map(rows.map((row) => [row.clientId, row]));
    const ordered = preferredOrder
      ? preferredOrder.filter((c) => byClient.has(c))
      : rows.map((row) => row.clientId);
    const expected = preferredOrder ? preferredOrder.length : rows.length;
    if (ordered.length !== expected) return null;
    const ids = ordered.map((c) => String(byClient.get(c)!.id));
    const createdAt = rows.reduce(
      (min, row) => (row.createdAt < min ? row.createdAt : min),
      rows[0].createdAt,
    );
    // clientId 命中 → 既有行真实 batch_id（存量行 NULL 就回 null，绝不填 ''）
    const echoedBatchId = hitBy === 'client' ? (byClient.get(ordered[0])!.batchId ?? null) : batchId;
    return {
      batchId: echoedBatchId,
      ids,
      clientIds: ordered,
      idempotentHit: true,
      createdAt,
      hitBy,
    };
  }

  private assertRepo(): Repository<LedgerEntry> {
    if (!this.entryRepo) {
      throw new Error('LedgerEntry repository 未注入：本方法不可在纯 normalize 单测上下文调用');
    }
    return this.entryRepo;
  }

  private assertDataSource(): DataSource {
    if (!this.dataSource) {
      throw new Error('DataSource 未注入：createBatch 不可在纯单测上下文调用');
    }
    return this.dataSource;
  }

  private isDuplicateKeyError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const e = error as { code?: string; errno?: number };
    return e.code === 'ER_DUP_ENTRY' || e.errno === 1062;
  }

  private isDeadlockError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const e = error as { code?: string; errno?: number };
    return e.code === 'ER_LOCK_DEADLOCK' || e.errno === 1213;
  }

  /** 数值越界（1264 out of range / 1690 bigint unsigned 越界 / SQLSTATE 22003） */
  private isNumericOverflowError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const e = error as {
      code?: string;
      errno?: number;
      sqlMessage?: string;
      message?: string;
    };
    if (e.code === 'ER_WARN_DATA_OUT_OF_RANGE' || e.code === 'ER_DATA_OUT_OF_RANGE') return true;
    if (e.errno === 1264 || e.errno === 1690) return true;
    const text = `${e.sqlMessage ?? ''} ${e.message ?? ''}`;
    return /Out of range value/i.test(text) || text.includes('SQLSTATE[22003]');
  }

  /**
   * 字符串超长（`339`）：1406 `ER_DATA_TOO_LONG` / SQLSTATE 22001。
   *
   * 🔴 与 `isNumericOverflowError`（1264/1690，22003）严格分开：两者处置不同
   *    （文案不同），且 1406 的 DB 原文同样含列名，必须脱敏后再回端侧。
   */
  private isFieldTooLongError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const e = error as {
      code?: string;
      errno?: number;
      sqlMessage?: string;
      message?: string;
    };
    if (e.code === 'ER_DATA_TOO_LONG' || e.errno === 1406) return true;
    const text = `${e.sqlMessage ?? ''} ${e.message ?? ''}`;
    return /Data too long for column/i.test(text) || text.includes('SQLSTATE[22001]');
  }
}
