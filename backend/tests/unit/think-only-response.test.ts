/**
 * 「正文被思考块挤空」的回归测试（2026-12-25）
 *
 * 现场（backend/dev.log, chat 1798201707943, req-27）：
 *   MiniMax-M3 走 glue proxy 时把推理折进 message.content 而不是
 *   reasoning_content。最终那条响应实测 16443 字符，其中
 *   16441 字符是思考块，正文只剩 2 个空白字符。
 *
 *   Bug #26 的守卫判的是 `!rawContent.trim()` —— 思考块非空所以判空失败，
 *   于是「纯思考无正文」被当成成功答案落库 + 推给前端，
 *   用户看到的就是模型自言自语一大段然后戛然而止。
 *
 * 覆盖：
 *   1. extractThinkContent —— 闭合块 / 未闭合残块 / 混排
 *   2. hasThinkBlock
 *   3. 判空谓词 —— 必须用 stripThinkTags 之后的正文，而不是 rawContent
 *   4. requestSummaryWithoutTools —— 工具轮次耗尽时的收尾请求形状
 *
 * 注意：本文件用拼接构造标签字面量，避免源码里的尖括号标签在
 * 编辑/写入链路被当成标记吞掉（实测会啃坏正则导致编译失败）。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  stripThinkTags,
  extractThinkContent,
  buildDegradedAnswer,
  requestSummaryWithoutTools,
} from '../../src/routes/chats/ModelResponseHelper';

const OPEN = '<' + 'think>';
const CLOSE = '<' + '/think>';

const MODEL = {
  id: 'm3',
  name: 'MiniMax-M3',
  modelId: 'MiniMax-M3',
  baseUrl: 'http://localhost:8080/v1',
  apiKey: 'test-key',
  maxTokens: 4096,
  temperature: 0.7,
};

/** 复现线上那条响应：N 字思考 + 2 字空白正文 */
function realWorldResponse(thinkChars = 16441) {
  return `${OPEN}**Decisive**: All 41 rows with submit_time are stored as UTC wall clock.${'X'.repeat(thinkChars - 70)}${CLOSE}\n\n`;
}

describe('extractThinkContent', () => {
  it('取出闭合块内容，不含标签', () => {
    const out = extractThinkContent(`${OPEN}推理过程 A${CLOSE}\n\n最终结论：B`);
    expect(out).toBe('推理过程 A');
  });

  it('取出未闭合残块（被 max_tokens 砍断）', () => {
    expect(extractThinkContent(`${OPEN}思考到一半被砍断了`)).toBe('思考到一半被砍断了');
  });

  it('多个闭合块拼起来', () => {
    const out = extractThinkContent(`${OPEN}一${CLOSE}正文${OPEN}二${CLOSE}`);
    expect(out).toContain('一');
    expect(out).toContain('二');
  });

  it('真实响应：16441 字思考全部可取出，供续写使用', () => {
    const raw = realWorldResponse();
    const think = extractThinkContent(raw);
    expect(think.length).toBeGreaterThan(16000);
    expect(think).not.toContain(OPEN);
    expect(think).not.toContain(CLOSE);
  });

  it('无标签 / 空值 → 空串', () => {
    expect(extractThinkContent('普通回答')).toBe('');
    expect(extractThinkContent('')).toBe('');
  });
});

describe('判空谓词：必须看剥掉思考块之后的正文', () => {
  it('真实响应：rawContent 非空，但正文为空 → 必须判为空正文', () => {
    const rawContent = realWorldResponse();

    // 旧判据（Bug）：非空 → 当成成功答案落库
    expect(rawContent.trim().length).toBeGreaterThan(16000);

    // 新判据：正文为空
    expect(stripThinkTags(rawContent).trim()).toBe('');

    // 且此时思考可用 → 应当走续写而不是直接报错
    expect(extractThinkContent(rawContent).trim().length).toBeGreaterThan(16000);
  });

  it('有正文时不误伤：正文和闭合标签都保留得住', () => {
    const rawContent = `${OPEN}分析${CLOSE}\n\n结论：submit_time 存的是 UTC 墙钟`;
    const body = stripThinkTags(rawContent);
    expect(body).toContain('结论：submit_time 存的是 UTC 墙钟');
    expect(rawContent).toContain(CLOSE); // 落库保留原样，前端 ThinkBlock 依赖它
  });

  it('降级答复走 buildDegradedAnswer 时带出思考，且必须落库非空', () => {
    const out = buildDegradedAnswer(MODEL, extractThinkContent(realWorldResponse()), 'length');
    expect(out.trim().length).toBeGreaterThan(0);
    expect(out).toContain('未产出正文');
    expect(out).toContain('finish_reason=length');
  });
});

