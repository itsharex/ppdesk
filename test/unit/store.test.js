'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store, genTempCode, CODE_CHARS } = require('../../src/main/store');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ppdesk-store-'));
}
const quiet = { log: () => {} };

test('临时码：8 位，只含规定字符集（无 0/O/1/I）', () => {
  assert.equal(CODE_CHARS, 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789');
  const seen = new Set();
  for (let i = 0; i < 2000; i++) {
    const c = genTempCode();
    assert.equal(c.length, 8);
    for (const ch of c) {
      assert.ok(CODE_CHARS.includes(ch), `非法字符 ${ch}`);
      seen.add(ch);
    }
  }
  // 2000*8 次抽样应覆盖全部 32 个字符
  assert.equal(seen.size, CODE_CHARS.length);
});

test('默认值与 SPEC 一致', () => {
  const s = new Store(tmpDir(), quiet);
  assert.equal(s.get('allowRemote'), false);
  assert.equal(s.get('verifyMode'), 'temp');
  assert.equal(s.get('refreshAfterSession'), true);
  assert.equal(s.get('requireConfirm'), false);
  assert.equal(s.get('launchAtLogin'), false);
  assert.equal(s.get('defaultQuality'), 'balanced');
  assert.equal(s.get('deviceId'), null);
  assert.match(s.get('tempCode'), /^[A-HJ-NP-Z2-9]{8}$/);
  assert.deepEqual(s.getDevices(), []);
});

test('原子写：写 tmp 再 rename，不留临时文件，重新加载数据一致', () => {
  const dir = tmpDir();
  const s = new Store(dir, quiet);
  s.set({ deviceId: '835948575', deviceKey: 'ab'.repeat(32), allowRemote: true, deviceName: '测试机' });
  const files = fs.readdirSync(dir);
  assert.deepEqual(files, ['config.json']);
  const s2 = new Store(dir, quiet);
  assert.equal(s2.get('deviceId'), '835948575');
  assert.equal(s2.get('allowRemote'), true);
  assert.equal(s2.get('deviceName'), '测试机');
  assert.equal(s2.get('tempCode'), s.get('tempCode'));
});

test('原子写：rename 前崩溃（只留下 tmp）不会破坏原文件', () => {
  const dir = tmpDir();
  const s = new Store(dir, quiet);
  s.set({ deviceName: '原名' });
  fs.writeFileSync(path.join(dir, 'config.json.99999.tmp'), '{"deviceName":"半截');
  const s2 = new Store(dir, quiet);
  assert.equal(s2.get('deviceName'), '原名');
});

test('配置文件损坏时回退默认值且不抛错', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'config.json'), '{not json');
  const s = new Store(dir, quiet);
  assert.equal(s.get('verifyMode'), 'temp');
  JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
});

test('非法字段被丢弃', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    deviceId: '012', verifyMode: 'xx', defaultQuality: 'ultra', serverUrl: 'http://a', tempCode: 'abc',
    devices: [{ id: '123456789', name: 'ok' }, { id: 'bad' }, null],
  }));
  const s = new Store(dir, quiet);
  assert.equal(s.get('deviceId'), null);
  assert.equal(s.get('verifyMode'), 'temp');
  assert.equal(s.get('defaultQuality'), 'balanced');
  assert.equal(s.get('serverUrl'), 'wss://desk.prompt2app.dev');
  assert.match(s.get('tempCode'), /^[A-Z2-9]{8}$/);
  assert.equal(s.getDevices().length, 1);
});

test('refreshTempCode 生成新码并持久化', () => {
  const dir = tmpDir();
  const s = new Store(dir, quiet);
  const old = s.get('tempCode');
  let changed = false;
  for (let i = 0; i < 5 && !changed; i++) changed = s.refreshTempCode() !== old;
  assert.ok(changed);
  assert.equal(new Store(dir, quiet).get('tempCode'), s.get('tempCode'));
});

