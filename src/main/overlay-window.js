'use strict';
// 被控端悬浮条窗口：按 overlay-logic.js 算出的形态 / 位置创建、缩放、显示隐藏透明置顶窗口。
// 小标签真的把窗口缩小（不靠透明遮挡），而且鼠标点击穿透，不挡本机操作；
// 完整条可拖动，拖动后的位置存到配置 overlayPos，下次会话沿用。
const path = require('path');
const { app, BrowserWindow, screen } = require('electron');
const L = require('./overlay-logic');

const POLL_MS = 120; // 轮询鼠标位置（小标签点击穿透、窗口小且透明，靠渲染进程 hover 不可靠）
const MOVE_SETTLE_MS = 400; // 拖动停下这么久才算拖完（mac 的 moved 在拖动中会连续触发）
const MOVE_TOLERANCE_PX = 2; // Windows 125% / 150% 缩放下 setBounds 后 getBounds 常差 1px：这么点差别算我们自己移动的
const READY_FALLBACK_MS = 2000; // ready-to-show 迟迟不来（机器很慢）也在这之后显示出来，再开始算 3 秒
// 「隐藏」/ 关闭提示条前先等一下再看有没有远程输入：注入子进程报告「有远程输入」的消息和悬浮条的点击走不同的进程，
// 等这一下确保先收到前者
const REMOTE_CHECK_DELAY_MS = 150;
const NOTICE_MS = 4000;

// 程序退出时允许关闭悬浮条窗口（平时拦住 Alt+F4 / Cmd+W，见 _create 的 close 事件）
let appQuitting = false;
app.on('before-quit', () => { appQuitting = true; });

class HostOverlay {
  /**
   * @param {object} opts
   *  store                 配置（overlayShow / overlayPos）
   *  log(...a)
   *  htmlFile              overlay.html 路径
   *  webPreferences        BrowserWindow webPreferences（preload 等）
   *  getSessions()         当前悬浮条要显示的会话
   *  onWindow(wcId|null, prevWcId) 窗口创建 / 关闭时登记 IPC 角色
   *  onChange()            显示 / 隐藏变化（托盘更新提示）
   *  onHidden(why)         提示条刚被隐藏（'user' 点了隐藏 / 'setting' 设置关了提示条）：托盘 / 菜单栏发一条系统通知
   *  canHide()             能不能隐藏：托盘 / 菜单栏图标不在（创建失败）时不能，否则隐藏后哪里都看不到「远控中」
   *  remoteBusy()          刚有远程输入（控制端在操作鼠标键盘）：这时的「隐藏」可能是控制端替本机用户点的，不接受
   */
  constructor(opts) {
    this.opts = opts;
    this.win = null;
    this.ov = null;
  }

  get hidden() {
    return !!(this.ov && this.ov.st.mode === 'hidden');
  }

  /** 会话列表变化：没有会话关掉窗口；有会话没窗口就创建；数量增加时重新完整显示 3 秒 */
  update(list) {
    if (!list.length) {
      this._destroy();
      return;
    }
    const win = this.win;
    const ov = this.ov;
    if (win && !win.isDestroyed() && ov) {
      win.webContents.send('overlay:sessions', list);
      if (ov.count !== list.length) {
        const more = list.length > ov.count;
        ov.count = list.length;
        if (more) ov.st = L.onNewSession(ov.st, Date.now());
        // 小标签、完整条宽度都可能要变（等渲染进程重绘后再量）
        setTimeout(() => this._apply(ov, true), 60);
      }
      return;
    }
    this._create(list);
  }

  /**
   * 悬浮条上点「隐藏」：本次远控期间不显示（托盘 / 菜单栏仍提示「远控中」）。
   * 只认本机用户：点之前刚有远程输入（控制端在动鼠标键盘）就不隐藏，完整显示并说明原因——
   * 控制端看得到也点得到这个按钮，不能让它一键把远控提示藏起来。
   */
  hide() {
    const ov = this.ov;
    if (!ov || !this._canHide()) return;
    setTimeout(() => {
      if (this.ov !== ov) return;
      if (this._remoteBusy()) {
        this.opts.log('悬浮条：点「隐藏」时刚有远程输入，可能是控制端点的，不隐藏');
        this._remind(ov, '对方正在操作这台电脑，不能替你隐藏提示条');
        return;
      }
      ov.st = L.hide(ov.st);
      ov.hideWhy = 'user';
      this._apply(ov);
    }, REMOTE_CHECK_DELAY_MS);
  }

