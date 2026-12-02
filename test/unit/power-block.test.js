'use strict';
// 被控期间阻止系统睡眠
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPowerBlock } = require('../../src/main/power-block');

function fakePsb() {
  const started = new Map();
  let next = 1;
  return {
    calls: [],
    start(type) { const id = next++; started.set(id, type); this.calls.push(['start', type, id]); return id; },
    stop(id) { started.delete(id); this.calls.push(['stop', id]); },
    isStarted(id) { return started.has(id); },
    count() { return started.size; },
  };
}

test('有被控会话时阻止熄屏，全部结束后恢复；重复调用不重复 start/stop', () => {
  const psb = fakePsb();
  const pb = createPowerBlock(psb);
  pb.update(false);
  assert.equal(psb.calls.length, 0);
  pb.update(true);
  pb.update(true);
  assert.equal(pb.active, true);
  assert.deepEqual(psb.calls, [['start', 'prevent-display-sleep', 1]]);
  assert.equal(psb.count(), 1);
  pb.update(false);
  pb.update(false);
  assert.equal(pb.active, false);
  assert.equal(psb.count(), 0);
  assert.deepEqual(psb.calls[1], ['stop', 1]);
  assert.equal(psb.calls.length, 2);
  pb.update(true);
  assert.equal(psb.count(), 1);
  assert.equal(pb.active, true);
});

test('start 抛错时不崩溃，下次还会重试', () => {
  let fail = true;
  const psb = fakePsb();
  const orig = psb.start.bind(psb);
  psb.start = (t) => { if (fail) throw new Error('boom'); return orig(t); };
  const logs = [];
  const pb = createPowerBlock(psb, (...a) => logs.push(a.join(' ')));
  pb.update(true);
  assert.equal(pb.active, false);
  assert.ok(logs.some((l) => l.includes('失败')));
  fail = false;
  pb.update(true);
  assert.equal(pb.active, true);
});
