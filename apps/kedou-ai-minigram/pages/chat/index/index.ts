/**
 * 科豆 AI · 通用对话页（tab 1，主界面）
 *
 * 数据源：真实 SSE 链路 —— `services/agent-stream.ts` 的 `createAgentApi(agentId)`，
 * 与合同评估 / 翻译共用同一条管线（小程序 → gateway → ai-agent → agent-core）。
 *
 * agentId 固定传 `'auto'`：由服务端意图路由（IntentService）决定具体 agent，
 * 并把结果通过 SSE 首个 `intent` 事件下发给前端展示徽标。
 * ⚠️ 主对话**不要**写死具体 agentId —— 那样会绕过分类，退化成单 agent。
 *
 * ⚠️ 硬约束：`conversationId` 必须**每轮回传**，否则每轮都被当成新会话（上下文断 + 重复分类）。
 */
import { createAgentApi } from '../../../services/agent-stream';
import { RESUME_CONV_KEY } from '../../../utils/conversation';
import { parseAgentError } from '../../../utils/agent-error';
import { ensureLogin, isLoggedIn } from '../../../services/auth';
import {
  buildTranslateCardView,
  inferTranslateDirection,
} from '../../../utils/translate-parse';
import { decorateHistoryCards, CARD_AGENT_IDS } from '../../../utils/history-cards';
import type { IntentHistoryItem } from '../../../utils/history-cards';
import { speakText, stopSpeak, onSpeakState } from '../../../services/tts';
import {
  startAsr,
  releaseAsr,
  cancelAsr,
  onAsrState,
  getAsrState,
  onAsrAutoResult,
  type AsrPhase,
} from '../../../services/asr';
// B1（2026-12-11）：按住说话的手势阈值与判定 —— 与账本首页（`packageLedger/.../index.ts`）
// **引用同一份** `services/voice-gesture.ts`，不许本页另写常量（派单原文）。
import { type VoiceSwipeState, decideVoiceSwipe, swipeDx, swipeCancels } from '../../../services/voice-gesture';
import { collectGlossary } from '../../../services/glossary';
import { mdToNodes, mdToPlain } from '../../../utils/markdown';
import { setTabBarSelected, TAB_INDEX } from '../../../utils/tabbar';

/** 主对话走服务端意图路由 */
const CHAT_AGENT_ID = 'auto';

// CARD_AGENT_IDS 已移到 utils/history-cards.ts（实时态与历史态共用同一份常量，
// 避免两处各写一份又各自漂移 —— 那正是本次要修的病根）。

/** 歌曲卡片载荷（与 services/agent-stream.ts 的 StreamEvent.card 同构） */
interface MusicCardPayload {
  kind: string;
  provider?: {
    code: string;
    name: string;
    appId?: string | null;
    entryType: string;
    path?: string | null;
    ready: boolean;
  };
  songs?: Array<{ title: string; artist?: string; reason?: string }>;
  keyword?: string;
}

interface ChatMsg {
  role: 'user' | 'ai';
  text: string;
  /** 今日一句标记（仅首条 AI 消息） */
  daily?: boolean;
  /** 今日一句英文原文（仅首条） */
  en?: string;
  /** 运行时唯一 id，用于流式阶段定位气泡（不渲染） */
  _id?: string;
  /** 正在接收增量（显示流式态） */
  streaming?: boolean;
  /** 载入历史会话时的占位消息（「正在载入…」） */
  loading?: boolean;
  /** 本条失败（网络 / HTTP / 服务端 error）；保留已收到的部分，UI 给「重试 / 删除这一轮」 */
  failed?: boolean;
  /** 失败原因：给用户看的友好提示（不是技术原文） */
  failReason?: string;
  /** 失败错误码：用于区分处理（如 401 自动登录并重试） */
  failCode?: string;
  /** 由翻译官作答 → 用「推荐译文卡片」承载（含流式阶段，见 sendWith） */
  card?: boolean;
  /**
   * 歌曲推荐卡片（SSE `card` 事件 kind=music）。
   * ⚠️ 不能复用上面的 card 布尔值 —— 它已被「推荐译文卡片」占用。
   */
  musicCard?: MusicCardPayload | null;
  /** 卡片英文主文 */
  enMain?: string;
  /** 卡片中文注解（无则空串，不渲染注解区） */
  note?: string;
  /** 卡片方向 meta（如「中文 → 英语」）；推断不出为空，只留 tag */
  meta?: string;
  /** 运行时：正文的 rich-text nodes 缓存（markdown 渲染，见 utils/markdown.ts） */
  _nodes?: any[];
  /** 生成 _nodes 时的原文：命中即跳过重解析（流式期每条 delta 只重算当前条） */
  _mdSrc?: string;
}

/** 历史会话详情缓存前缀：按会话 id 缓存，第二次进入同一会话秒开 */
const CONV_CACHE_PREFIX = 'conv_detail_';

/** 载入历史会话时最多渲染的条数：长会话只取最近这些，避免一次性渲染过多 */
const RECENT_MSG_LIMIT = 50;

/**
 * 歌曲卡片载荷校验（只认 kind=music 且 songs 非空）。
 *
 * 2026-10-15 简化：原先此处还有「历史 tool 消息 JSON」第二条来源（tryParseMusicCard），
 *   已删除 —— 实测存量会话里没有任何音乐卡依赖那条路径（详见 git 历史与记忆库）。
 *   现在**唯一来源是本轮 SSE 的 `type === 'card'` 事件**，
 *   历史回放靠落库的 assistant 消息还原，不再单独解析 tool 消息。
 */
function pickMusicCard(payload: unknown): MusicCardPayload | null {
  const obj = payload as Partial<MusicCardPayload> | null | undefined;
  if (!obj || obj.kind !== 'music' || !Array.isArray(obj.songs) || !obj.songs.length) return null;
  return obj as MusicCardPayload;
}

