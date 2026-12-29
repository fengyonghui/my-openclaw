/**
 * 上下文裁剪 / token 估算 的单元测试（2026-12-25）
 *
 * 现场：一条会话跑了 37 次模型调用、51 次工具执行，messages 从 40 涨到 127，
 * 主模型被上游打回 "invalid params, context window exceeds limit (2013)"。
 * 根因是 buildHistoryMessages / pruneContext 只在**进工具循环前**跑一次，
 * 循环里只 push 不裁。
 *
 * 覆盖：
 *   1. estimateTextTokens        —— CJK 不再按 chars/4 低估
 *   2. compactRunningContext     —— 预算内不动；超预算时截断 / 丢组
 *   3. tool_call 配对不变量      —— 裁剪后绝不能留孤儿（上游会 400）
 *   4. 必保留项                  —— system / 头部意图 / 最后一条 user
 */

import { describe, it, expect, vi } from 'vitest';
import {
  estimateTextTokens,
  estimateMessagesTokens,
  compactRunningContext,
} from '../../src/routes/chats/ChatMessageBuilder';

// 日志噪声屏蔽
vi.spyOn(console, 'log').mockImplementation(() => {});
vi.spyOn(console, 'warn').mockImplementation(() => {});

const SYS = { role: 'system', content: '你是协调员'.repeat(20) } as any;

/** 造一轮工具调用：assistant(tool_calls) + N 个 tool 结果 */
function toolRound(roundId: number, toolChars: number, toolCount = 1) {
  const calls = Array.from({ length: toolCount }, (_, i) => ({
    id: `call_${roundId}_${i}`,
    type: 'function',
    function: { name: 'shell_exec', arguments: JSON.stringify({ command: `echo ${roundId}_${i}` }) },
  }));
  const asst = { role: 'assistant', content: '', tool_calls: calls } as any;
  const tools = calls.map((c) => ({
    role: 'tool',
    tool_call_id: c.id,
    content: JSON.stringify({ stdout: 'x'.repeat(toolChars) }),
  })) as any;
  return [asst, ...tools];
}

describe('estimateTextTokens', () => {
  it('英文仍按约 4 字符/token（与 MiniMax 实测 3.95 chars/token 对齐）', () => {
    const en = 'lorem ipsum dolor sit amet consectetur '.repeat(20); // 900 chars
    const t = estimateTextTokens(en);
    expect(t).toBeGreaterThan(200);
    expect(t).toBeLessThan(320);
  });

  it('中文按约 1 token/字，不再被 chars/4 低估 4 倍', () => {
    const zh = '预审历史记录页面复核完成时间'.repeat(10); // 130 个汉字
    const t = estimateTextTokens(zh);
    expect(t).toBeGreaterThanOrEqual(130);
    // 老实现是 ceil(130/4)=33，严重低估
    expect(t).toBeGreaterThan(33 * 2);
  });

  it('中英混排介于两者之间', () => {
    const mixed = '分析 review_time 时间字段';
    expect(estimateTextTokens(mixed)).toBeGreaterThan(estimateTextTokens('a'.repeat(mixed.length)) * 0.9);
  });

  it('空值安全', () => {
    expect(estimateTextTokens('')).toBe(0);
    expect(estimateTextTokens(undefined as any)).toBe(0);
  });
});

describe('compactRunningContext — 预算内不动', () => {
  it('未超预算时原样返回（引用不变）', () => {
    const msgs = [SYS, { role: 'user', content: '问题' }, ...toolRound(1, 100)];
    const r = compactRunningContext(msgs, { maxTokens: 100_000 });
    expect(r.messages).toBe(msgs);
    expect(r.droppedGroups).toBe(0);
    expect(r.truncatedTools).toBe(0);
  });
});

