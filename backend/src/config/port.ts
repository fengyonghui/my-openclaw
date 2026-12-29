/**
 * 端口配置（Port Configuration）
 *
 * 优先级：命令行参数 --port/-p  >  环境变量 PORT/OPENCLAW_PORT  >  默认 3001
 *
 * 用法：
 *   node dist/index.js --port 4000
 *   node dist/index.js --port=4000
 *   node dist/index.js -p 4000
 *   PORT=4000 node dist/index.js
 *   OPENCLAW_PORT=4000 node dist/index.js
 */

export const DEFAULT_PORT = 3001;
export const DEFAULT_HOST = '0.0.0.0';

const MIN_PORT = 1;
const MAX_PORT = 65535;

function isValidPort(value: number): boolean {
  return (
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= MIN_PORT &&
    value <= MAX_PORT
  );
}

function warn(message: string): void {
  console.warn(`[WARN] ${message}`);
}

/**
 * 解析端口号。
 * @param argv 命令行参数数组（默认 process.argv.slice(2)）
 * @param env  环境变量（默认 process.env）
 */
export function resolvePort(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): number {
  // 1) 命令行：--port 4000 / --port=4000 / -p 4000
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;

    let raw: string | undefined;
    let flag = '';

    if (arg === '--port' || arg === '-p') {
      flag = arg;
      const next = argv[i + 1];
      // 下一个参数是另一个 flag 或缺失 → 视为未提供值
      raw = next === undefined || next.startsWith('-') ? undefined : next;
    } else if (arg.startsWith('--port=')) {
      flag = '--port';
      raw = arg.slice('--port='.length);
    }

    if (!flag) continue;

    if (raw === undefined || raw.trim() === '') {
      warn(`Missing value for ${flag}, falling back to ${DEFAULT_PORT}`);
      return DEFAULT_PORT;
    }

    const parsed = Number.parseInt(raw, 10);
    if (isValidPort(parsed)) return parsed;
    warn(`Invalid --port value "${raw}", falling back to ${DEFAULT_PORT}`);
    return DEFAULT_PORT;
  }

  // 2) 环境变量：PORT 优先于 OPENCLAW_PORT
  const envRaw = env.PORT || env.OPENCLAW_PORT;
  if (envRaw) {
    const parsed = Number.parseInt(envRaw, 10);
    if (isValidPort(parsed)) return parsed;
    warn(`Invalid PORT value "${envRaw}", falling back to ${DEFAULT_PORT}`);
    return DEFAULT_PORT;
  }

  // 3) 默认端口
  return DEFAULT_PORT;
}

/**
 * 解析监听地址（Host）。
 * 优先级：命令行参数 --host  >  环境变量 HOST/OPENCLAW_HOST  >  默认 0.0.0.0
 */
export function resolveHost(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): string {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;

    let raw: string | undefined;
    if (arg === '--host') {
      const next = argv[i + 1];
      raw = next === undefined || next.startsWith('-') ? undefined : next;
    } else if (arg.startsWith('--host=')) {
      raw = arg.slice('--host='.length);
    }

    if (raw === undefined) continue;
    if (raw.trim() === '') {
      warn(`Missing value for --host, falling back to ${DEFAULT_HOST}`);
      return DEFAULT_HOST;
    }
    return raw;
  }

  const envRaw = env.HOST || env.OPENCLAW_HOST;
  if (envRaw && envRaw.trim() !== '') return envRaw;

  return DEFAULT_HOST;
}

/**
 * 本地访问地址（用于打印日志），host 为 0.0.0.0 时用 localhost 展示
 */
export function localUrl(port: number, host: string): string {
  const displayHost =
    host === '0.0.0.0' || host === '::' ? 'localhost' : host;
  return `http://${displayHost}:${port}`;
}

export default {
  DEFAULT_PORT,
  DEFAULT_HOST,
  resolvePort,
  resolveHost,
  localUrl,
};
