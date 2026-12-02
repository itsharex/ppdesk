'use strict';

const { loadConfig } = require('./lib/config');
const { createSignalServer } = require('./lib/signal-server');

async function main() {
  const config = loadConfig(process.env);
  const server = createSignalServer(config);
  const { port } = await server.start();
  console.log(`[ppdesk-server] 信令服务器已启动 ws://${config.host}:${port}  健康检查 http://${config.host}:${port}/health`);
  console.log(`[ppdesk-server] 设备存档：${config.dataFile}；iceServers：${JSON.stringify(config.iceServers.map((s) => s.urls))}`);
  if (config.turn) {
    console.log(`[ppdesk-server] TURN 临时凭证（TURN_SECRET）：${JSON.stringify(config.turn.urls)}，有效期 ${config.turn.ttl} 秒`);
  } else if (!config.iceServers.length) {
    console.log('[ppdesk-server] 未配置 STUN/TURN：只能在同一局域网内直连，跨网络请设置 TURN_HOST + TURN_SECRET');
  }

  let closing = false;
  const shutdown = async (sig) => {
    if (closing) return;
    closing = true;
    console.log(`[ppdesk-server] 收到 ${sig}，正在关闭…`);
    const t = setTimeout(() => process.exit(1), 5000);
    t.unref();
    try {
      await server.close();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[ppdesk-server] 启动失败：', err);
    process.exit(1);
  });
}

module.exports = { main };