describe('compactRunningContext — 超预算裁剪', () => {
  const buildBig = (rounds: number, toolChars: number) => [
    SYS,
    { role: 'user', content: '分析预审历史的时间字段问题' },
    ...Array.from({ length: rounds }, (_, i) => toolRound(i + 1, toolChars)).flat(),
  ] as any[];

  it('把整体压进预算', () => {
    const msgs = buildBig(20, 6000);
    const r = compactRunningContext(msgs, { maxTokens: 8000, keepRecentRounds: 3 });
    expect(r.tokensAfter).toBeLessThanOrEqual(8000);
    expect(r.messages.length).toBeLessThan(msgs.length);
  });

  it('极端小预算也必须收敛（不能返回超限 payload 让上游再拒一次）', () => {
    const msgs = buildBig(30, 9000);
    const r = compactRunningContext(msgs, { maxTokens: 3000, keepRecentRounds: 2 });
    expect(r.tokensAfter).toBeLessThanOrEqual(3000);
  });

  it('system 永远保留', () => {
    const msgs = buildBig(25, 8000);
    const r = compactRunningContext(msgs, { maxTokens: 5000 });
    expect(r.messages[0].role).toBe('system');
  });

  it('最后一条 user 问题永远保留（否则模型不知道在答什么）', () => {
    const msgs = buildBig(25, 8000);
    const r = compactRunningContext(msgs, { maxTokens: 5000 });
    expect(r.messages.some((m) => m.role === 'user')).toBe(true);
  });

  it('老轮次工具结果被截断，最近 keepRecentRounds 轮保持原文', () => {
    // 预算卡在「截断后装得下、不截断装不下」的区间，逼出截断路径
    const msgs = buildBig(8, 8000);
    const total = estimateMessagesTokens(msgs);
    const r = compactRunningContext(msgs, {
      maxTokens: Math.floor(total * 0.6),
      keepRecentRounds: 2,
      oldToolMaxChars: 600,
      recentToolMaxChars: 100_000,
    });
    expect(r.truncatedTools).toBeGreaterThan(0);

    const toolContents = r.messages.filter((m) => m.role === 'tool').map((m) => m.content.length);
    const kept = msgs.filter((m) => m.role === 'tool').map((m) => m.content.length);

    // 最近的仍是最长的那批原文，老的被压到 ~600
    expect(Math.max(...toolContents)).toBe(Math.max(...kept));
    expect(toolContents.filter((c) => c < 1500).length).toBeGreaterThan(0);
    expect(r.tokensAfter).toBeLessThan(total);
  });

  it('估算器会计入 assistant 的思考原文（曾经漏算，是预算虚低的根因）', () => {
    const withThink = [{ role: 'assistant', content: '分'.repeat(20000), tool_calls: [{ id: 'a', type: 'function', function: { name: 't', arguments: '{}' } }] }] as any;
    const withoutThink = [{ role: 'assistant', content: '', tool_calls: [{ id: 'a', type: 'function', function: { name: 't', arguments: '{}' } }] }] as any;
    expect(estimateMessagesTokens(withThink)).toBeGreaterThan(
      estimateMessagesTokens(withoutThink) + 15000,
    );
  });
});

describe('compactRunningContext — tool_call 配对不变量', () => {
  /** 上游会 400 的形态：assistant 声明了 call id 但后面没有对应 tool 结果 */
  function assertPaired(messages: any[]) {
    const declared = new Set<string>();
    const answered = new Set<string>();
    for (const m of messages) {
      if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
        m.tool_calls.forEach((tc: any) => declared.add(tc.id));
      }
      if (m.role === 'tool') answered.add(m.tool_call_id);
    }
    for (const id of declared) expect(answered.has(id)).toBe(true);
    for (const id of answered) expect(declared.has(id)).toBe(true);
  }

  it('一轮多工具时，assistant 与其全部 tool 结果同生共死', () => {
    const msgs = [
      SYS,
      { role: 'user', content: '开始' },
      ...toolRound(1, 9000, 3),
      ...toolRound(2, 9000, 3),
      ...toolRound(3, 9000, 3),
      ...toolRound(4, 9000, 3),
    ] as any[];
    const r = compactRunningContext(msgs, { maxTokens: 6000, keepRecentRounds: 1 });
    assertPaired(r.messages);
  });

  it('多轮混合预算下的各种预算值都不产生孤儿', () => {
    for (const budget of [2000, 4000, 9000, 20000, 50000]) {
      const msgs = [
        SYS,
        { role: 'user', content: '排查 review_time 早 8 小时' },
        ...Array.from({ length: 12 }, (_, i) => toolRound(i + 1, 5000, i % 2 === 0 ? 2 : 1)).flat(),
      ] as any[];
      const r = compactRunningContext(msgs, { maxTokens: budget, keepRecentRounds: 3 });
      assertPaired(r.messages);
      expect(r.tokensAfter).toBeLessThanOrEqual(budget);
    }
  });

  it('assistant 的 tool_calls.arguments 永远不被截断（截断会让上游 400）', () => {
    const msgs = buildBigForArgs();
    const r = compactRunningContext(msgs, { maxTokens: 4000, keepRecentRounds: 2 });
    for (const m of r.messages) {
      if (m.role !== 'assistant' || !m.tool_calls) continue;
      for (const tc of m.tool_calls) {
        expect(() => JSON.parse(tc.function.arguments)).not.toThrow();
      }
    }
  });
});