  /** 托盘「显示提示条」（窗口被意外关掉了也重新建） */
  show() {
    if (!this.ov) {
      this.update(this.opts.getSessions());
      return;
    }
    const ov = this.ov;
    ov.st = L.show(ov.st, Date.now());
    this._apply(ov, true);
  }

  /** 设置「被远程控制时显示顶部提示条」改了：会话进行中立即生效（不能隐藏时只记下设置，不隐藏） */
  applySetting(showSetting) {
    const ov = this.ov;
    if (!ov) return;
    ov.st = L.applySetting(ov.st, !!showSetting || !this._canHide());
    ov.hideWhy = 'setting';
    this._apply(ov);
  }

  /** 刚有远程输入（主进程设置页关提示条前也用这个判断） */
  remoteBusy() {
    return this._remoteBusy();
  }

  // ---------------------------------------------------------------- 内部

  _canHide() {
    try {
      return !this.opts.canHide || !!this.opts.canHide();
    } catch (_) {
      return false;
    }
  }

  _remoteBusy() {
    try {
      return !!(this.opts.remoteBusy && this.opts.remoteBusy());
    } catch (_) {
      return false;
    }
  }

  /** 拒绝隐藏：完整显示 3 秒，文字处显示原因 */
  async _remind(ov, msg) {
    const win = this.win;
    if (!win || win.isDestroyed() || this.ov !== ov) return;
    try {
      await win.webContents.executeJavaScript(`window.__ppOverlayNotice && window.__ppOverlayNotice(${JSON.stringify(msg)}, ${NOTICE_MS})`, false);
    } catch (_) { /* ignore */ }
    if (this.ov !== ov) return;
    ov.st = L.onNewSession(ov.st, Date.now());
    this._apply(ov, true);
    // 提示文字消失后完整条可能变窄：重新量
    setTimeout(() => { if (this.ov === ov && L.view(ov.st).expanded) this._apply(ov, true); }, NOTICE_MS + 100);
  }

  _create(list) {
    const { store } = this.opts;
    let anchor;
    try {
      anchor = L.restoreAnchor(store.get('overlayPos'), screen.getAllDisplays(), screen.getPrimaryDisplay()).anchor;
    } catch (_) {
      anchor = L.defaultAnchor(screen.getPrimaryDisplay().workArea);
    }
    const ov = {
      // 不能隐藏（没有托盘图标）时不管设置，照常显示小标签；3 秒从窗口真正显示时算起（onReady）
      st: L.initialState(Date.now(), { show: store.get('overlayShow') !== false || !this._canHide(), waitReady: true }),
      count: list.length,
      measured: 0,
      layout: null, // 已告诉渲染进程的排版（展开方向、能否隐藏），变了才重新告诉
      hideWhy: 'setting',
      anchor,
      ready: false, // ready-to-show 之后才真正显示窗口
      shown: { visible: false, opacity: 1, clickThrough: false }, // 窗口当前实际的状态
      busy: false,
      lastSet: null,
      poll: null,
      moveTimer: null,
    };
    const first = this._bounds(ov, true);
    const win = new BrowserWindow({
      ...first,
      frame: false,
      transparent: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: false,
      alwaysOnTop: true,
      show: false,
      title: 'PP远程',
      webPreferences: this.opts.webPreferences,
    });
    this._stop();
    this.win = win;
    this.ov = ov;
    ov.lastSet = first;
    const wcId = win.webContents.id;
    this.opts.onWindow(wcId);
    win.setAlwaysOnTop(true, 'screen-saver');
    try {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    } catch (_) { /* ignore */ }
    // 「完整显示 3 秒」从用户真正看到时算起：在这之前 intro 不计时（L.tick 看 waitReady）
    const onReady = () => {
      if (win.isDestroyed() || this.ov !== ov || ov.ready) return;
      ov.ready = true;
      ov.st = L.onReady(ov.st, Date.now());
      this._apply(ov);
    };
    win.once('ready-to-show', onReady);
    // 很慢的机器上 ready-to-show 迟迟不来：到时间也先显示出来（内容随后画上）
    ov.readyTimer = setTimeout(() => {
      if (!ov.ready) this.opts.log('悬浮条 ready-to-show 超时，先显示');
      onReady();
    }, READY_FALLBACK_MS);
    win.webContents.on('did-finish-load', () => {
      if (win.isDestroyed()) return;
      ov.layout = null;
      win.webContents.send('overlay:sessions', this.opts.getSessions());
      // 按实际内容量一次完整条宽度
      setTimeout(() => this._apply(ov, true), 60);
    });
    win.on('move', () => {
      if (this.ov !== ov) return;
      clearTimeout(ov.moveTimer);
      ov.moveTimer = setTimeout(() => this._onMoved(win, ov), MOVE_SETTLE_MS);
    });
    // Windows 右键完整条（拖动区）弹的是系统窗口菜单：拦下，改弹我们的「隐藏 / 断开」菜单（见 overlay-logic.onSystemContextMenu）
    win.on('system-context-menu', (e) => L.onSystemContextMenu(win, e));
    // 有会话时不让关：完整条被点过会拿到焦点，Alt+F4 / Cmd+W 会把它关掉，远控提示就没了。
    // 我们自己关用 destroy()（不触发 close），程序退出时放行
    win.on('close', (e) => {
      if (!appQuitting && this.win === win && this.ov) {
        e.preventDefault();
        this.opts.log('悬浮条：拦下关闭窗口（会话还在）');
      }
    });
    // Windows 关机 / 注销时不触发 before-quit：放行关闭，不挡系统
    win.on('session-end', () => { appQuitting = true; });
    win.on('closed', () => {
      this.opts.onWindow(null, wcId);
      if (this.win === win) {
        this.win = null;
        this._stop();
        // 还有会话却没了窗口（渲染进程崩溃之类）：重新建，完整显示 3 秒
        if (!appQuitting) {
          setImmediate(() => {
            if (this.win || appQuitting) return;
            const left = this.opts.getSessions();
            if (left.length) {
              this.opts.log('悬浮条窗口意外关闭，重新显示');
              this._create(left);
            }
          });
        }
      }
    });
    ov.poll = setInterval(() => this._tick(win, ov), POLL_MS);
    win.loadFile(this.opts.htmlFile);
  }

