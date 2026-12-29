#!/usr/bin/env node
/**
 * 生产环境启动脚本（根目录）
 *
 * 用法：
 *   npm start                          → 使用默认端口 3001
 *   npm start -- --port 4000           → 指定端口 4000
 *   npm start -- --port=4000
 *   npm start -- -p 4000
 *   PORT=4000 npm start                → 环境变量指定（Windows: set PORT=4000 && npm start）
 *
 * 端口优先级：命令行 > 环境变量 PORT/OPENCLAW_PORT > 默认 3001
 */

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

const DEFAULT_PORT = 3001;

function isValidPort(value) {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

/**
 * 解析命令行端口参数，返回 { port, argv }
 */
export function parsePortArg(argv, env = process.env) {
  let port = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port' || arg === '-p') {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        const parsed = Number.parseInt(next, 10);
        if (isValidPort(parsed)) port = parsed;
        else console.warn(`[WARN] 无效的端口值 "${next}"，回退到 ${DEFAULT_PORT}`);
      } else {
        console.warn(`[WARN] ${arg} 缺少端口值，回退到 ${DEFAULT_PORT}`);
      }
      break;
    }
    if (arg.startsWith('--port=')) {
      const raw = arg.slice('--port='.length);
      const parsed = Number.parseInt(raw, 10);
      if (isValidPort(parsed)) port = parsed;
      else console.warn(`[WARN] 无效的端口值 "${raw}"，回退到 ${DEFAULT_PORT}`);
      break;
    }
  }

  if (port === null) {
    const envRaw = env.PORT || env.OPENCLAW_PORT;
    if (envRaw) {
      const parsed = Number.parseInt(envRaw, 10);
      if (isValidPort(parsed)) port = parsed;
      else console.warn(`[WARN] 无效的 PORT 环境变量 "${envRaw}"，回退到 ${DEFAULT_PORT}`);
    }
  }

  return { port: port ?? DEFAULT_PORT, argv };
}

function run() {
  const { port, argv } = parsePortArg(process.argv.slice(2));

  // 传给后端：既设置环境变量，也把 --port 透传给 node 进程
  const env = { ...process.env, PORT: String(port) };
  const passthrough = argv.includes('--port') || argv.includes('-p') || argv.some(a => a.startsWith('--port='))
    ? argv
    : [...argv, '--port', String(port)];

  const backendDir = join(ROOT, 'backend');
  const entry = join(backendDir, 'dist', 'index.js');
  const child = spawn(process.execPath, [entry, ...passthrough], {
    // cwd 必须是 backend/：后端以 cwd 为基准解析 ../ui/dist 静态资源与 data/db.json
    cwd: backendDir,
    env,
    stdio: 'inherit',
  });

  const shutdown = (signal) => {
    if (!child.killed) child.kill(signal);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  child.on('exit', (code) => process.exit(code ?? 0));
  child.on('error', (err) => {
    console.error(`[ERROR] 启动失败: ${err.message}`);
    console.error('提示：请先执行 npm run build 编译 backend。');
    process.exit(1);
  });
}

run();