/**
 * 线上回归（2026-12-25）：模型未配 contextWindow 时兜底成 maxTokens*4=16384，
 * 算出 requestBudget=6380，压缩器被迫把**所有**工具结果砍到 400 字，
 * 包括模型刚跑出来的那条 —— 表现为「agent 反复重读同一个文件、任务推不动」。
 * 兜底窗口已在 getModelContextWindow 修成 128000；这里锁住压缩器在小预算下的行为。
 */
describe('compactRunningContext — 小预算回归', () => {
  const build = (rounds = 6, toolChars = 9000) => [
    SYS,
    { role: 'user', content: '分析 review_time 比北京时间早 8 小时' },
    ...Array.from({ length: rounds }, (_, i) => toolRound(i + 1, toolChars)).flat(),
  ] as any[];

  it('预算小到只有必保留项装得下时，也必须收敛到预算内', () => {
    for (const budget of [1000, 2000, 4000, 6380, 9000]) {
      const r = compactRunningContext(build(), { maxTokens: budget, keepRecentRounds: 3 });
      expect(r.tokensAfter).toBeLessThanOrEqual(budget);
    }
  });

  it('最近一轮工具结果保留得比老轮次多（不能让模型对刚拿到的结果失忆）', () => {
    const msgs = build(6, 9000);
    const r = compactRunningContext(msgs, { maxTokens: 6380, keepRecentRounds: 3 });
    const toolLens = r.messages.filter((m) => m.role === 'tool').map((m) => m.content.length);
    expect(toolLens.length).toBeGreaterThan(1);
    // 尾部（最近一轮）不小于头部（最老一轮）
    expect(toolLens[toolLens.length - 1]).toBeGreaterThanOrEqual(toolLens[0]);
  });

  it('小预算下依然不产生孤儿 tool_call', () => {
    const msgs = build(8, 12000);
    const r = compactRunningContext(msgs, { maxTokens: 5000, keepRecentRounds: 2 });
    const declared = new Set<string>();
    const answered = new Set<string>();
    for (const m of r.messages) {
      if (m.role === 'assistant' && m.tool_calls) m.tool_calls.forEach((tc: any) => declared.add(tc.id));
      if (m.role === 'tool') answered.add(m.tool_call_id);
    }
    for (const id of declared) expect(answered.has(id)).toBe(true);
    for (const id of answered) expect(declared.has(id)).toBe(true);
  });
});

function buildBigForArgs() {
  return [
    SYS,
    { role: 'user', content: '开始' },
    ...Array.from({ length: 15 }, (_, i) => {
      const id = `c_${i}`;
      return [
        {
          role: 'assistant',
          content: '',
          tool_calls: [{
            id, type: 'function',
            function: { name: 'write_file', arguments: JSON.stringify({ path: `f${i}.txt`, content: 'y'.repeat(4000) }) },
          }],
        },
        { role: 'tool', tool_call_id: id, content: JSON.stringify({ ok: true, stdout: 'z'.repeat(8000) }) },
      ];
    }).flat(),
  ] as any[];
}
