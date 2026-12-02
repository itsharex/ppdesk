'use strict';
// 被控端分辨率：列表过滤 / 去重、挑具体模式、匹配本地窗口、编码缩放、PowerShell 输出解析、恢复文件、修改与恢复流程
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Res = require('../../src/main/resolution');
const R = require('../../src/renderer/common/rtc-common');

const sizes = (list) => list.map((m) => m.w + 'x' + m.h + (m.current ? '*' : '') + (m.native ? 'N' : '')).join(' ');

test('列表：按宽×高去重、面积降序、只留相近刷新率与宽≥1024，标出当前与推荐（最大一档）', () => {
  const raw = [
    { w: 1280, h: 720, hz: 60, bpp: 32 }, { w: 2560, h: 1440, hz: 60, bpp: 32 }, { w: 2560, h: 1440, hz: 144, bpp: 32 },
    { w: 1920, h: 1080, hz: 59, bpp: 32 }, { w: 1920, h: 1080, hz: 60, bpp: 32 }, { w: 1600, h: 900, hz: 144, bpp: 32 },
    { w: 800, h: 600, hz: 60, bpp: 32 }, { w: 1024, h: 768, hz: 60, bpp: 32 }, { w: 1680, h: 1050, hz: 60, bpp: 16 },
  ];
  const list = Res.filterModes(raw, { w: 1920, h: 1080, hz: 60, bpp: 32 });
  assert.equal(sizes(list), '2560x1440N 1920x1080* 1280x720 1024x768');
});

test('列表：当前分辨率总会列出（即使宽 <1024 或刷新率不同）；系统标了推荐就用系统的', () => {
  const list = Res.filterModes([
    { w: 3456, h: 2234, pw: 3456, hz: 120 }, { w: 1728, h: 1117, pw: 3456, hz: 120, native: true }, { w: 1280, h: 800, pw: 2560, hz: 120 },
  ], { w: 960, h: 600, hz: 0 });
  assert.equal(sizes(list), '3456x2234 1728x1117N 1280x800 960x600*');
});

test('挑具体模式：同为 HiDPI 优先，其次刷新率接近当前', () => {
  const raw = [
    { w: 1280, h: 800, pw: 1280, hz: 120 }, { w: 1280, h: 800, pw: 2560, hz: 60 }, { w: 1280, h: 800, pw: 2560, hz: 120 },
  ];
  assert.deepEqual(Res.pickVariant(raw, 1280, 800, { w: 1728, h: 1117, pw: 3456, hz: 120 }), { w: 1280, h: 800, pw: 2560, hz: 120 });
  assert.deepEqual(Res.pickVariant(raw, 1280, 800, { w: 1920, h: 1200, pw: 1920, hz: 60 }), { w: 1280, h: 800, pw: 1280, hz: 120 });
  assert.equal(Res.pickVariant(raw, 1024, 768, {}), null);
  // Windows：同色深、刷新率接近
  const win = [{ w: 1920, h: 1080, hz: 30, bpp: 32 }, { w: 1920, h: 1080, hz: 60, bpp: 16 }, { w: 1920, h: 1080, hz: 59, bpp: 32 }];
  assert.deepEqual(Res.pickVariant(win, 1920, 1080, { w: 2560, h: 1440, hz: 60, bpp: 32 }), { w: 1920, h: 1080, hz: 59, bpp: 32 });
});

test('匹配本地窗口：不超过窗口、宽高比最接近，比例相同取大的；放不下返回 null', () => {
  const modes = [{ w: 2560, h: 1440 }, { w: 1920, h: 1200 }, { w: 1920, h: 1080 }, { w: 1680, h: 1050 }, { w: 1600, h: 900 }, { w: 1280, h: 1024 }, { w: 1280, h: 720 }];
  assert.deepEqual(R.pickMatch(modes, 1728, 1000), { w: 1600, h: 900 });   // 16:9 左右的窗口
  assert.deepEqual(R.pickMatch(modes, 1800, 1150), { w: 1680, h: 1050 });  // 16:10
  assert.deepEqual(R.pickMatch(modes, 1920, 1200), { w: 1920, h: 1200 });
  assert.deepEqual(R.pickMatch(modes, 1300, 1100), { w: 1280, h: 1024 });  // 接近 5:4
  assert.equal(R.pickMatch(modes, 1000, 700), null);
  assert.equal(R.pickMatch([], 1000, 700), null);
});

