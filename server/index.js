'use strict';

const { loadConfig } = require('./lib/config');
const { createSignalServer } = require('./lib/signal-server');

async function main() {
  const config = loadConfig(process.env);
  const server = createSignalServer(config);
  const { port } = await server.start();
  console.log(`[easydesk-server] 信令服务器已启动 ws://${config.host}:${port}  健康检查 http://${config.host}:${port}/health`);
  console.log(`[easydesk-server] 设备存档：${config.dataFile}；iceServers：${JSON.stringify(config.iceServers.map((s) => s.urls))}`);

  let closing = false;
  const shutdown = async (sig) => {
    if (closing) return;
    closing = true;
    console.log(`[easydesk-server] 收到 ${sig}，正在关闭…`);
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
    console.error('[easydesk-server] 启动失败：', err);
    process.exit(1);
  });
}

module.exports = { main };