  _destroy() {
    const win = this.win;
    if (win && !win.isDestroyed()) {
      // mac：setVisibleOnAllWorkspaces(visibleOnFullScreen) 会把进程切成 UIElement（隐藏 Dock 和菜单栏），
      // 销毁前设回去，Electron 会恢复 Dock 图标和应用菜单
      if (process.platform === 'darwin') {
        try { win.setVisibleOnAllWorkspaces(false); } catch (_) { /* ignore */ }
        try { if (app.dock && !app.dock.isVisible()) Promise.resolve(app.dock.show()).catch(() => {}); } catch (_) { /* ignore */ }
      }
      win.destroy();
    }
    const had = !!this.ov;
    this._stop();
    this.win = null;
    if (had) this.opts.onChange();
  }

  _stop() {
    const ov = this.ov;
    if (!ov) return;
    clearInterval(ov.poll);
    clearTimeout(ov.moveTimer);
    clearTimeout(ov.readyTimer);
    this.ov = null;
  }

  _workArea(ov) {
    try {
      return screen.getDisplayNearestPoint({ x: Math.round(ov.anchor.cx), y: Math.round(ov.anchor.y) }).workArea;
    } catch (_) {
      return screen.getPrimaryDisplay().workArea;
    }
  }

  _bounds(ov, expanded) {
    const wa = this._workArea(ov);
    if (expanded) return L.boundsFor(ov.anchor, wa, L.fullWidth(ov.measured, wa), L.FULL_H);
    return L.boundsFor(ov.anchor, wa, L.miniWidth(ov.count), L.MINI_H);
  }

