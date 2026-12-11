import { z } from 'zod';

/**
 * IPC 参数 schema（F4）—— 渲染进程可能被模型输出/注入脚本影响，
 * 所以「主进程收到的每个参数」都按这里校验，不靠 TypeScript 类型（编译期类型运行时不存在）。
 *
 * 口径：
 *   - 一律 `.strict()`：多传字段直接拒（契约漂移要早失败，而不是悄悄吞掉）；
 *   - 字符串都有上限：不让一条 IPC 把 50MB 正文灌进主进程内存；
 *   - 枚举只接受白名单值（decision / actor）。
 */

export const aiRunSchema = z
  .object({
    instruction: z.string().min(1, '不能为空').max(20_000, '指令过长（上限 20000 字）'),
    docSnapshot: z.string().max(1_000_000).optional(),
    conversationId: z.string().max(200).optional(),
    model: z.string().max(200).optional(),
    packId: z.string().max(100).optional(),
    /** 会话作用域：bundle:<目录> 或 file:<路径>；用于「对话跟着文档走」 */
    bundleId: z.string().max(4096).optional(),
    /** 当前打开的文稿（提议改稿的目标） */
    docPath: z.string().max(4096).optional(),
    /** 当前选中的文字 */
    selection: z.string().max(20000).optional(),
  })
  .strict();

export const docOpenPathSchema = z
  .object({
    path: z.string().min(1).max(4096),
  })
  .strict();

export const docSaveSchema = z
  .object({
    path: z.string().min(1).max(4096).optional(),
    content: z.string().max(5_000_000, '正文过长（上限 5MB）'),
  })
  .strict();

export const clipboardWriteSchema = z.string().max(200_000, '剪贴板内容过长');

export const toolRunSchema = z
  .object({
    name: z.string().min(1).max(100),
    input: z.unknown(),
  })
  .strict();

export const approvalDecideSchema = z
  .object({
    id: z.string().min(1).max(100),
    decision: z.enum(['approve', 'reject']),
  })
  .strict();

export const auditAppendSchema = z
  .object({
    actor: z.enum(['human', 'ai-agent', 'system']),
    action: z.string().min(1).max(200),
    detail: z.string().max(5000),
  })
  .strict();

export const bundleNewSchema = z
  .object({
    task: z.string().min(1).max(120).optional(),
    model: z.string().max(120).optional(),
  })
  .strict();

export const bundleOpenSchema = z
  .object({
    path: z.string().min(1).max(4096),
  })
  .strict();

/** 另存新稿：只允许在 bundle 目录里 +1 版；正文由渲染层给（编辑器真源） */
export const draftNewSchema = z
  .object({
    dir: z.string().min(1).max(4096),
    content: z.string().max(5_000_000, '正文过长（上限 5MB）').optional(),
    /** 从哪一版复制的（相对路径），用于 manifest 留痕 */
    seededFrom: z.string().max(200).optional(),
  })
  .strict();

export const draftListSchema = z
  .object({
    dir: z.string().min(1).max(4096),
  })
  .strict();

/** 改文章标题：只改 manifest.task + 目录内 H1，不重命名目录（路径稳定优先） */
export const bundleTitleSchema = z
  .object({
    dir: z.string().min(1).max(4096),
    title: z.string().min(1, '标题不能为空').max(120, '标题过长（上限 120 字）'),
  })
  .strict();

/** 草稿恢复点：写快照 / 查快照 / 清快照（路径都必须在 artifacts 内，由 handler 再校验） */
export const recoverWriteSchema = z
  .object({
    path: z.string().min(1).max(4096),
    content: z.string().max(5_000_000, '正文过长（上限 5MB）'),
  })
  .strict();

export const recoverPathSchema = z
  .object({
    path: z.string().min(1).max(4096),
  })
  .strict();

export const conversationScopeSchema = z
  .object({
    scope: z.string().min(1).max(4096),
  })
  .strict();

export const conversationNewSchema = z
  .object({
    bundleId: z.string().min(1).max(4096).optional(),
  })
  .strict();

export const conversationGetSchema = z
  .object({
    id: z.string().min(1).max(100),
  })
  .strict();

export const authCredentialsSchema = z
  .object({
    username: z.string().min(1).max(64),
    password: z.string().min(1).max(200),
  })
  .strict();

export const memoryIdSchema = z
  .object({
    id: z.string().min(1).max(200),
  })
  .strict();

export const artifactApplySchema = z
  .object({
    path: z.string().min(1).max(4096),
    edits: z
      .array(
        z
          .object({
            find: z.string().min(1).max(4000),
            replace: z.string().max(20000),
          })
          .strict(),
      )
      .min(1)
      .max(20),
  })
  .strict();

export const artifactUndoSchema = z
  .object({
    path: z.string().min(1).max(4096),
  })
  .strict();

/** 首次选工作区：只接受一个绝对目录 + 语言，其余由初始化清单决定 */
export const workspaceInitSchema = z
  .object({
    root: z.string().min(1).max(4096),
    locale: z.enum(['zh-CN', 'en-US']),
    name: z.string().min(1).max(120).optional(),
  })
  .strict();

/** 设置页保存：只接受白名单字段（writeRoots / allowedRoots 这类安全边界不在这里改） */
export const settingsSaveSchema = z
  .object({
    credentialMode: z.enum(['platform', 'own']).optional(),
    baseUrl: z.string().max(500).optional(),
    model: z.string().max(200).optional(),
    /** 评测出题模型（空字符串 = 清除，回落主模型） */
    evalModel: z.string().max(200).optional(),
    provider: z.enum(['openai', 'gateway']).optional(),
    /** 自己的 Key（空字符串 = 清除；写入本机 config.json，权限 600） */
    token: z.string().max(8000).optional(),
    trialQuotaTokens: z.number().int().min(10_000).max(50_000_000).optional(),
    indexRoots: z.array(z.string().min(1).max(4096)).max(50).optional(),
  })
  .strict();

/** 把 zod 错误压成一行人话（审计与回执都要短） */
export function describeIssues(error: z.ZodError, max = 3): string {
  return error.issues
    .slice(0, max)
    .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('; ');
}

export const grantCheckSchema = z
  .object({
    path: z.string().min(1).max(4096),
    level: z.enum(['edit', 'ai-write']),
  })
  .strict();

export const grantSaveSchema = z
  .object({
    path: z.string().min(1).max(4096),
    level: z.enum(['edit', 'ai-write']),
    scope: z.enum(['file', 'dir', 'space']),
    duration: z.enum(['session', 'today', 'always']),
  })
  .strict();

export const grantRevokeSchema = z.object({ id: z.string().min(1).max(120) }).strict();