test('编码缩放：自动跟随画质档宽度，原画不缩，1080p / 720p 放进框里（竖屏按长边）', () => {
  assert.equal(R.encodeScale(2560, 1440, 'balanced', 'auto'), 2560 / 1920);
  assert.equal(R.encodeScale(2560, 1440, 'hd', 'auto'), 1);
  assert.equal(R.encodeScale(2560, 1440, 'smooth', 'auto'), 2);
  assert.equal(R.encodeScale(2560, 1440, 'smooth', 'orig'), 1);
  assert.equal(R.encodeScale(2560, 1440, 'smooth', '1080'), 2560 / 1920);
  assert.equal(R.encodeScale(2560, 1440, 'hd', '720'), 2);
  assert.equal(R.encodeScale(1280, 720, 'balanced', '1080'), 1);
  assert.equal(R.encodeScale(3440, 1440, 'balanced', '1080'), 3440 / 1920);
  assert.equal(R.encodeScale(1440, 2560, 'balanced', '720'), 2);
  assert.equal(R.encodeScale(0, 0, 'balanced', '720'), 1);
});

test('解析 PowerShell 输出：设备、当前模式、模式列表、结果码与错误', () => {
  const out = '﻿DEV|\\\\.\\DISPLAY1|1|0|0|2560|1440|60|32|0\r\n' +
    'MODE|\\\\.\\DISPLAY1|2560|1440|60|32\r\nMODE|\\\\.\\DISPLAY1|1920|1080|60|32\r\n' +
    'DEV|\\\\.\\DISPLAY2|0|2560|0|1920|1080|75|32|0\r\nMODE|\\\\.\\DISPLAY2|1920|1080|75|32\r\n' +
    'MODE|\\\\.\\DISPLAY9|1|1|1|1\r\nRESULT|-2\r\n\r\n';
  const r = Res.parseWinOutput(out);
  assert.equal(r.devices.length, 2);
  assert.deepEqual(r.devices[0], {
    name: '\\\\.\\DISPLAY1', primary: true, x: 0, y: 0, orientation: 0,
    current: { w: 2560, h: 1440, hz: 60, bpp: 32 },
    modes: [{ w: 2560, h: 1440, hz: 60, bpp: 32 }, { w: 1920, h: 1080, hz: 60, bpp: 32 }],
  });
  assert.equal(r.devices[1].x, 2560);
  assert.equal(r.result, -2);
  assert.equal(r.error, '');
  assert.equal(Res.parseWinOutput('ERR|Add-Type failed').error, 'Add-Type failed');
  assert.equal(Res.winResultText(-2), '显示器不支持这个分辨率');
});

test('Electron 显示器对应 Windows 设备：按物理位置，其次主显示器，只有一个就是它', () => {
  const devs = Res.parseWinOutput('DEV|\\\\.\\DISPLAY1|1|0|0|2560|1440|60|32|0\nDEV|\\\\.\\DISPLAY2|0|2560|0|1920|1080|60|32|0\n').devices;
  assert.equal(Res.matchDevice({ x: 2560, y: 0, w: 1920, h: 1080 }, devs).name, '\\\\.\\DISPLAY2');
  assert.equal(Res.matchDevice({ x: 1, y: 0, w: 2560, h: 1440, primary: true }, devs).name, '\\\\.\\DISPLAY1');
  assert.equal(Res.matchDevice({ x: 999, y: 999, w: 1, h: 1, primary: true }, devs).name, '\\\\.\\DISPLAY1');
  assert.equal(Res.matchDevice({ x: 999, y: 999, w: 1, h: 1 }, devs), null);
  assert.equal(Res.matchDevice({ x: 5, y: 5, w: 1, h: 1 }, devs.slice(1)).name, '\\\\.\\DISPLAY2');
});

function tmpFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ppdesk-res-')), Res.RESTORE_FILE);
}

test('恢复文件：写入 / 读取 / 删除，最后一项删除后文件消失；损坏的文件当作空', () => {
  const file = tmpFile();
  const s = Res.createRestoreStore(file);
  assert.equal(s.count(), 0);
  s.put('A', { device: 'A', mode: { w: 1, h: 2 } });
  s.put('B', { device: 'B', mode: { w: 3, h: 4 } });
  assert.equal(Res.createRestoreStore(file).get('B').mode.w, 3);
  s.remove('A');
  assert.equal(s.count(), 1);
  s.remove('B');
  assert.equal(fs.existsSync(file), false);
  fs.writeFileSync(file, '{坏了');
  assert.equal(s.count(), 0);
});