  /** 把形态应用到窗口：显示隐藏、大小位置、不透明度、点击穿透。remeasure：展开前重新量完整条宽度 */
  async _apply(ov, remeasure) {
    const win = this.win;
    if (!win || win.isDestroyed() || this.ov !== ov) return;
    ov.busy = true;
    try {
      if (L.view(ov.st).expanded) {
        // 排版（按钮放哪边、有没有「隐藏」按钮）先告诉渲染进程，再量宽度
        const layout = { align: L.expandAlign(ov.anchor, this._workArea(ov)), canHide: this._canHide() };
        const changed = !ov.layout || ov.layout.align !== layout.align || ov.layout.canHide !== layout.canHide;
        if (changed || remeasure || !ov.measured) {
          const w = await Promise.race([
            win.webContents.executeJavaScript(`window.__ppOverlayPrepare ? window.__ppOverlayPrepare(${JSON.stringify(layout)}) : 0`, false),
            new Promise((r) => setTimeout(() => r(0), 500)),
          ]).catch(() => 0);
          if (Number(w) > 0) {
            ov.measured = Number(w);
            ov.layout = layout;
          }
        }
      }
      if (win.isDestroyed() || this.ov !== ov) return;
      const v = L.view(ov.st); // 量宽度期间形态可能又变了
      const prev = ov.shown;
      if (!v.visible) {
        if (win.isVisible()) win.hide();
      } else {
        const b = this._bounds(ov, v.expanded);
        const l = ov.lastSet;
        if (!l || b.x !== l.x || b.y !== l.y || b.width !== l.width || b.height !== l.height || !win.isVisible()) {
          ov.lastSet = b;
          win.setBounds(b);
          // 个别平台上不可调整大小的窗口 setBounds 改不了尺寸：临时放开再改一次
          const got = win.getBounds();
          if (got.width !== b.width || got.height !== b.height) {
            try {
              win.setResizable(true);
              win.setBounds(b);
            } finally {
              win.setResizable(false);
            }
          }
        }
        if (prev.clickThrough !== v.clickThrough) win.setIgnoreMouseEvents(v.clickThrough);
        if (prev.opacity !== v.opacity) win.setOpacity(v.opacity);
        if (ov.ready && !win.isVisible()) win.showInactive();
      }
      ov.shown = { visible: v.visible, opacity: v.opacity, clickThrough: v.clickThrough };
      if (prev.visible !== v.visible) this.opts.onChange();
      // 刚隐藏（显示过之后）：托盘 / 菜单栏发系统通知，告诉本机用户 PP远程 仍在被控、去哪里找
      if (prev.visible && !v.visible && ov.st.mode === 'hidden' && this.opts.onHidden) {
        try { this.opts.onHidden(ov.hideWhy); } catch (_) { /* ignore */ }
      }
    } catch (e) {
      this.opts.log('悬浮条调整失败', e && e.message);
    } finally {
      ov.busy = false;
    }
  }

  /** 每 120ms：按鼠标位置推进形态（停留展开、离开缩回、3 秒介绍结束） */
  _tick(win, ov) {
    if (this.ov !== ov || win.isDestroyed() || ov.busy) return;
    let inside = false;
    if (win.isVisible()) {
      let p;
      try {
        p = screen.getCursorScreenPoint();
      } catch (_) {
        return;
      }
      inside = L.rectContains(win.getBounds(), p);
    }
    const before = ov.st;
    ov.st = L.tick(ov.st, Date.now(), inside);
    if (ov.st === before) return;
    const a = L.view(before);
    const b = L.view(ov.st);
    if (a.visible !== b.visible || a.expanded !== b.expanded || a.opacity !== b.opacity || a.clickThrough !== b.clickThrough) {
      this._apply(ov, b.expanded && !a.expanded);
    }
  }

  /** 用户拖动停下后：记下新位置（贴边）并存到配置，下次会话沿用 */
  _onMoved(win, ov) {
    if (this.ov !== ov || win.isDestroyed()) return;
    const b = win.getBounds();
    const last = ov.lastSet;
    // 我们自己 setBounds 引起的（Windows 分数缩放下差 1px 也算，否则会当成用户拖动写进配置，还可能来回挪）
    if (last && Math.abs(b.x - last.x) <= MOVE_TOLERANCE_PX && Math.abs(b.y - last.y) <= MOVE_TOLERANCE_PX) return;
    let display;
    try {
      display = screen.getDisplayMatching(b);
    } catch (_) {
      return;
    }
    const anchor = L.anchorFromBounds(b, display.workArea, L.view(ov.st).expanded);
    const moved = !L.sameAnchor(anchor, ov.anchor);
    ov.anchor = anchor;
    const nb = this._bounds(ov, L.view(ov.st).expanded);
    ov.lastSet = nb;
    if (nb.x !== b.x || nb.y !== b.y || nb.width !== b.width || nb.height !== b.height) win.setBounds(nb);
    // 展开方向可能变了（拖到了屏幕另一侧）：按新方向重新排版
    if (L.view(ov.st).expanded) this._apply(ov);
    if (!moved) return; // 位置没变不写配置
    try {
      this.opts.store.set({ overlayPos: L.toSaved(ov.anchor, display.bounds) });
    } catch (e) {
      this.opts.log('保存悬浮条位置失败', e && e.message);
    }
  }
}

module.exports = { HostOverlay, POLL_MS };
