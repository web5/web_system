/**
 * 科豆 AI · 发现页（tab 2）—— 能力市场
 *
 * 骨架期：两张能力卡写死在 wxml，navigateTo 到既有专属页。
 * 批次 4：改为 `GET /ai/agents` 数据驱动 ——
 *   ui='custom' → navigateTo(entry.route)
 *   ui='chat'   → navigateTo('/pages/chat/index/index?agentId=…&title=…')
 * 届时本页 onShow 拉清单渲染即可，跳转逻辑见下方 openCustom。
 */
import { isLoggedIn } from '../../../services/auth';
import { setTabBarSelected, TAB_INDEX } from '../../../utils/tabbar';

Page({
  data: {
    /** 圆角风格：页面根节点叠加的 class（app.wxss 的 .radius-* 覆盖类驱动） */
    radiusClass: '',
    /** 登录态：false 时整页只渲染登录引导卡 */
    loggedIn: true,
  },

  /**
   * 登录态过期广播退订函数（onUnload 调用）。
   * ⚠️ Page() 参数是对象字面量、没有类属性语法：`xxx: T = v` 会被解析成「把 T 当值用」，
   * 真机编译 fatal（TS2693）——运行时字段初始化一律用 `null as any` 断言式。
   */
  _offAuthExpired: null as any,

  onShow() {
    // tabBar 高亮登记：组件每页独立实例，须由页面显式登记（详见 utils/tabbar.ts）
    setTabBarSelected(this, TAB_INDEX.discover);

    const __app = getApp<IAppOption>();
    const __cls = __app.radiusClassOf ? __app.radiusClassOf() : '';
    if (__cls !== this.data.radiusClass) this.setData({ radiusClass: __cls });

    const loggedIn = isLoggedIn();
    if (loggedIn !== this.data.loggedIn) this.setData({ loggedIn });
  },

  onLoad() {
    // 登录态过期广播：request 401 清 token 后发 auth:expired → 本页弹登录墙。
    // （旧方案 reLaunch 回首页会清空页面栈，致右滑返回永远回首页，已废弃）
    const __bus = (getApp() as any)?.eventBus;
    if (__bus?.on) {
      this._offAuthExpired = () => this.setData({ loggedIn: false });
      __bus.on('auth:expired', this._offAuthExpired);
    }
  },

  onUnload() {
    // 退订登录态广播，避免回调打到已销毁实例
    const __bus = (getApp() as any)?.eventBus;
    if (__bus?.off && this._offAuthExpired) {
      __bus.off('auth:expired', this._offAuthExpired);
      this._offAuthExpired = null;
    }
  },

  /** 登录卡登录成功后回调：刷新本页 */
  onLogged() {
    this.setData({ loggedIn: isLoggedIn() });
  },

  /** 语言翻译官（专属 UI，已存在） */
  openTranslate() {
    wx.navigateTo({ url: '/packageTranslate/pages/translate/index/index' });
  },

  /** 合同评估（专属 UI，已存在） */
  openAssess() {
    wx.navigateTo({ url: '/packageAssess/pages/assess/index/index' });
  },

  /** 新概念英语：主包课文目录（与 PC portal / admin 同一份 nce_lessons 数据） */
  openNce() {
    wx.navigateTo({ url: '/pages/nce/index/index' });
  },

  /** 记账：L-3 packageLedger 分包卡面页入口（不经 TabBar） */
  openLedger() {
    wx.navigateTo({ url: '/packageLedger/pages/ledger/index/index' });
  },

  /** 即将上线的能力 */
  onSoon(e: WechatMiniprogram.BaseEvent) {
    const name = String(e.currentTarget.dataset.name || '该能力');
    wx.showToast({ title: `${name} · 敬请期待`, icon: 'none' });
  },
});