function fakeProvider(init) {
  const p = {
    platform: 'mock',
    cur: Object.assign({ hz: 60 }, init || { w: 2560, h: 1440 }),
    calls: [],
    failNext: false,
    supportReason: null,
    support: async () => (p.supportReason ? { ok: false, reason: p.supportReason } : { ok: true }),
    resolveDevice: async (id) => (id === 'd1' ? 'DEV1' : null),
    query: async () => ({ current: Object.assign({}, p.cur), modes: [{ w: 2560, h: 1440, hz: 60 }, { w: 1920, h: 1080, hz: 60 }, { w: 1280, h: 720, hz: 60 }] }),
    apply: async (dev, m, o) => {
      p.calls.push((o && o.restore ? 'restore ' : 'set ') + m.w + 'x' + m.h);
      if (p.failNext) { p.failNext = false; return { ok: false, code: -1 }; }
      p.cur = { w: m.w, h: m.h, hz: 60 };
      return { ok: true };
    },
  };
  return p;
}

test('修改：先把原分辨率落盘再改；两个会话都改过时，最后一个结束才恢复，恢复后删掉记录', async () => {
  const file = tmpFile();
  const prov = fakeProvider();
  let changed = 0;
  const m = Res.createResolutionManager({ provider: prov, store: Res.createRestoreStore(file), onChanged: () => changed++ });
  const l = await m.list('d1');
  assert.equal(l.supported, true);
  assert.deepEqual(l.current, { w: 2560, h: 1440 });
  assert.equal(l.original, null);
  assert.equal((await m.set('s1', 'd1', 1920, 1080)).ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).entries.DEV1.mode, { w: 2560, h: 1440, hz: 60 });
  assert.deepEqual((await m.list('d1')).original, { w: 2560, h: 1440 });
  assert.equal((await m.set('s2', 'd1', 1280, 720)).ok, true);
  assert.equal(m.pending(), true);
  await m.release('s1');
  assert.deepEqual(prov.calls, ['set 1920x1080', 'set 1280x720']);
  await m.release('s2');
  assert.deepEqual(prov.calls, ['set 1920x1080', 'set 1280x720', 'restore 2560x1440']);
  assert.equal(fs.existsSync(file), false);
  assert.equal(m.pending(), false);
  assert.equal(changed, 3);
});

test('修改失败不留恢复记录；不在列表里的分辨率拒绝；RDP / 找不到显示器时不支持', async () => {
  const file = tmpFile();
  const prov = fakeProvider();
  const m = Res.createResolutionManager({ provider: prov, store: Res.createRestoreStore(file) });
  prov.failNext = true;
  const r = await m.set('s1', 'd1', 1920, 1080);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'failed');
  assert.equal(fs.existsSync(file), false);
  assert.equal((await m.set('s1', 'd1', 1000, 700)).reason, 'bad-mode');
  assert.equal((await m.list('nope')).reason, 'no-device');
  prov.supportReason = 'rdp';
  assert.deepEqual(await m.list('d1'), { supported: false, reason: 'rdp' });
  assert.equal((await m.set('s1', 'd1', 1920, 1080)).reason, 'rdp');
  assert.deepEqual(prov.calls, ['set 1920x1080']);
});

test('启动时恢复上次残留；已是原分辨率就只删记录不再切换；控制端可要求立即恢复', async () => {
  const file = tmpFile();
  const store = Res.createRestoreStore(file);
  store.put('DEV1', { device: 'DEV1', platform: 'mock', mode: { w: 2560, h: 1440, hz: 60 } });
  const prov = fakeProvider({ w: 1280, h: 720 });
  const m = Res.createResolutionManager({ provider: prov, store });
  assert.equal(m.pending(), true);
  await m.restoreAll('启动');
  assert.deepEqual(prov.calls, ['restore 2560x1440']);
  assert.equal(fs.existsSync(file), false);

  store.put('DEV1', { device: 'DEV1', platform: 'mock', mode: { w: 2560, h: 1440, hz: 60 } });
  await m.restoreAll('重启后系统已还原');
  assert.deepEqual(prov.calls, ['restore 2560x1440']);
  assert.equal(fs.existsSync(file), false);

  await m.set('s1', 'd1', 1920, 1080);
  await m.reset('d1');
  assert.deepEqual(prov.calls.slice(1), ['set 1920x1080', 'restore 2560x1440']);
  await m.release('s1');
  assert.equal(prov.calls.length, 3, '已恢复过，会话结束不再重复恢复');
});