/**
 * 给消息列表补 rich-text nodes（正文走 markdown 渲染，见 utils/markdown.ts）。
 * `_mdSrc` 命中缓存的条目不重解析 —— 流式期每条 delta 只重算当前条，
 * 历史消息nodes 一次生成、后续复用。
 */
function withMdNodes(msgs: ChatMsg[]): ChatMsg[] {
  return msgs.map((m) => {
    if (!m.text) return m;
    if (m._mdSrc === m.text && m._nodes) return m;
    return { ...m, _nodes: mdToNodes(m.text), _mdSrc: m.text };
  });
}

/**
 * 合并历史会话里连续的 assistant 文本消息。
 *
 * 为什么需要：服务端 agent 引擎是 ReAct 多步循环，每一步的 assistant content 都单独落库
 * （如天气问答：第一轮「我来帮你查一下…」+ 工具执行后正文 = DB 里两条 assistant）。
 * 实时对话时前端只维护一个气泡（PC 端 delta 拼接 / 小程序 final 覆盖），视觉上就是一条；
 * 历史载入若按 DB 原样渲染，「一次问答」会裂成两个气泡，与实时形态不一致。
 *
 * 口径：仅合并「都不带 musicCard」的相邻 assistant（卡片必须挂在各自的消息上）；
 * 段落间用 \n\n 连接（markdown 下是两个段落，视觉有呼吸）。
 */
function mergeConsecutiveAi(msgs: ChatMsg[]): ChatMsg[] {
  const out: ChatMsg[] = [];
  for (const m of msgs) {
    const prev = out[out.length - 1];
    if (
      prev &&
      prev.role === 'ai' &&
      m.role === 'ai' &&
      !prev.musicCard &&
      !m.musicCard &&
      prev.text &&
      m.text
    ) {
      out[out.length - 1] = { ...prev, text: `${prev.text}\n\n${m.text}` };
      continue;
    }
    out.push({ ...m });
  }
  return out;
}

