'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../../src/main/permissions');

const viewer = { role: 'viewer', page: 'viewer' };
const host = { role: 'host', page: 'host' };

test('权限检查：控制端只放行「视频」检查（让 Chromium 收集所有网卡的 ICE 候选，代理 TUN 开着也能局域网直连）', () => {
  assert.equal(P.allowCheck('media', { ...viewer, mediaType: 'video' }), true);
  assert.equal(P.allowCheck('media', { ...viewer, mediaType: 'audio' }), false, '麦克风不放行');
  assert.equal(P.allowCheck('media', { ...viewer }), false, '不知道类型不放行');
  assert.equal(P.allowCheck('display-capture', { ...viewer, mediaType: 'video' }), false);
  // 角色和页面都要对上
  assert.equal(P.allowCheck('media', { role: 'viewer', page: 'app', mediaType: 'video' }), false);
  assert.equal(P.allowCheck('media', { role: null, page: 'viewer', mediaType: 'video' }), false);
  assert.equal(P.allowCheck('media', { role: 'host', page: 'viewer', mediaType: 'video' }), false);
  assert.equal(P.allowCheck('media', { role: null, page: null, mediaType: 'video' }), false, '外部页面');
});

test('权限请求：控制端真正打开摄像头 / 麦克风一律拒绝；被控端只允许视频（抓屏）', () => {
  assert.equal(P.allowRequest('media', { ...viewer, mediaTypes: ['video'] }), false);
  assert.equal(P.allowRequest('media', { ...viewer, mediaTypes: ['audio'] }), false);
  assert.equal(P.allowRequest('media', { ...host, mediaTypes: ['video'] }), true);
  assert.equal(P.allowRequest('media', { ...host, mediaTypes: ['video', 'audio'] }), false);
  assert.equal(P.allowRequest('display-capture', { ...host, mediaTypes: [] }), true);
  assert.equal(P.allowRequest('media', { role: 'host', page: 'viewer', mediaTypes: ['video'] }), false);
  // 被控端检查同请求
  assert.equal(P.allowCheck('media', { ...host, mediaType: 'video' }), true);
  assert.equal(P.allowCheck('media', { ...host, mediaType: 'audio' }), false);
  assert.equal(P.allowCheck('media', { ...host }), true, '没给类型按视频');
});

test('其他权限：全屏只给控制端，剪贴板写只给本应用页面，其余拒绝', () => {
  assert.equal(P.allowRequest('fullscreen', viewer), true);
  assert.equal(P.allowRequest('fullscreen', host), false);
  assert.equal(P.allowCheck('fullscreen', viewer), true);
  assert.equal(P.allowRequest('clipboard-sanitized-write', { role: null, page: 'app' }), true);
  assert.equal(P.allowRequest('clipboard-sanitized-write', { role: null, page: null }), false);
  for (const p of ['notifications', 'geolocation', 'midi', 'clipboard-read', 'openExternal']) {
    assert.equal(P.allowRequest(p, viewer), false, p);
    assert.equal(P.allowCheck(p, host), false, p);
  }
});
