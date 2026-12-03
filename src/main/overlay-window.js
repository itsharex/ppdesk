'use strict';
// 被控端悬浮条窗口：按 overlay-logic.js 算出的形态 / 位置创建、缩放、显示隐藏透明置顶窗口。
// 小标签真的把窗口缩小（不靠透明遮挡），而且鼠标点击穿透，不挡本机操作；
// 完整条可拖动，拖动后的位置存到配置 overlayPos，下次会话沿用。
const path = require('path');
const { app, BrowserWindow, screen } = require('electron');
const L = require('./overlay-logic');

const POLL_MS = 120; // 轮询鼠标位置（小标签点击穿透、窗口小且透明，靠渲染进程 hover 不可靠）
const MOVE_SETTLE_MS = 400; // 拖动停下这么久才算拖完（mac 的 moved 在拖动中会连续触发）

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

  /** 「隐藏」：本次远控期间不显示（托盘 / 菜单栏仍提示「远控中」） */
  hide() {
    const ov = this.ov;
    if (!ov) return;
    ov.st = L.hide(ov.st);
    this._apply(ov);
  }

  /** 托盘「显示提示条」 */
  show() {
    const ov = this.ov;
    if (!ov) return;
    ov.st = L.show(ov.st, Date.now());
    this._apply(ov, true);
  }

  /** 设置「被远程控制时显示顶部提示条」改了：会话进行中立即生效 */
  applySetting(showSetting) {
    const ov = this.ov;
    if (!ov) return;
    ov.st = L.applySetting(ov.st, !!showSetting);
    this._apply(ov);
  }

  // ---------------------------------------------------------------- 内部

  _create(list) {
    const { store } = this.opts;
    let anchor;
    try {
      anchor = L.restoreAnchor(store.get('overlayPos'), screen.getAllDisplays(), screen.getPrimaryDisplay()).anchor;
    } catch (_) {
      anchor = L.defaultAnchor(screen.getPrimaryDisplay().workArea);
    }
    const ov = {
      st: L.initialState(Date.now(), { show: store.get('overlayShow') !== false }),
      count: list.length,
      measured: 0,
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
    win.once('ready-to-show', () => {
      if (win.isDestroyed() || this.ov !== ov) return;
      ov.ready = true;
      // 「完整显示 3 秒」从用户真正看到时算起
      if (ov.st.mode === 'intro') ov.st = L.onNewSession(ov.st, Date.now());
      this._apply(ov);
    });
    win.webContents.on('did-finish-load', () => {
      if (win.isDestroyed()) return;
      win.webContents.send('overlay:sessions', this.opts.getSessions());
      // 按实际内容量一次完整条宽度
      setTimeout(() => this._apply(ov, true), 60);
    });
    win.on('move', () => {
      if (this.ov !== ov) return;
      clearTimeout(ov.moveTimer);
      ov.moveTimer = setTimeout(() => this._onMoved(win, ov), MOVE_SETTLE_MS);
    });
    win.on('closed', () => {
      this.opts.onWindow(null, wcId);
      if (this.win === win) {
        this.win = null;
        this._stop();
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
      if (L.view(ov.st).expanded && (remeasure || !ov.measured)) {
        const w = await Promise.race([
          win.webContents.executeJavaScript('window.__ppOverlayMeasure ? window.__ppOverlayMeasure() : 0', false),
          new Promise((r) => setTimeout(() => r(0), 500)),
        ]).catch(() => 0);
        if (Number(w) > 0) ov.measured = Number(w);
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
    if (last && b.x === last.x && b.y === last.y) return; // 我们自己 setBounds 引起的
    let display;
    try {
      display = screen.getDisplayMatching(b);
    } catch (_) {
      return;
    }
    ov.anchor = L.anchorFromBounds(b, display.workArea, L.view(ov.st).expanded);
    const nb = this._bounds(ov, L.view(ov.st).expanded);
    ov.lastSet = nb;
    if (nb.x !== b.x || nb.y !== b.y || nb.width !== b.width || nb.height !== b.height) win.setBounds(nb);
    try {
      this.opts.store.set({ overlayPos: L.toSaved(ov.anchor, display.bounds) });
    } catch (e) {
      this.opts.log('保存悬浮条位置失败', e && e.message);
    }
  }
}

module.exports = { HostOverlay, POLL_MS };