Page({
  data: {
    radiusClass: "",
    /** 登录态：false 时整页只渲染登录引导卡（不载入会话、不发请求） */
    loggedIn: true,
    conversationId: '',
    chatMessages: [] as ChatMsg[],
    input: '',
    sending: false,
    /** AI 长消息「展开/收起」状态，按消息下标记录 */
    expandMap: {} as Record<number, boolean>,
    /** scroll-view 滚动锚点（命中底部锚点即滚到底） */
    scrollIntoId: '',
    /** 自定义导航栏（navigationStyle: custom）：状态栏高与导航栏总高，单位 px */
    statusBarHeight: 20,
    navHeight: 70,
    /** 「新增对话」胶囊避让：按钮右缘距屏幕右边 px（102 = 兜底值，onLoad 时按胶囊矩形动态算） */
    navActRight: 102,
    /** 自定义导航元素垂直基准：胶囊 top 的绝对页面坐标 px（与 wx.getMenuButtonBoundingClientRect().top 同框，
        直接绑给子元素 style top）—— 与原生胶囊严格同中线，替代"44px 区间中线"假设 */
    capsuleTop: 26,
    /** 胶囊高度 px（标准 32，以实测为准） */
    capsuleHeight: 32,
    /** 含文字元素（标题/新增对话）的 top = capsuleTop + 光学补偿：
        文字视觉重心高于几何中心（汉字字面框 + 拉丁字母升部），对胶囊几何中线下移
        才能与原生胶囊视觉对齐。真机若仍感偏高/偏低，只调 initNavBar 里这两个常量 */
    navTitleTop: 29,
    navTextTop: 28,
    /** 对话记录 icon 的 top = capsuleTop + 1：用户实测确认——同为纯 icon，
        它比返回键需多 1px 下移才视觉齐平（自身图形重心差异） */
    navHistTop: 27,
    /** 「+」菜单是否展开 */
    showPlus: false,
    /**
     * 当前作答的 agent（来自 SSE intent 事件）。
     * 路由错了用户能一眼看出「是谁在答」，也是排查误判的第一现场。
     */
    currentAgent: null as null | { id: string; name: string },
    /** 长按后展开复制入口的气泡下标；-1 = 无 */
    copyIdx: -1,
    /** 朗读按钮态：正在合成音频的消息下标；-1 = 无 */
    speakLoadingIdx: -1,
    /** 朗读按钮态：正在播放的消息下标；-1 = 无（再点一次 = 停止） */
    speakPlayingIdx: -1,
    /** 录音态：idle / preparing（授权中）/ recording / recognizing（按住说话） */
    asrPhase: 'idle' as AsrPhase,
    /** 已录音秒数 */
    asrSeconds: 0,
    /**
     * B1（2026-12-11）：按住期间的横向手势态（mid / cancel / accept）。
     * 改前是布尔 `asrCancelling`（只认上滑）。判定与阈值同账本首页 —— 同一份 `voice-gesture.ts`。
     */
    asrArc: 'mid' as VoiceSwipeState,
  },

  /**
   * 当前轮次标识：newChat / 页面卸载时自增，用于让**上一轮**的在途回调失效。
   * 真实 SSE 的 `stream()` 返回 void（没有取消接口），故用「轮次作废」代替，
   * 避免 unmount 或新开对话后旧回调继续 setData。
   */
  _runId: 0,

  /** 本次转发针对的消息下标（onShareTap 记录，onShareAppMessage 消费） */
  _shareIdx: -1,

  /** 朗读状态订阅的退订函数（onUnload 时调用） */
  _offSpeakState: null as null | (() => void),

  /** 录音状态订阅的退订函数（onUnload 时调用） */
  _offAsrState: null as null | (() => void),

  /** 60s 自动停结果订阅的退订函数（onHide 即退订，onShow 重挂） */
  _offAutoResult: null as null | (() => void),

  /** 按住说话：起始触点 X（左右横移判定基准；B1 起纵向不再参与判定） */
  _voiceStartX: 0,
  /**
   * 登录态过期广播退订函数（onUnload 调用）。
   * ⚠️ Page() 参数是对象字面量、没有类属性语法：`xxx: T = v` 会被解析成「把 T 当值用」，
   * 真机编译 fatal（TS2693）——运行时字段初始化一律用 `null as any` 断言式。
   * （88bbff84 曾写成 `any = null` 想绕过联合类型限制，结果三页真机编译全挂、白屏，
   *   2026-10-12 修复；教训：对象字面量里根本没有「类属性」这回事，断言式才是正解）
   */
  _offAuthExpired: null as any,

  onLoad() {
    this.initNavBar();
    // 登录态过期广播：request 401 清 token 后发 auth:expired → 本页弹登录墙。
    // （旧方案 reLaunch 回首页会清空页面栈，致右滑返回永远回首页，已废弃）
    const __bus = (getApp() as any)?.eventBus;
    if (__bus?.on) {
      this._offAuthExpired = () => this.setData({ loggedIn: false });
      __bus.on('auth:expired', this._offAuthExpired);
    }
    this.setData({
      chatMessages: [],
    });
    // 播放结束 / 停止时清除按钮「停止」态（合成中由 await 时序管理）
    this._offSpeakState = onSpeakState((s) => {
      if (!s) this.setData({ speakPlayingIdx: -1 });
    });
    // 录音态：驱动浮层（录音中 / 识别中 / 计时）
    this._offAsrState = onAsrState((s) => {
      this.setData({ asrPhase: s.phase, asrSeconds: s.seconds });
      if (s.phase === 'idle') this.setData({ asrArc: 'mid' });
    });
    // 首帧同步一次，避免页面重建后浮层状态与实际不符
    const cur = getAsrState();
    this.setData({ asrPhase: cur.phase, asrSeconds: cur.seconds });
    this.subscribeAutoResult();
  },

  /**
   * 挂「60s 上限自动停」的结果订阅。
   *
   * 为什么需要：自动停由 asr 内部 tick 发起，本页不 await releaseAsr，
   * 那 60 秒的文本没人收 —— 修好前表现是「说了 60 秒，输入框还是空的」。
   * 幂等；onHide 退订（asr 是单例，账本页录音时本页不该收别人的文本）。
   */
  subscribeAutoResult() {
    if (this._offAutoResult) return;
    this._offAutoResult = onAsrAutoResult((text) => {
      // 与松手路径一致：回填输入框而不是直接发送，给用户改的机会
      this.setData({ input: text });
      wx.showToast({ title: '到 60 秒上限了，已转成文字，请分段再补', icon: 'none', duration: 2000 });
    });
  },

  unsubscribeAutoResult() {
    if (this._offAutoResult) {
      this._offAutoResult();
      this._offAutoResult = null;
    }
  },

  /**
   * 隐藏 tabBar：对话页走沉浸式（navigationStyle 为 custom + 自定义 tabBar 不渲染），
  /**
   * 沉浸式（navigationStyle custom + 不挂 tabBar）：导航由「顶部返回 icon」与
   * 「输入区 + 菜单」承接。2026-10-12 起对话页退出 tabBar 集合（普通页），
   * 但仍在 tabBar 上占一项，故本页 onShow 需登记高亮（组件每页独立实例，
   * 不能靠自推导 —— 详见 utils/tabbar.ts）。
   */
  onShow() {
    // tabBar 高亮登记：组件每页独立实例，须由页面显式登记（详见 utils/tabbar.ts）
    setTabBarSelected(this, TAB_INDEX.chat);

    // 回前台重挂自动停结果订阅（onHide 已退订；须在未登录 return 之前挂）
    this.subscribeAutoResult();

    const __app = getApp<IAppOption>();
    const __cls = __app.radiusClassOf ? __app.radiusClassOf() : "";
    if (__cls !== this.data.radiusClass) this.setData({ radiusClass: __cls });

    const loggedIn = isLoggedIn();
    this.setData({ loggedIn });
    // 未登录：只渲染登录卡，不载入会话、不发起任何业务请求（判据第 8 条）
    if (!loggedIn) return;

    // 从「对话记录」点某条记录返回时，载入该会话
    this.resumeIfNeeded();
  },

  /** 登录卡登录成功后回调：刷新本页 */
  onLogged() {
    this.setData({ loggedIn: isLoggedIn() });
    this.onShow();
  },

  /**
   * 自定义导航栏尺寸：状态栏高 + 胶囊下沿，保证标题与原生胶囊视觉对齐。
   * 取不到时保留 data 里的默认值（不阻塞页面）。
   */
  /**
   * 自定义导航栏：胶囊矩形是水平避让与垂直对齐的唯一基准。
   * 背景：rect.top − statusBarHeight 随机型而异（iOS 标准 6，部分安卓 12+），
   * 硬编码"内容区 44px 中线"会与原生胶囊错位数 px（实测偏移 12px，用户可感知）。
   * 取一次矩形同时解两题：
   *   垂直 —— 自定义元素 top/height 绑胶囊，与胶囊严格同中线
   *   水平 —— 新增对话 right = 屏宽 − 胶囊左缘 + 12px
   * API 异常或 rect 全 0（旧基础库/开发者工具）时全部走兜底值，不阻塞渲染。
   */
  initNavBar() {
    let statusBarHeight = 20;
    try {
      const sys = wx.getSystemInfoSync();
      statusBarHeight = sys.statusBarHeight || 20;
    } catch {
      // 保留默认
    }
    // 兜底值：iOS 标准姿态（胶囊在状态栏下 6px / 高 32 / 导航总高 70）
    let navHeight = statusBarHeight + 6 + 32 + 12;
    // capsuleTop 用绝对页面坐标：.nav 虽在页面顶部，但其 absolute 子元素的 top
    // 从 .nav padding box 顶边（=页面顶 y=0）算，与 rect 同框 —— 减 statusBarHeight 会整体上移一个状态栏高（标题戳进刘海）
    let capsuleTop = statusBarHeight + 6;
    let capsuleHeight = 32;
    let navActRight = 102;
    try {
      const sys = wx.getSystemInfoSync();
      const rect = wx.getMenuButtonBoundingClientRect();
      if (rect && rect.top > 0 && rect.height > 0) {
        capsuleTop = rect.top;                    // 绝对坐标，直接绑给子元素 top
        capsuleHeight = rect.height;
        navHeight = rect.bottom + 12;              // 内容下沿：胶囊下 12px
        if (sys.windowWidth && rect.left > 0) {
          navActRight = Math.max(12, sys.windowWidth - rect.left + 12);
        }
      }
    } catch {
      // 忽略：保留全部兜底值
    }
    // 光学补偿（只作用于含文字元素）：新增对话 = 纯汉字+小图标，2px 即视觉居中；
    // 标题「科豆 AI」含拉丁字母升部，视觉重心抬得更高，需 4px
    this.setData({
      statusBarHeight, navHeight, capsuleTop, capsuleHeight, navActRight,
      navTextTop: capsuleTop + 2,
      navTitleTop: capsuleTop + 3,
      navHistTop: capsuleTop + 1,
    });
  },

  /**
   * 顶部返回 icon：**回来源页**（与右滑返回一致）——
   * 无论本次会话是从欢迎页「开始对话」、欢迎页卡片、对话记录还是 tabBar「对话」项进入的，
   * 都退回来源页。禁 redirectTo 回欢迎页：那会把「返回」变成「回首页」，
   * 且替换栈顶会污染页面栈（之后右滑也回首页）。
   */
  goBack() {
    wx.navigateBack({
      fail() {
        // 栈仅一层（对话页被直接打开，如分享卡片入口）：兜底回欢迎页
        wx.redirectTo({ url: '/pages/welcome/index/index' });
      },
    });
  },

  /** 导航栏「列表」icon：打开对话记录 */
  openHistory() {
    wx.navigateTo({ url: '/pages/chat/history/history' });
  },

  /**
   * 从「对话记录」点某条记录返回时载入该会话。
   * 历史页与对话页同属 chat 包，用 navigateBack 返回 + storage 传会话 id
   * （兼容 2026-10-12 前的机制；对话页现已退出 tabBar 集合，后续可改 URL 参数）。
   */
  async resumeIfNeeded() {
    let id = '';
    try {
      id = wx.getStorageSync(RESUME_CONV_KEY) || '';
    } catch {
      return;
    }
    if (!id) return;
    try {
      wx.removeStorageSync(RESUME_CONV_KEY);
    } catch {
      /* 清不掉也不阻塞 */
    }

    // 作废在途回调：切会话后，旧会话的流式回包不该再写入
    this._runId += 1;

    // ① 缓存命中 → 立即渲染（秒开），随后再后台静默刷新
    // ⚠️ 缓存格式 2026-10-15 变更：裸数组 → {msgs, intentHistory, agentId}。
    // 两种格式都要认（存量缓存还是旧格式），否则老缓存会被当成对象而渲染成空。
    let cached: ChatMsg[] | null = null;
    let cachedHistory: IntentHistoryItem[] | null = null;
    let cachedAgentId: string | null = null;
    try {
      const raw = wx.getStorageSync(CONV_CACHE_PREFIX + id);
      if (Array.isArray(raw)) {
        cached = raw; // 旧格式：只有消息列表
      } else if (raw && Array.isArray(raw.msgs)) {
        cached = raw.msgs;
        cachedHistory = Array.isArray(raw.intentHistory) ? raw.intentHistory : null;
        cachedAgentId = raw.agentId || null;
      }
    } catch {
      /* 读不到就走网络 */
    }
    if (Array.isArray(cached) && cached.length) {
      this.applyResumed(id, cached, cachedHistory, cachedAgentId);
    } else {
      // ② 未命中 → 先给占位气泡（不用全屏 loading：它会盖住导航栏、也像卡住）
      this.setData({
        conversationId: id,
        chatMessages: withMdNodes([
          { role: 'ai', text: '正在载入…', _id: 'h-loading', loading: true },
        ]),
        sending: false,
        input: '',
        copyIdx: -1,
        currentAgent: null,
      });
    }

    try {
      const detail = await createAgentApi(CHAT_AGENT_ID).getConversation(id);
      const raw: any[] = Array.isArray(detail?.messages) ? detail.messages : [];
      // 意图流水（2026-10-15）：历史消息定卡片归属的权威依据；老会话/开关未开时为 null
      const intentHistory = (detail as any)?.intentHistory as IntentHistoryItem[] | null;
      // 会话级锁定 agentId：只用来把导航栏徽标补回来（判归属请用 intentHistory）
      const convAgentId = (detail as any)?.agentId as string | null | undefined;
      // 只渲染 user / assistant —— 与 PC 端口径一致（AiChat.vue:574-584 对 tool 消息直接 return）
      //
      // ⚠️ 2026-10-15 修正：此前把 tool 消息当**纯文本**展示是错的 ——
      //   tool 消息是工具过程输出（搜索结果等），渲染出来会让用户看到原始内容。
      //   PC 端口径是「非音乐卡的 tool 消息忽略」，小程序对齐该行为。
      //
      // 音乐卡不依赖这条路径：它由本轮 SSE `card` 事件渲染，历史回放走 assistant 消息。
      // 两端实测均无「音乐卡依赖 tool 消息」的情况：
      //   · dev 库 25 会话：仅 3 个含 tool 消息，全是搜索类工具输出（zagjs / 乐趣无限），name 为 null；
      //   · prod 库 2 会话：0 个含 tool 消息。
      const all: ChatMsg[] = raw
        .filter((m) => m && m.role !== 'tool') // tool 过程消息不进对话流
        .map((m) => {
          return {
            role: (m.role === 'user' ? 'user' : 'ai') as 'user' | 'ai',
            text: String(m.content || ''),
            _id: `h-${Math.random().toString(36).slice(2)}`,
          };
        })
      // 过滤空 assistant：无正文的气泡会在列表里留一段空白。
      // （历史消息已不再有 musicCard —— 唯一来源是本轮 SSE card 事件）
      .filter((m) => m.text || m.role === 'user');
      // ③ 合并连续的 assistant：服务端 ReAct 两段式（第一轮过渡语 + 工具后正文）会落库
      // 两条独立 assistant，实时对话是「一条气泡」（PC 端 += 拼接 / 小程序 final 覆盖），
      // 历史载入若不合并就会裂成两条气泡——与实时形态不一致，用户感知「一次对话变两条」。
      const mergedAll = mergeConsecutiveAi(all);
      // ④ 长会话只取最近 N 条，避免一次性渲染过多
      const msgs = mergedAll.length > RECENT_MSG_LIMIT ? mergedAll.slice(-RECENT_MSG_LIMIT) : mergedAll;
      // 缓存连同 intentHistory / agentId 一起存（2026-10-15）：只存 msgs 会让
      // 「秒开路径」拿不到权威判据而退回文本启发式 → 卡片在秒开时和刷新后表现不一致。
      try {
        wx.setStorageSync(CONV_CACHE_PREFIX + id, {
          msgs,
          intentHistory: intentHistory || null,
          agentId: convAgentId || null,
        });
      } catch {
        /* 缓存写失败不影响本次显示 */
      }
      this.applyResumed(id, msgs, intentHistory, convAgentId);
    } catch {
      wx.showToast({ title: '载入会话失败', icon: 'none' });
    }
  },

  /**
   * 渲染载回的历史会话（缓存命中与网络刷新共用）
   *
   * @param intentHistory 逐轮意图流水（权威判据）。缓存命中路径拿不到
   *   （缓存在 intentHistory 透出之前就写入了）→ 走启发式降级，网络刷新后会自我纠正。
   * @param convAgentId 会话级锁定 agentId，仅用于导航栏徽标；判消息归属请用 intentHistory。
   */
  applyResumed(
    id: string,
    msgs: ChatMsg[],
    intentHistory?: IntentHistoryItem[] | null,
    convAgentId?: string | null,
  ) {
    this.setData({
      conversationId: id,
      chatMessages: msgs.length
        ? withMdNodes(decorateHistoryCards(mergeConsecutiveAi(msgs), intentHistory))
        : withMdNodes([{ role: 'ai' as const, text: '这个会话还没有内容。', _id: 'h-empty' }]),
      sending: false,
      input: '',
      expandMap: {},
      copyIdx: -1,
      // 会话级 agentId 只作导航栏徽标（会话内可能多轮切换，不代表每条消息归属）；
      // 拿不到（缓存路径 / 路由开关未开会话未锁定）→ null，不猜。
      currentAgent: convAgentId ? { id: convAgentId, name: '' } : null,
    });
    // 从二级页返回后重新校正导航栏尺寸：避免残留状态导致返回键错位 / 不可见
    this.initNavBar();
    this.scrollToBottom();
  },

  /** 新对话：清空当前会话，重新注入今日一句 */
  newChat() {
    // 作废在途回调：新一轮开始后，上一轮的 delta / reply / error 不再写 data
    this._runId += 1;
    this.setData({
      conversationId: '',
      sending: false,
      input: '',
      expandMap: {},
      chatMessages: [],
      // 新会话 = 未锁定，清空上一轮的 agent 徽标
      currentAgent: null,
      copyIdx: -1,
    });
    this.scrollToBottom();
  },

  openPlus() {
    this.setData({ showPlus: true });
  },

  closePlus() {
    this.setData({ showPlus: false });
  },

  /**
   * 「+」菜单项：对话页无 tabBar，故「发现能力 / 我的」在此承接，
   * 保证三个 tab 两两可达（交互质检的入口闭环项）。
   */
  onPlusItem(e: any) {
    const key = String(e.currentTarget.dataset.key || '');
    this.setData({ showPlus: false });
    if (key === 'discover') {
      wx.switchTab({ url: '/pages/discover/index/index' });
      return;
    }
    if (key === 'mine') {
      wx.switchTab({ url: '/pages/mine/index/index' });
      return;
    }
    wx.showToast({ title: key + ' · 待接入', icon: 'none' });
  },

  /** 回到后台/切页：退订自动停结果（asr 是单例，订阅留着会收别的页的文本） */
  onHide() {
    this.unsubscribeAutoResult();
  },

  onUnload() {
    // 页面销毁：退订登录态广播，避免回调打到已销毁实例
    const __bus = (getApp() as any)?.eventBus;
    if (__bus?.off && this._offAuthExpired) {
      __bus.off('auth:expired', this._offAuthExpired);
      this._offAuthExpired = null;
    }
    // 页面销毁：作废在途回调，避免 setData 打到已销毁实例
    this._runId += 1;
    // 离开页面停掉朗读，避免音频在后台继续响
    stopSpeak();
    // 离开页面若仍在录音：取消，避免录音在后台继续
    cancelAsr();
    if (this._offSpeakState) {
      this._offSpeakState();
      this._offSpeakState = null;
    }
    if (this._offAsrState) {
      this._offAsrState();
      this._offAsrState = null;
    }
    this.unsubscribeAutoResult();
  },

  /** 浮层用：阻止触摸穿透（滚动/误触下方元素） */
  noop() {},

  /** 按住开始说话 */
  async onVoiceStart(e: any) {
    const t = e?.touches?.[0];
    this._voiceStartX = Number(t?.clientX || 0);
    this.setData({ asrArc: 'mid' });
    // 打断朗读已在 services/asr 内部处理（开麦前 stopSpeak），这里不重复调用
    await startAsr();
  },

  /**
   * 按住期间移动：**横向位移为主导**判定弧态（B1 · 2026-12-11，与账本首页同一份判定）。
   *
   * 改前：`dy = _voiceStartY - clientY; cancelling = dy > 60` —— 只认上滑，且 60 是写死在本文件的
   *       第二套阈值（与账本页 `CANCEL_DY` 各写一份，两页口径无法保证一致）。
   * 改后：`dx = clientX - _voiceStartX` → `decideVoiceSwipe(dx)`（左 −56 取消 / 右 +32 接受 / 中间中性）。
   *       中性松手仍按「接受」处理：本页的接受 = 把识别文本回填输入框，不改发送时机。
   */
  onVoiceMove(e: any) {
    if (this.data.asrPhase !== 'recording') return;
    const t = e?.touches?.[0];
    const dx = swipeDx(this._voiceStartX, Number(t?.clientX || 0));
    const arc = decideVoiceSwipe(dx);
    if (arc !== this.data.asrArc) this.setData({ asrArc: arc });
  },

  /**
   * 松手：取消态则丢弃，否则结束录音并识别。
   *
   * ⚠️ 这里**不能**先判 `asrPhase !== 'recording'` 就 return —— 首次按下要先走异步授权
   * （preparing 态），那 1s 里手指早就松了；旧实现在此直接 return，等授权回来录音才
   * 启动且无人收尾 → 表现成「点一下弹出录音浮层停不下来」。判定下沉到 releaseAsr()。
   */
  async onVoiceEnd() {
    // B1：只有「左移过阈值」才丢弃；mid / accept 都走识别（中性松手 = 接受）
    if (swipeCancels(this.data.asrArc)) {
      cancelAsr();
      return;
    }
    // 60s 到点已自动停、正在识别：这一轮文本由 subscribeAutoResult 回填。
    // 这里再走 releaseAsr 只会拿到 null（无害但白跑一次 Promise）
    const st = getAsrState();
    if (st.phase === 'recognizing' && st.autoStopped) return;
    const text = await releaseAsr();
    // 回填输入框而不是直接发送：识别可能有误，给用户改的机会
    if (text) this.setData({ input: text });
  },

  /** 触摸被系统打断（来电等）：按取消处理（preparing 态也要取消，否则授权回来会自己开麦） */
  onVoiceCancel() {
    if (this.data.asrPhase !== 'idle') cancelAsr();
  },

  /**
   * AI 纯文本回复的朗读（卡片态自带 ec-op 朗读，这里只补普通文本）。
   * 再点一次 = 停止（由 speakText 内部判定）。
   */
  async onSpeakMsg(e: any) {
    const idx = Number(e?.currentTarget?.dataset?.idx ?? -1);
    if (idx < 0) return;
    const msg = this.data.chatMessages[idx] as ChatMsg | undefined;
    // markdown 标记剥离后再送 TTS：星号/井号/反引号会被当标点念出怪声
    const text = mdToPlain(String(msg?.text || '')).trim();
    if (!text) return;

    // 再点一次 = 停止
    if (this.data.speakPlayingIdx === idx) {
      this.setData({ speakPlayingIdx: -1 });
      await speakText(text);
      return;
    }
    this.setData({ speakLoadingIdx: idx, speakPlayingIdx: -1 });
    const ok = await speakText(text);
    this.setData({ speakLoadingIdx: -1, speakPlayingIdx: ok ? idx : -1 });
  },

  onInput(e: any) {
    this.setData({ input: e.detail.value });
  },

  /**
   * 键盘右下角「发送」/ 回车：直接发送。
   * 输入区是单行 input（confirm-type="send"），回车**不会**插入换行。
   */
  onConfirm() {
    this.send();
  },

  /** 长按气泡：在该气泡内展开「复制」入口（空气泡 / 流式中不响应） */
  onLongPressMsg(e: any) {
    const idx = Number(e.currentTarget.dataset.idx);
    const msg = this.data.chatMessages[idx];
    if (!msg || !msg.text) return;
    this.setData({ copyIdx: idx });
  },

  /** 点「复制」：写入系统剪贴板（markdown 语法剥离，粘到别处不留星号） */
  onCopyMsg(e: any) {
    const idx = Number(e.currentTarget.dataset.idx);
    const text = mdToPlain(this.data.chatMessages[idx]?.text || '');
    this.setData({ copyIdx: -1 });
    if (!text) return;
    wx.setClipboardData({
      data: text,
      success: () => wx.showToast({ title: '已复制', icon: 'none' }),
    });
  },

  /** 点消息区空白处：收起复制入口 */
  closeCopyMenu() {
    if (this.data.copyIdx >= 0) this.setData({ copyIdx: -1 });
  },

  /**
   * 卡片「换一批 / 不感兴趣」：当作新一轮对话发出。
   * 不自己造推荐逻辑 —— 排序与口味都由 Agent 侧按口味档案决定。
   */
  onMusicSwap() {
    if (this.data.sending) return;
    this.sendWith('换一批');
  },
  onMusicDislike() {
    if (this.data.sending) return;
    this.sendWith('不感兴趣，换一批');
  },

  send() {
    const question = this.data.input.trim();
    if (!question) {
      wx.showToast({ title: '先输入点内容', icon: 'none' });
      return;
    }
    this.sendWith(question);
  },

  sendWith(question: string) {
    if (this.data.sending) return;

    const aiId = `ai-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
    /** 本轮累积的原文（未切分）：卡片视图每次由它重算，保证流式 → 完成平滑过渡 */
    let raw = '';
    /** 本轮是否由翻译官作答 → 卡片承载（intent 事件到达后置位，早于任何正文） */
    let isCard = false;

    /**
     * 流式期打补丁：只传变动字段（路径级 setData）。
     * 不用全量 chatMessages —— 每条 delta 全量序列化会把整棵 _nodes 树反复过一遍，
     * 长会话流式会明显掉帧；这里按 idx 定位，仅更新 patch 到的键。
     * 正文变化时顺带重算该条的 markdown nodes（其余 patch 不触发解析）。
     */
    const patchAi = (patch: Partial<ChatMsg>) => {
      const list = this.data.chatMessages;
      const idx = list.findIndex((m: ChatMsg) => m._id === aiId);
      if (idx < 0) return;
      const merged: ChatMsg = { ...list[idx], ...patch };
      if (patch.text !== undefined) {
        merged._nodes = mdToNodes(merged.text || '');
        merged._mdSrc = merged.text || '';
      }
      list[idx] = merged;
      const payload: Record<string, any> = {};
      (Object.keys(patch) as Array<keyof ChatMsg>).forEach((k) => {
        payload[`chatMessages[${idx}].${String(k)}`] = merged[k];
      });
      if (patch.text !== undefined) {
        payload[`chatMessages[${idx}]._nodes`] = merged._nodes;
        payload[`chatMessages[${idx}]._mdSrc`] = merged._mdSrc;
      }
      this.setData(payload);
      this.scrollToBottom();
    };

    /**
     * 写入本轮正文：卡片态额外填 enMain / note，纯文本态只更新 text。
     * 流式与完成态共用 buildTranslateCardView，不出现排版跳变。
     */
    const writeAiText = (next: string, done: boolean) => {
      raw = next;
      if (isCard) {
        const view = buildTranslateCardView(raw);
        patchAi({ text: view.text, enMain: view.main, note: view.note, streaming: !done });
        return;
      }
      patchAi({ text: next, streaming: !done });
    };

    /**
     * 入列的两条都要过 withMdNodes。
     * 气泡正文改走 rich-text 后，渲染只看 `_nodes`：用户这条若不在这里生成，
     * nodes 恒为 undefined → 自己刚发的消息整条空白（历史消息正常，因为它走
     * 载入链路时统一过过一次 withMdNodes）。AI 占位条 text 为空，会原样返回。
     */
    this.setData({
      chatMessages: [
        ...this.data.chatMessages,
        ...withMdNodes([
          { role: 'user', text: question, _id: `u-${Date.now()}` } as ChatMsg,
          { role: 'ai', text: '', _id: aiId, streaming: true } as ChatMsg,
        ]),
      ],
      input: '',
      sending: true,
      copyIdx: -1,
    });
    this.scrollToBottom();

    // 本轮标识：回调里比对，不匹配说明已被新对话 / 卸载作废
    const runId = (this._runId += 1);

    createAgentApi(CHAT_AGENT_ID).stream(
      question,
      // ⚠️ 每轮回传会话 id：漏传 = 后端开新会话，上下文断且每轮重新分类
      { conversationId: this.data.conversationId || undefined },
      {
        onEvent: (e) => {
          if (runId !== this._runId) return;
          // 服务端在 start 事件回传会话 id，后续轮次靠它续接同一会话
          if (e.conversationId && e.conversationId !== this.data.conversationId) {
            this.setData({ conversationId: e.conversationId });
          }
          // intent 事件（本轮第一个事件）：记录由哪个 agent 作答
          if (e.type === 'intent' && e.intent) {
            const agentId = e.intent.agentId || '';
            this.setData({
              currentAgent: { id: agentId, name: e.intent.agentName || '' },
            });
            // 翻译官作答 → 立刻铺出卡片骨架（T0：卡片头 + 「翻译中」先到位，消除等待焦虑）
            if (CARD_AGENT_IDS.indexOf(agentId) >= 0) {
              isCard = true;
              const view = buildTranslateCardView(raw);
              patchAi({
                card: true,
                // 方向由本轮提问推断；推断不出为空 → 只留 tag，不留空白
                meta: inferTranslateDirection(question),
                text: view.text,
                enMain: view.main,
                note: view.note,
              });
            }
          }
          // card 事件：工具产出的富卡片（一期：歌曲推荐 kind=music）。
          // ⚠️ 这条分支不能省 —— 卡片是服务端在 tool_result 之后单独补发的，
          // 「等历史回放那条路」意味着首轮推荐要退出重进会话才看得到。
          // 与历史回看共用 pickMusicCard 判定，避免两边规则漂移。
          if (e.type === 'card') {
            const musicCard = pickMusicCard(e.card);
            if (musicCard) patchAi({ musicCard });
          }
        },
        onDelta: (delta) => {
          if (runId !== this._runId) return;
          writeAiText(raw + delta, false);
        },
        onReply: (text) => {
          if (runId !== this._runId) return;
          writeAiText(text || '抱歉，暂时没有回复。', true);
          this.setData({ sending: false });
        },
        onError: (err) => {
          if (runId !== this._runId) return;
          // 失败不清空：保留已收到的部分正文，只把这一条标记为失败
          //（流式中途断是最常见形态，丢掉已读内容等于让用户白等）
          // 错误码 → 用户提示：技术原文不再直接透传（规范见 utils/agent-error.ts）
          const info = parseAgentError(err?.message || '');
          this.setData({
            chatMessages: this.data.chatMessages.map((m: ChatMsg) =>
              m._id === aiId
                ? { ...m, failed: true, failReason: info.tip, failCode: info.code, streaming: false }
                : m,
            ),
            sending: false,
          });
          // 登录过期：静默重新登录后自动重发这一轮（用户只需等一下，不用手动点重试）
          if (info.code === 'AUTH_EXPIRED') this.reloginAndRetry(question, aiId);
        },
      },
    );
  },

  /**
   * 401（登录过期）：静默重新登录 —— 微信 `wx.login` 不需要用户操作，
   * 所以这里只弹一个「正在登录…」，成功就关掉并**自动重发这一轮**。
   * 用户感知：等一下，问题自动又发出去了，不用手动点重试。
   */
  async reloginAndRetry(question: string, aiId: string) {
    wx.showLoading({ title: '正在登录…', mask: false });
    try {
      const ok = await ensureLogin();
      wx.hideLoading();
      if (!ok) {
        wx.showToast({ title: '登录失败，请稍后重试', icon: 'none' });
        return;
      }
      // 丢掉那条失败气泡，重新发一次
      this.setData({
        chatMessages: this.data.chatMessages.filter((m: ChatMsg) => m._id !== aiId),
        copyIdx: -1,
      });
      this.sendWith(question);
    } catch {
      wx.hideLoading();
      wx.showToast({ title: '登录失败，请稍后重试', icon: 'none' });
    }
  },

  /**
   * 重试这一轮：取该失败条之前最近的一条用户提问重发，
   * 并把失败条及其之后的内容裁掉（避免残留半截答案）。
   */
  onRetryMsg(e: any) {
    const idx = Number(e.currentTarget.dataset.idx);
    if (Number.isNaN(idx)) return;
    const msgs = this.data.chatMessages;
    if (!msgs[idx] || !msgs[idx].failed) return;
    let question = '';
    for (let i = idx - 1; i >= 0; i--) {
      if (msgs[i].role === 'user') {
        question = msgs[i].text;
        break;
      }
    }
    if (!question) return;
    this.setData({ chatMessages: msgs.slice(0, idx), copyIdx: -1 });
    this.sendWith(question);
  },

  /** 删除这一轮：丢弃失败气泡，不留残废记录 */
  onDropMsg(e: any) {
    const idx = Number(e.currentTarget.dataset.idx);
    if (Number.isNaN(idx)) return;
    this.setData({
      chatMessages: this.data.chatMessages.filter((_: ChatMsg, i: number) => i !== idx),
      copyIdx: -1,
    });
  },

  /**
   * 卡片操作行（仅完成态渲染）：复制英文主文。
   * 没有主文时退回整段正文，避免点了没反应。
   */
  onCardCopy(e: any) {
    const idx = Number(e.currentTarget.dataset.idx);
    const msg = this.data.chatMessages[idx];
    if (!msg) return;
    const text = msg.enMain || msg.text || '';
    if (!text) return;
    wx.setClipboardData({
      data: text,
      success: () => wx.showToast({ title: '已复制', icon: 'none' }),
    });
  },

  /**
   * 卡片操作行：朗读英文主文 —— 走后端 TTS（gateway /api/ai/tts/speak → ai-service 腾讯云 TTS）。
   * 等待期不做全屏 loading：按钮内联切换「合成中…」，命中本地缓存则直接播放（无等待）。
   * 再点一次 = 停止播放（由 speakText 内部判定）。
   */
  async onCardSpeak(e: any) {
    const idx = Number(e.currentTarget.dataset.idx);
    const msg = this.data.chatMessages[idx];
    // 卡片主文本理论上是纯文本，仍过一次 mdToPlain 兜底（幂等，无标记时原文输出）
    const text = mdToPlain(msg?.enMain || msg?.text || '');
    if (!text) return;
    // 再点一次 = 停止（speakText 内部判定，直接返回，无需 loading 态）
    if (this.data.speakPlayingIdx === idx) {
      this.setData({ speakPlayingIdx: -1 });
      await speakText(text);
      return;
    }
    this.setData({ speakLoadingIdx: idx, speakPlayingIdx: -1 });
    const ok = await speakText(text);
    this.setData({ speakLoadingIdx: -1, speakPlayingIdx: ok ? idx : -1 });
  },

  /** 卡片操作行：收藏当前翻译卡片的英文主文（幂等） */
  onCardFav(e: any) {
    const idx = Number(e?.currentTarget?.dataset?.idx);
    const msg = this.data.chatMessages[idx];
    const enMain = String(msg?.enMain || '').trim();
    if (!enMain) return;
    void collectGlossary({
      sourceType: 'chat',
      enMain,
      note: msg?.note,
      meta: { direction: 'zh2en' },
    })
      .then((r) => {
        wx.showToast({ title: r.created ? '已收进生词本' : '已在生词本', icon: 'none' });
      })
      .catch(() => {
        wx.showToast({ title: '收藏失败，请重试', icon: 'none' });
      });
  },

  /**
   * 转发（极简文本式，与翻译结果页同一交互）：
   * 微信不向 onShareAppMessage 传触发来源，故 bindtap 先记录分享哪条卡。
   */
  onShareTap(e: any) {
    const idx = Number(e.currentTarget.dataset.idx);
    this._shareIdx = Number.isNaN(idx) ? -1 : idx;
  },

  /** 分享内容：当前卡的英文主文；落地走翻译结果页（好友只看译文） */
  onShareAppMessage() {
    const idx = (this as any)._shareIdx;
    const msg = this.data.chatMessages[idx];
    const text = String(msg?.enMain || msg?.text || '').trim();
    return {
      title: text || '科豆 AI',
      path: text
        ? `/packageTranslate/pages/translate/result/result?fwd=${encodeURIComponent(text)}`
        : '/pages/welcome/index/index',
    };
  },

  /** 切换 AI 长消息展开/收起 */
  onToggleExpand(e: any) {
    const idx = Number(e.currentTarget.dataset.idx);
    if (Number.isNaN(idx)) return;
    this.setData({ expandMap: { ...this.data.expandMap, [idx]: !this.data.expandMap[idx] } });
  },

  /**
   * 滚到底部。
   * 注意：消息区是 scroll-view 内部滚动，`wx.pageScrollTo` 对它无效（既有 contract/chat 的老写法失效）。
   * 这里先清空锚点再设置，确保连续调用都能触发滚动。
   */
  scrollToBottom() {
    this.setData({ scrollIntoId: '' });
    // 两次延时：载入历史会话时可能有几十条消息，首次 setData 后视图未必渲染完，
    // 只设一次锚点会打空（表现为「停在顶部」）。第二次作为兜底补位。
    setTimeout(() => this.setData({ scrollIntoId: 'msg-bottom' }), 50);
    setTimeout(() => this.setData({ scrollIntoId: 'msg-bottom' }), 260);
  },
});
