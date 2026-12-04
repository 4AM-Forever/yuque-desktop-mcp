#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { createServer } from "./server.js";
import { config } from "./config.js";

async function main() {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    process.stderr.write(
      [
        "语雀桌面端 MCP（免 Token / 免会员）",
        "",
        "用法: node src/index.js [--allow-write]",
        "",
        "环境变量:",
        "  YUQUE_COOKIE         直接传入 Cookie（默认自动读取语雀桌面端登录态）",
        "  YUQUE_COOKIE_FILE    从文件读取 Cookie",
        "  YUQUE_BASE_URL       语雀站点，默认 https://www.yuque.com",
        "  YUQUE_ALLOW_WRITE    设为 1 开启新建/更新文档",
        "",
      ].join("\n"),
    );
    return;
  }

  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);

  // stdout 属于 JSON-RPC 通道，日志一律走 stderr。
  process.stderr.write(
    `[yuque-mcp] ready · base=${config.baseUrl} · write=${config.allowWrite ? "on" : "off"}\n`,
  );
}

main().catch((error) => {
  process.stderr.write(`[yuque-mcp] 启动失败: ${error?.stack || error}\n`);
  process.exit(1);
});