test('恢复失败保留记录，下次再试', async () => {
  const file = tmpFile();
  const prov = fakeProvider();
  const m = Res.createResolutionManager({ provider: prov, store: Res.createRestoreStore(file) });
  await m.set('s1', 'd1', 1920, 1080);
  prov.failNext = true;
  await m.release('s1');
  assert.equal(fs.existsSync(file), true);
  await m.restoreAll();
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(prov.cur, { w: 2560, h: 1440, hz: 60 });
});

test('安全：控制端只能改到列表里的档（原始模式里有、但被过滤掉的 800×600 / 低色深 / 异常刷新率一律拒绝）', async () => {
  const file = tmpFile();
  const prov = fakeProvider();
  prov.query = async () => ({
    current: Object.assign({ bpp: 32 }, prov.cur),
    modes: [
      { w: 2560, h: 1440, hz: 60, bpp: 32 }, { w: 1920, h: 1080, hz: 60, bpp: 32 },
      { w: 800, h: 600, hz: 60, bpp: 32 }, { w: 1680, h: 1050, hz: 60, bpp: 16 }, { w: 1600, h: 900, hz: 24, bpp: 32 },
      { w: 1280, h: 720, hz: 60, bpp: 8 }, { w: 1280, h: 720, hz: 60, bpp: 32 },
    ],
  });
  const m = Res.createResolutionManager({ provider: prov, store: Res.createRestoreStore(file) });
  assert.equal(sizes((await m.list('d1')).modes), '2560x1440*N 1920x1080 1280x720');
  for (const [w, h] of [[800, 600], [1680, 1050], [1600, 900]]) {
    assert.equal((await m.set('s1', 'd1', w, h)).reason, 'bad-mode', w + 'x' + h);
  }
  assert.deepEqual(prov.calls, []);
  assert.equal(fs.existsSync(file), false);
  // 同宽×高有低色深变体时只会选列表条件内的（32 位）
  let applied = null;
  const apply0 = prov.apply;
  prov.apply = async (dev, mode, o) => { applied = mode; return apply0(dev, mode, o); };
  assert.equal((await m.set('s1', 'd1', 1280, 720)).ok, true);
  assert.equal(applied.bpp, 32);
});

test('稳健：反复读列表时同一显示器最多一个在跑 + 一个在排队，不会让恢复排在一长串读取后面', async () => {
  const prov = fakeProvider();
  let queries = 0;
  const q0 = prov.query;
  prov.query = async (d) => { queries++; await new Promise((r) => setTimeout(r, 20)); return q0(d); };
  const m = Res.createResolutionManager({ provider: prov, store: Res.createRestoreStore(tmpFile()) });
  const ps = [];
  for (let i = 0; i < 50; i++) ps.push(m.list('d1'));
  const all = await Promise.all(ps);
  assert.ok(all.every((r) => r.supported));
  assert.ok(queries <= 2, '实际读取 ' + queries + ' 次');
});

test('稳健：恢复记录损坏（mode 缺失）时删掉该项，不会一直卡在待恢复', async () => {
  const file = tmpFile();
  const store = Res.createRestoreStore(file);
  store.put('DEV1', { device: 'DEV1', platform: 'mock' });
  const prov = fakeProvider();
  const m = Res.createResolutionManager({ provider: prov, store });
  await m.restoreAll('启动');
  assert.deepEqual(prov.calls, []);
  assert.equal(m.pending(), false);
  assert.equal(fs.existsSync(file), false);
});

test('稳健：修改「失败」（如 PowerShell 超时被杀）但系统其实已切换时，保留恢复记录，会话结束照常恢复', async () => {
  const file = tmpFile();
  const prov = fakeProvider();
  prov.apply = async (dev, m, o) => {
    prov.calls.push((o && o.restore ? 'restore ' : 'set ') + m.w + 'x' + m.h);
    prov.cur = { w: m.w, h: m.h, hz: 60 };
    if (!(o && o.restore)) throw new Error('超时');
    return { ok: true };
  };
  const m = Res.createResolutionManager({ provider: prov, store: Res.createRestoreStore(file) });
  const r = await m.set('s1', 'd1', 1920, 1080);
  assert.equal(r.ok, false);
  assert.equal(fs.existsSync(file), true, '已切换就不能删恢复记录');
  await m.release('s1');
  assert.deepEqual(prov.calls, ['set 1920x1080', 'restore 2560x1440']);
  assert.equal(fs.existsSync(file), false);
});