describe('requestSummaryWithoutTools', () => {
  let fetchMock: any;
  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const ok = (content: string, extra: any = {}) => ({
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ message: { content }, finish_reason: 'stop', ...extra }] }),
    text: async () => '',
  });

  it('不带 tools（否则又陷进工具循环），且带上收尾指令', async () => {
    fetchMock.mockResolvedValue(ok('已完成：改了 3 个文件，剩余 1 个待办'));
    await requestSummaryWithoutTools(MODEL, [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '问题' },
    ], new AbortController().signal);

    const [, init] = fetchMock.mock.calls[0];
    const body = JSON.parse(init.body);
    expect(body.tools).toBeUndefined();
    expect(body.tool_choice).toBeUndefined();
    const last = body.messages[body.messages.length - 1];
    expect(last.role).toBe('user');
    expect(last.content).toContain('工具调用轮次已达上限');
  });

  it('不回灌空 assistant 消息（没有思考就不硬塞）', async () => {
    fetchMock.mockResolvedValue(ok('结论'));
    await requestSummaryWithoutTools(MODEL, [{ role: 'user', content: 'q' }], new AbortController().signal);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.messages.some((m: any) => m.role === 'assistant' && !String(m.content).trim())).toBe(false);
  });

  it('输出预算给足（模型可能还要想一轮才落到正文）', async () => {
    fetchMock.mockResolvedValue(ok('结论'));
    await requestSummaryWithoutTools(MODEL, [{ role: 'user', content: 'q' }], new AbortController().signal);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.max_tokens).toBeGreaterThanOrEqual(8192);
  });

  it('返回值已剥掉思考块，只剩正文', async () => {
    fetchMock.mockResolvedValue(ok(`${OPEN}又想了一遍${CLOSE}最终结论：推荐方案 B`));
    const out = await requestSummaryWithoutTools(MODEL, [{ role: 'user', content: 'q' }], new AbortController().signal);
    expect(out).toBe('最终结论：推荐方案 B');
  });

  it('收尾仍只有思考 → 降级，不返回空', async () => {
    fetchMock.mockResolvedValue(ok(`${OPEN}还是在想${CLOSE}`));
    const out = await requestSummaryWithoutTools(MODEL, [{ role: 'user', content: 'q' }], new AbortController().signal);
    expect(out).toBeTruthy();
    expect(out).toContain('未产出正文');
  });

  it('非 2xx → null，交给调用方兜底', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 429, text: async () => 'rate limited' });
    const out = await requestSummaryWithoutTools(MODEL, [{ role: 'user', content: 'q' }], new AbortController().signal);
    expect(out).toBeNull();
  });

  it('代理包成 200 但无 choices → null（Bug #24 同形态，不能当成功）', async () => {
    fetchMock.mockResolvedValue({
      ok: true, status: 200,
      json: async () => ({ error: { message: 'context window exceeds limit' } }),
      text: async () => '',
    });
    const out = await requestSummaryWithoutTools(MODEL, [{ role: 'user', content: 'q' }], new AbortController().signal);
    expect(out).toBeNull();
  });

  it('用户中止向上抛，不吞', async () => {
    const err: any = new Error('aborted');
    err.name = 'AbortError';
    fetchMock.mockRejectedValue(err);
    await expect(
      requestSummaryWithoutTools(MODEL, [{ role: 'user', content: 'q' }], new AbortController().signal)
    ).rejects.toThrow(/abort/i);
  });
});