test('固定密码：safeStorage 可用时加密保存', () => {
  const fake = {
    isEncryptionAvailable: () => true,
    encryptString: (t) => Buffer.from('X' + t),
    decryptString: (b) => b.toString().slice(1),
  };
  const dir = tmpDir();
  const s = new Store(dir, { safeStorage: fake, log: () => {} });
  s.setFixedPassword('Secret#1');
  assert.ok(s.hasFixedPassword());
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  assert.match(raw.fixedPassword, /^enc:/);
  assert.ok(!raw.fixedPassword.includes('Secret'));
  assert.equal(new Store(dir, { safeStorage: fake, log: () => {} }).getFixedPassword(), 'Secret#1');
  s.setFixedPassword('');
  assert.ok(!s.hasFixedPassword());
  assert.equal(s.getFixedPassword(), '');
});

test('固定密码：safeStorage 不可用时明文保存并记日志', () => {
  const logs = [];
  const s = new Store(tmpDir(), { safeStorage: { isEncryptionAvailable: () => false }, log: (...a) => logs.push(a.join(' ')) });
  s.setFixedPassword('abcdef');
  assert.equal(s.getFixedPassword(), 'abcdef');
  assert.ok(logs.some((l) => l.includes('明文')));
});

test('历史设备：upsert 更新时间、收藏、备注、删除', () => {
  const s = new Store(tmpDir(), quiet);
  s.upsertDevice({ id: '111111111', name: 'A', platform: 'mac' });
  s.upsertDevice({ id: '222222222', name: 'B', platform: 'win' });
  assert.deepEqual(s.getDevices().map((d) => d.id), ['222222222', '111111111']);
  s.upsertDevice({ id: '111111111', name: 'A2' });
  const d = s.getDevices()[0];
  assert.equal(d.id, '111111111');
  assert.equal(d.name, 'A2');
  assert.equal(d.platform, 'mac');
  assert.ok(s.updateDevice('222222222', { favorite: true, remark: '财务' }));
  assert.equal(s.getDevices().find((x) => x.id === '222222222').remark, '财务');
  s.removeDevice('111111111');
  assert.deepEqual(s.getDevices().map((x) => x.id), ['222222222']);
});

test('历史设备最多 200 条，超出时优先删除非收藏', () => {
  const s = new Store(tmpDir(), quiet);
  s.upsertDevice({ id: '100000000', name: 'fav' });
  s.updateDevice('100000000', { favorite: true, lastConnectedAt: 0 });
  for (let i = 1; i <= 205; i++) s.upsertDevice({ id: String(100000000 + i), name: 'd' + i });
  const list = s.getDevices();
  assert.equal(list.length, 200);
  assert.ok(list.some((x) => x.id === '100000000'), '收藏设备被删除了');
});

test('早期版本保存的默认地址 ws://127.0.0.1:7788 会迁移到新的默认服务器', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ serverUrl: 'ws://127.0.0.1:7788' }));
  assert.equal(new Store(dir, quiet).get('serverUrl'), 'wss://desk.prompt2app.dev');
  const dir2 = tmpDir();
  fs.writeFileSync(path.join(dir2, 'config.json'), JSON.stringify({ serverUrl: 'wss://my.example.com' }));
  assert.equal(new Store(dir2, quiet).get('serverUrl'), 'wss://my.example.com');
});

test('悬浮条设置：默认显示、没有记住的位置；读回时校验位置', () => {
  const dir = tmpDir();
  const s = new Store(dir, quiet);
  assert.equal(s.get('overlayShow'), true);
  assert.equal(s.get('overlayPos'), null);
  const pos = { cx: 30, y: 300, side: 'left', display: { x: 0, y: 0, width: 1440, height: 900 } };
  s.set({ overlayShow: false, overlayPos: pos });
  const s2 = new Store(dir, quiet);
  assert.equal(s2.get('overlayShow'), false);
  assert.deepEqual(s2.get('overlayPos'), pos);
  // 配置被改坏：不合法的值回到默认
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  raw.overlayShow = 'no';
  raw.overlayPos = { cx: 'x', y: 1, side: 'left', display: pos.display };
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(raw));
  const s3 = new Store(dir, quiet);
  assert.equal(s3.get('overlayShow'), true);
  assert.equal(s3.get('overlayPos'), null);
});

