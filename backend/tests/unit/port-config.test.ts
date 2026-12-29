/**
 * 端口配置单元测试
 *
 * 覆盖 backend/src/config/port.ts 的端口/主机解析逻辑：
 * 优先级：命令行 > 环境变量 > 默认 3001
 */

import { describe, it, expect } from 'vitest';
import {
  DEFAULT_PORT,
  DEFAULT_HOST,
  resolvePort,
  resolveHost,
  localUrl,
} from '../../src/config/port.js';

describe('resolvePort', () => {
  it('默认端口为 3001', () => {
    expect(DEFAULT_PORT).toBe(3001);
    expect(resolvePort([], {})).toBe(3001);
  });

  it('支持 --port 4000', () => {
    expect(resolvePort(['--port', '4000'], {})).toBe(4000);
  });

  it('支持 --port=4000', () => {
    expect(resolvePort(['--port=4000'], {})).toBe(4000);
  });

  it('支持 -p 4000', () => {
    expect(resolvePort(['-p', '4000'], {})).toBe(4000);
  });

  it('支持 PORT 环境变量', () => {
    expect(resolvePort([], { PORT: '5000' })).toBe(5000);
  });

  it('支持 OPENCLAW_PORT 环境变量', () => {
    expect(resolvePort([], { OPENCLAW_PORT: '5001' })).toBe(5001);
  });

  it('PORT 优先于 OPENCLAW_PORT', () => {
    expect(resolvePort([], { PORT: '5000', OPENCLAW_PORT: '5001' })).toBe(5000);
  });

  it('命令行优先于环境变量', () => {
    expect(resolvePort(['--port', '4000'], { PORT: '5000' })).toBe(4000);
  });

  it('非法端口回退到默认值', () => {
    expect(resolvePort(['--port', 'abc'], {})).toBe(3001);
    expect(resolvePort(['--port', '0'], {})).toBe(3001);
    expect(resolvePort(['--port', '70000'], {})).toBe(3001);
    expect(resolvePort([], { PORT: 'not-a-port' })).toBe(3001);
  });

  it('端口参数缺失时回退到默认值', () => {
    expect(resolvePort(['--port'], {})).toBe(3001);
    expect(resolvePort(['--port', '--host', '127.0.0.1'], {})).toBe(3001);
  });
});

describe('resolveHost', () => {
  it('默认 host 为 0.0.0.0', () => {
    expect(DEFAULT_HOST).toBe('0.0.0.0');
    expect(resolveHost([], {})).toBe('0.0.0.0');
  });

  it('支持 --host 参数', () => {
    expect(resolveHost(['--host', '127.0.0.1'], {})).toBe('127.0.0.1');
    expect(resolveHost(['--host=127.0.0.1'], {})).toBe('127.0.0.1');
  });

  it('支持 HOST / OPENCLAW_HOST 环境变量', () => {
    expect(resolveHost([], { HOST: '127.0.0.1' })).toBe('127.0.0.1');
    expect(resolveHost([], { OPENCLAW_HOST: '127.0.0.2' })).toBe('127.0.0.2');
  });
});

describe('localUrl', () => {
  it('0.0.0.0 展示为 localhost', () => {
    expect(localUrl(3001, '0.0.0.0')).toBe('http://localhost:3001');
  });

  it('保留指定 host', () => {
    expect(localUrl(4000, '127.0.0.1')).toBe('http://127.0.0.1:4000');
  });
});
