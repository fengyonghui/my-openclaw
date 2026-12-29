/**
 * 「LLM 回复中断」修复的单元测试（2026-12-22）
 *
 * 现场：推理模型把输出预算全烧在 reasoning_content 上 →
 *   HTTP 200 + finish_reason=length + message.content 为空 →
 *   旧实现当成「成功 + 空字符串」→ SSE 只发 [DONE]，用户看到回复被硬生生截断。
 *
 * 覆盖：
 *   1. stripThinkTags        —— 剥离 think 块（含未闭合残块）
 *   2. buildDegradedAnswer   —— 降级答复非空（保证对话状态能推进）
 *   3. requestFinalConclusion—— 续写请求形状 / 返回值 / 中止向上抛
 *   4. stripThinkingFromHistory —— 历史回灌前剥离思考垃圾
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  stripThinkTags,
  buildDegradedAnswer,
  requestFinalConclusion,
} from '../../src/routes/chats/ModelResponseHelper';
import { stripThinkingFromHistory } from '../../src/routes/chats/ChatMessageBuilder';

const MODEL = {
  id: 'm4',
  name: 'MiniMax-M4',
  modelId: 'MiniMax-M4',
  baseUrl: 'https://api.minimaxi.com/v1',
  apiKey: 'test-key',
  maxTokens: 4096,
  temperature: 0.7,
};

describe('stripThinkTags', () => {
  it('移除完整闭合的 think 块，保留其后正文', () => {
    const out = stripThinkTags('<think>推理过程…</think>\n\n最终结论：推荐方案 B');
    expect(out).toBe('最终结论：推荐方案 B');
  });

  it('移除未闭合的 think 残块（被 max_tokens 砍断）', () => {
    const out = stripThinkTags('<think>推理到一半被砍断了');
    expect(out).toBe('');
  });

  it('整条只有 think 块 → 返回空串（调用方据此走降级）', () => {
    expect(stripThinkTags('<think>只有思考</think>\n\n')).toBe('');
  });

  it('保留 think 之后的 tool_call XML 标记（实测位置在 </think> 之后）', () => {
    const content = '<think>分析中…</think>\n<tool_call>{"name":"read_file"}</tool_call>';
    const out = stripThinkTags(content);
    expect(out).toContain('<tool_call>');
    expect(out).not.toContain('<think>');
  });

  it('无 think 标签时原样返回', () => {
    expect(stripThinkTags('普通回答')).toBe('普通回答');
  });

  it('空值安全', () => {
    expect(stripThinkTags('')).toBe('');
  });
});

describe('buildDegradedAnswer', () => {
  it('必须返回非空内容（否则对话状态不推进，重发会死循环）', () => {
    const out = buildDegradedAnswer(MODEL, '模型已经想了很多…', 'length');
    expect(out.length).toBeGreaterThan(0);
    expect(out).toContain('未产出正文');
    expect(out).toContain('length');
  });

  it('超长思考被截成头尾片段，不会把 2 万字思考整段塞进对话', () => {
    const reasoning = 'A'.repeat(20_000) + 'TAIL_MARKER';
    const out = buildDegradedAnswer(MODEL, reasoning, 'length');
    expect(out.length).toBeLessThan(5_000);
    expect(out).toContain('中间已省略');
    expect(out).toContain('TAIL_MARKER');
  });

  it('模型名为空也不抛', () => {
    expect(() => buildDegradedAnswer(null, '思考', 'length')).not.toThrow();
  });
});

describe('requestFinalConclusion', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('请求体带上思考作为 assistant 上下文，且不传 tools（防止再陷工具循环）', async () => {
    let captured: any = null;
    global.fetch = vi.fn(async (_url: any, init: any) => {
      captured = JSON.parse(init.body);
      return {
        ok: true,
        json: async () => ({
          choices: [{ finish_reason: 'stop', message: { content: '最终结论' } }],
        }),
      } as any;
    }) as any;

    const out = await requestFinalConclusion(
      MODEL,
      [{ role: 'system', content: 'sys' }, { role: 'user', content: '问题' }],
      '很长的思考过程',
      new AbortController().signal
    );

    expect(out).toBe('最终结论');
    expect(captured.tools).toBeUndefined();
    expect(captured.tool_choice).toBeUndefined();
    expect(captured.messages[captured.messages.length - 2]).toEqual({
      role: 'assistant',
      content: '很长的思考过程',
    });
    expect(captured.messages[captured.messages.length - 1].role).toBe('user');
    expect(captured.messages[captured.messages.length - 1].content).toContain('最终结论');
    global.fetch = originalFetch;
  });

  it('续写仍只有 reasoning → 降级答复（不返回 null 空手而归）', async () => {
    global.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        choices: [{ finish_reason: 'length', message: { content: '', reasoning_content: '又想了 8000 字' } }],
      }),
    })) as any;

    const out = await requestFinalConclusion(MODEL, [], '思考', new AbortController().signal);
    expect(out).not.toBeNull();
    expect(out).toContain('未产出正文');
    global.fetch = originalFetch;
  });

  it('续写返回的 content 自带 think 块 → 只取正文', async () => {
    global.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        choices: [{ finish_reason: 'stop', message: { content: '<think>还想再想</think>\n\n结论：方案 B' } }],
      }),
    })) as any;

    const out = await requestFinalConclusion(MODEL, [], '思考', new AbortController().signal);
    expect(out).toBe('结论：方案 B');
    global.fetch = originalFetch;
  });

  it('上游非 2xx → 返回 null（交给调用方降级），不抛', async () => {
    global.fetch = vi.fn(async () => ({
      ok: false,
      status: 429,
      text: async () => '{"error":"rate limit"}',
    })) as any;

    const out = await requestFinalConclusion(MODEL, [], '思考', new AbortController().signal);
    expect(out).toBeNull();
    global.fetch = originalFetch;
  });

  it('用户中止必须向上抛 AbortError（不能被吞成普通失败）', async () => {
    global.fetch = vi.fn(async () => {
      const err: any = new Error('This operation was aborted');
      err.name = 'AbortError';
      throw err;
    }) as any;

    await expect(
      requestFinalConclusion(MODEL, [], '思考', new AbortController().signal)
    ).rejects.toThrow('aborted');
    global.fetch = originalFetch;
  });
});

describe('stripThinkingFromHistory', () => {
  it('assistant 历史里的 think 块被剥离，user 消息不动', () => {
    const out = stripThinkingFromHistory([
      { role: 'user', content: '原始任务' },
      { role: 'assistant', content: '<think>2.6 万字思考</think>\n\n正文' },
    ] as any);
    expect(out[0].content).toBe('原始任务');
    expect(out[1].content).toBe('正文');
  });

  it('整条只有思考 → 换占位说明，绝不留空 assistant 消息（会被上游拒）', () => {
    const out = stripThinkingFromHistory([
      { role: 'assistant', content: '<think>只有思考没有正文</think>\n\n' },
    ] as any);
    expect(out[0].content).not.toBe('');
    expect(out[0].content).toContain('未产出正文');
  });

  it('无 think 的历史原样返回（同一引用，未改动时不做无谓拷贝）', () => {
    const input = [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }] as any;
    expect(stripThinkingFromHistory(input)).toBe(input);
  });

  it('真实回归：29,088 字思考的历史被压到千字级', () => {
    const think = 'X'.repeat(29_088);
    const out = stripThinkingFromHistory([
      { role: 'assistant', content: `<think>${think}</think>\n\n` },
    ] as any);
    expect(out[0].content.length).toBeLessThan(100);
  });
});