// 假 safeStorage：可逆编码，带前缀以确认存的不是明文
function fakeSafeStorage({ available = true, backend = 'keychain' } = {}) {
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => backend,
    encryptString: (s) => Buffer.from('X' + Buffer.from(s, 'utf8').toString('hex')),
    decryptString: (b) => {
      const t = b.toString();
      if (t[0] !== 'X') throw new Error('bad');
      return Buffer.from(t.slice(1), 'hex').toString('utf8');
    },
  };
}

test('记住密码：safeStorage 加密存在历史设备里，不落明文；可清除；删除设备一并删除', () => {
  const dir = tmpDir();
  const s = new Store(dir, { ...quiet, safeStorage: fakeSafeStorage() });
  assert.equal(s.setDevicePassword('123456789', 'Secret-Pw1'), false, '不在历史里不存');
  s.upsertDevice({ id: '123456789', name: 'pc', platform: 'win' });
  assert.equal(s.canSavePasswords(), true);
  assert.equal(s.setDevicePassword('123456789', 'Secret-Pw1'), true);
  assert.equal(s.hasDevicePassword('123456789'), true);
  assert.equal(s.getDevicePassword('123456789'), 'Secret-Pw1');
  const raw = fs.readFileSync(path.join(dir, 'config.json'), 'utf8');
  assert.ok(!raw.includes('Secret-Pw1'), '配置文件里没有明文');
  assert.match(JSON.parse(raw).devices[0].savedPw, /^enc:/);
  // 重新加载仍在；再次连接（upsert）不丢
  const s2 = new Store(dir, { ...quiet, safeStorage: fakeSafeStorage() });
  s2.upsertDevice({ id: '123456789', name: 'pc2' });
  assert.equal(s2.getDevicePassword('123456789'), 'Secret-Pw1');
  assert.equal(s2.clearDevicePassword('123456789'), true);
  assert.equal(s2.hasDevicePassword('123456789'), false);
  assert.equal(s2.getDevicePassword('123456789'), '');
  assert.equal(s2.clearDevicePassword('123456789'), false);
  s2.setDevicePassword('123456789', 'again');
  s2.removeDevice('123456789');
  assert.equal(s2.hasDevicePassword('123456789'), false);
});

test('记住密码：加密不可用（含 Linux basic_text）就不存；配置里非 enc: 的值丢弃；解密失败清除', () => {
  for (const ss of [null, fakeSafeStorage({ available: false }), fakeSafeStorage({ backend: 'basic_text' })]) {
    const s = new Store(tmpDir(), { ...quiet, safeStorage: ss });
    s.upsertDevice({ id: '123456789', name: 'pc' });
    assert.equal(s.canSavePasswords(), false);
    assert.equal(s.setDevicePassword('123456789', 'pw123456'), false);
    assert.equal(s.hasDevicePassword('123456789'), false);
  }
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ devices: [
    { id: '111111111', name: 'a', savedPw: 'plain:cHc=' },
    { id: '222222222', name: 'b', savedPw: 'enc:' + Buffer.from('garbage').toString('base64') },
  ] }));
  const s = new Store(dir, { ...quiet, safeStorage: fakeSafeStorage() });
  assert.equal(s.hasDevicePassword('111111111'), false, '明文形式不认');
  assert.equal(s.hasDevicePassword('222222222'), true);
  assert.equal(s.getDevicePassword('222222222'), '', '解密失败');
  assert.equal(s.hasDevicePassword('222222222'), false, '解密失败顺带清除');
});
