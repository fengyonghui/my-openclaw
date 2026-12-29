#!/usr/bin/env node
/**
 * 开发模式启动脚本（根目录）：同时启动 backend + ui，端口保持一致
 *
 * 用法：
 *   npm run dev                    → backend 3001 / ui 5173
 *   npm run dev -- --port 4000     → backend 4000 / ui 5173（代理指向 4000）
 *   npm run dev -- --port 4000 --ui-port 4300
 *   PORT=4000 npm run dev
 *
 * 说明：
 * - 后端端口通过 PORT 环境变量 + --port 参数双重传递
 * - 前端 Vite 代理通过 VITE_BACKEND_PORT / BACKEND_PORT 指向后端实际端口
 */

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

const DEFAULT_BACKEND_PORT = 3001;
const DEFAULT_UI_PORT = 5173;

function isValidPort(value) {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

function readFlag(argv, names) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    for (const name of names) {
      if (arg === name) {
        const next = argv[i + 1];
        return next !== undefined && !next.startsWith('-') ? next : null;
      }
      if (arg.startsWith(`${name}=`)) {
        return arg.slice(name.length + 1);
      }
    }
  }
  return null;
}

function parsePorts(argv, env = process.env) {
  let backendPort = DEFAULT_BACKEND_PORT;
  let uiPort = DEFAULT_UI_PORT;

  const rawPort = readFlag(argv, ['--port', '-p']);
  if (rawPort !== null) {
    const parsed = Number.parseInt(rawPort, 10);
    if (isValidPort(parsed)) backendPort = parsed;
    else console.warn(`[WARN] 无效的端口值 "${rawPort}"，回退到 ${DEFAULT_BACKEND_PORT}`);
  } else {
    const envRaw = env.PORT || env.OPENCLAW_PORT;
    if (envRaw) {
      const parsed = Number.parseInt(envRaw, 10);
      if (isValidPort(parsed)) backendPort = parsed;
      else console.warn(`[WARN] 无效的 PORT 环境变量 "${envRaw}"，回退到 ${DEFAULT_BACKEND_PORT}`);
    }
  }

  const rawUi = readFlag(argv, ['--ui-port']);
  if (rawUi !== null) {
    const parsed = Number.parseInt(rawUi, 10);
    if (isValidPort(parsed)) uiPort = parsed;
    else console.warn(`[WARN] 无效的 UI 端口值 "${rawUi}"，回退到 ${DEFAULT_UI_PORT}`);
  } else if (env.VITE_UI_PORT) {
    const parsed = Number.parseInt(env.VITE_UI_PORT, 10);
    if (isValidPort(parsed)) uiPort = parsed;
  }

  return { backendPort, uiPort };
}

function spawnNpm(cwd, args, env, name, color) {
  const isWindows = process.platform === 'win32';
  // Windows 下 .cmd 无法用 shell:false 直接 spawn（EINVAL），必须走 shell
  const command = isWindows
    ? `npm ${args.join(' ')}`
    : 'npm';
  const child = spawn(command, isWindows ? [] : args, {
    cwd,
    env,
    stdio: ['inherit', 'pipe', 'pipe'],
    shell: isWindows,
  });

  const prefix = `[${name}]`;
  const pipe = (stream, out) => {
    let buffer = '';
    stream.on('data', (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) out.write(`${color}${prefix}${line}\x1b[0m\n`);
    });
  };
  pipe(child.stdout, process.stdout);
  pipe(child.stderr, process.stderr);

  return child;
}

function run() {
  const argv = process.argv.slice(2);
  const { backendPort, uiPort } = parsePorts(argv, process.env);

  console.log(`🚀 后端端口: ${backendPort}  |  前端端口: ${uiPort}`);

  const backendEnv = {
    ...process.env,
    PORT: String(backendPort),
    OPENCLAW_PORT: String(backendPort),
  };

  const uiEnv = {
    ...process.env,
    VITE_UI_PORT: String(uiPort),
    VITE_BACKEND_PORT: String(backendPort),
    BACKEND_PORT: String(backendPort),
  };

  // 后端通过 PORT 环境变量接收端口（backend/src/config/port.ts 会读取）
  const backend = spawnNpm(join(ROOT, 'backend'), ['run', 'dev'], backendEnv, 'backend', '\x1b[36m');
  const ui = spawnNpm(join(ROOT, 'ui'), ['run', 'dev'], uiEnv, 'ui', '\x1b[32m');

  const shutdown = () => {
    if (!backend.killed) backend.kill('SIGTERM');
    if (!ui.killed) ui.kill('SIGTERM');
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  backend.on('exit', (code) => {
    if (!ui.killed) ui.kill('SIGTERM');
    process.exit(code ?? 0);
  });
  ui.on('exit', (code) => {
    if (!backend.killed) backend.kill('SIGTERM');
    process.exit(code ?? 0);
  });
}

run();
