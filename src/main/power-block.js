'use strict';
// 被控期间阻止系统睡眠：有活跃的被控会话时 powerSaveBlocker.start('prevent-display-sleep')，全部结束时 stop。
// 显示器睡眠 / 系统睡眠后抓屏会停帧或黑屏、网络断开，伙伴那边看起来就是「卡住了」。
// psb 传入 electron 的 powerSaveBlocker（单元测试传假对象）。

function createPowerBlock(psb, log) {
  let id = null;
  const say = typeof log === 'function' ? log : () => {};
  return {
    /** active：当前是否有活跃的被控会话 */
    update(active) {
      if (active && id === null) {
        try {
          id = psb.start('prevent-display-sleep');
          say('[power] 正在被远程控制，阻止系统睡眠和熄屏', id);
        } catch (e) {
          say('[power] 阻止睡眠失败', e && e.message);
        }
      } else if (!active && id !== null) {
        const old = id;
        id = null;
        try {
          if (psb.isStarted(old)) psb.stop(old);
          say('[power] 被控会话已全部结束，恢复系统睡眠', old);
        } catch (e) {
          say('[power] 恢复系统睡眠失败', e && e.message);
        }
      }
    },
    get active() {
      return id !== null;
    },
  };
}

module.exports = { createPowerBlock };
