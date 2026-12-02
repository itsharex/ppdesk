'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const WebSocket = require('ws');
const { createSignalServer } = require('../lib/signal-server');

const PORT = Number(process.env.TEST_PORT || 8877);
const URL = `ws://127.0.0.1:${PORT}`;

function tmpDataFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easydesk-server-test-'));
  return path.join(dir, 'data', 'devices.json');
}

async function startServer(extra = {}) {
  const dataFile = extra.dataFile || tmpDataFile();
  const server = createSignalServer({ port: PORT, host: '127.0.0.1', dataFile, log: false, ...extra });
  await server.start();
  server.dataFile = dataFile;
  return server;
}

/** 测试用客户端：缓存收到的消息，可按 type 等待 */
class TestClient {
  constructor(wsOpts) {
    this.ws = new WebSocket(URL, wsOpts);
    this.queue = [];
    this.waiters = [];
    this.closed = false;
    this.closeCode = null;
    this.ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      const i = this.waiters.findIndex((w) => w.pred(msg));
      if (i >= 0) {
        const [w] = this.waiters.splice(i, 1);
        clearTimeout(w.timer);
        w.resolve(msg);
      } else {
        this.queue.push(msg);
      }
    });
    this.closedPromise = new Promise((resolve) => {
      this.ws.on('close', (code) => {
        this.closed = true;
        this.closeCode = code;
        resolve(code);
      });
    });
    this.ws.on('error', () => {});
  }

  open() {
    if (this.ws.readyState === WebSocket.OPEN) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
    });
  }

  send(obj) {
    this.ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj));
  }

  /** 等待满足条件的消息（type 字符串或谓词函数） */
  next(match, timeoutMs = 2000) {
    const pred = typeof match === 'function' ? match : (m) => m.type === match;
    const i = this.queue.findIndex(pred);
    if (i >= 0) return Promise.resolve(this.queue.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const w = { pred, resolve };
      w.timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(w), 1);
        reject(new Error(`等待消息超时：${match}；已收到：${JSON.stringify(this.queue)}`));
      }, timeoutMs);
      this.waiters.push(w);
    });
  }

  /** 断言一段时间内不会收到满足条件的消息 */
  async none(match, ms = 200) {
    const pred = typeof match === 'function' ? match : (m) => m.type === match;
    await new Promise((r) => setTimeout(r, ms));
    const found = this.queue.find(pred);
    if (found) throw new Error('不应收到消息：' + JSON.stringify(found));
  }

  async register(extra = {}) {
    await this.open();
    this.send({ type: 'register', name: 'test', platform: 'mac', version: '0.1.0', ...extra });
    const msg = await this.next('registered');
    this.id = msg.deviceId;
    this.key = msg.deviceKey;
    return msg;
  }

  close() {
    this.ws.close();
    return this.closedPromise;
  }
}

async function newClient(extra, wsOpts) {
  const c = new TestClient(wsOpts);
  await c.register(extra);
  return c;
}

function httpGet(p) {
  return new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${PORT}${p}`, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    }).on('error', reject);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = { PORT, URL, startServer, TestClient, newClient, httpGet, sleep, tmpDataFile };
