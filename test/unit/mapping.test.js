'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../../src/renderer/common/rtc-common');
const { sanitizeFileName } = require('../../src/main/filename');

const near = (a, b) => Math.abs(a - b) < 1e-9;

test('坐标换算：上下黑边（窗口比画面更扁更高）', () => {
  // 1280x800 的 video 元素显示 1920x1080 画面：缩放 2/3，内容 1280x720，上下各 40px 黑边
  const rect = { left: 0, top: 0, width: 1280, height: 800 };
  const p = R.mapToVideo(640, 400, rect, 1920, 1080);
  assert.ok(near(p.x, 0.5) && near(p.y, 0.5) && p.inside);
  const top = R.mapToVideo(640, 20, rect, 1920, 1080);
  assert.ok(!top.inside, '黑边里不应算作画面内');
  const tl = R.mapToVideo(0, 40, rect, 1920, 1080);
  assert.ok(near(tl.x, 0) && near(tl.y, 0) && tl.inside);
  const br = R.mapToVideo(1280, 760, rect, 1920, 1080);
  assert.ok(near(br.x, 1) && near(br.y, 1) && br.inside);
});

test('坐标换算：左右黑边与元素偏移', () => {
  // 1000x500 的元素（偏移 100,50）显示 4:3 画面 800x600：缩放 5/6，内容 666.67x500，左右黑边各 166.67
  const rect = { left: 100, top: 50, width: 1000, height: 500 };
  const left = R.mapToVideo(100 + 100, 300, rect, 800, 600);
  assert.ok(!left.inside);
  const c = R.mapToVideo(600, 300, rect, 800, 600);
  assert.ok(near(c.x, 0.5) && near(c.y, 0.5));
  const q = R.mapToVideo(100 + 1000 / 6 + 666.6666666666666 / 4, 50 + 125, rect, 800, 600);
  assert.ok(near(q.x, 0.25) && near(q.y, 0.25));
});

test('坐标换算：无视频尺寸时返回 null', () => {
  assert.equal(R.mapToVideo(1, 1, { left: 0, top: 0, width: 100, height: 100 }, 0, 0), null);
  assert.equal(R.mapToVideo(1, 1, { left: 0, top: 0, width: 0, height: 0 }, 100, 100), null);
});

test('formatId 3-3-3 分组', () => {
  assert.equal(R.formatId('835948575'), '835 948 575');
});

test('接收文件名清理：去路径、去非法字符、保留名', () => {
  assert.equal(sanitizeFileName('../evil:name.txt'), 'evil_name.txt');
  assert.equal(sanitizeFileName('C:\\Windows\\system32\\a.dll'), 'a.dll');
  assert.equal(sanitizeFileName('CON.txt'), '_CON.txt');
  assert.equal(sanitizeFileName('...'), '未命名文件');
  assert.equal(sanitizeFileName('报告 2026.docx'), '报告 2026.docx');
  assert.ok(Buffer.byteLength(sanitizeFileName('a'.repeat(300) + '.txt')) <= 200);
});
