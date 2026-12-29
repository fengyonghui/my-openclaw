/**
 * ModelResponseHelper - LLM 空正文 / 推理溢出处理
 *
 * 背景 (2026-12-22)：推理模型（MiniMax-M4 直连）会把输出预算全部烧在
 * reasoning_content 上，导致 HTTP 200 但 message.content 为空：
 *   finish_reason=length, completion_tokens_details.reasoning_tokens=4096/4096
 * 旧实现把这种响应当成「成功 + 空字符串」→ SSE 只发 [DONE]，
 * 用户看到的就是「回复被硬生生截断」。
 *
 * ⚠️ 写码注意：本文件里所有匹配思考标签的正则一律写成 `<\s*\/?\s*think\s*>`
 *    这种带 `\s*` 的形式，**不要在源码里出现字面尖括号标签**。
 *    字面标签在工具链（编辑/写入/终端渲染）里会被当成标记吞掉，
 *    实测把 `stripThinkTags` 的正则啃成 `/[\s\S]*?<\/>/gi`，直接语法报错。
 */

/** 思考标签匹配（开标签 + 闭标签通用） */
const THINK_ANY = /<\s*\/?\s*think\s*>/gi;
/** 成对的思考块，捕获内容 */
const THINK_PAIR = /<\s*think\s*>([\s\S]*?)<\s*\/\s*think\s*>/gi;
/** 单个开标签 */
const THINK_OPEN = /<\s*think\s*>/i;
/** 单个闭标签 */
const THINK_CLOSE = /<\s*\/\s*think\s*>/i;

/**
 * 剥离思考块（MiniMax 推理模型把思考直接吐在 content 里）
 * - 完整闭合的块整段移除
 * - 未闭合的（被 max_tokens 砍断）从开标签处截断
 */
export function stripThinkTags(content: string): string {
  if (!content) return '';
  let out = content.replace(THINK_PAIR, '');
  const openIdx = out.search(THINK_OPEN);
  if (openIdx >= 0) out = out.slice(0, openIdx);
  return out.replace(THINK_ANY, '').trim();
}

/**
 * 取出 content 里思考块的**内容**（不含标签），含被砍断的未闭合残块。
 *
 * 为什么需要它：走 glue proxy 的 MiniMax-M3 会把推理折进 `content`
 * 而不是 `reasoning_content`（实测 reasoning_tokens=0），
 * 此时 `reasoning_content` 为空、`content` 里却躺着 1.6 万字思考。
 * 只用 `reasoning_content` 判空会把这种响应误判成「模型啥也没说」。
 */
export function extractThinkContent(content: string): string {
  if (!content) return '';
  const parts: string[] = [];

  const pairRe = new RegExp(THINK_PAIR.source, 'gi');
  let m: RegExpExecArray | null;
  while ((m = pairRe.exec(content)) !== null) parts.push(m[1]);

  // 未闭合残块：最后一个开标签之后没有闭标签 → 整段都是思考
  const openRe = new RegExp(THINK_OPEN.source, 'gi');
  let lastOpen = -1;
  let o: RegExpExecArray | null;
  while ((o = openRe.exec(content)) !== null) lastOpen = o.index;
  if (lastOpen >= 0) {
    const rest = content.slice(lastOpen);
    if (!THINK_CLOSE.test(rest)) {
      parts.push(rest.replace(THINK_OPEN, ''));
    }
  }
  return parts.join('\n').replace(THINK_ANY, '').trim();
}

/**
 * 降级答复：正文为空、续写也没成功时，用模型已经产生的思考内容兜底。
 *
 * 为什么要兜底而不是报错：空回复如果什么都不落库，对话状态就不会前进，
 * 用户点「重发」只会重放同一份上下文，永远复现同样的空回复（死循环）。
 */
export function buildDegradedAnswer(modelCfg: any, reasoning: string, finishReason?: string): string {
  const body = stripThinkTags(reasoning || '');
  const excerpt = body.length > 4_000
    ? body.slice(0, 2_000) + '\n\n…（中间已省略）…\n\n' + body.slice(-2_000)
    : body;
  return `⚠️ 模型 ${modelCfg?.name || '未知模型'} 未产出正文` +
    `（finish_reason=${finishReason || 'unknown'}，输出预算被思考过程耗尽）。` +
    `以下为未完成的思考过程：\n\n${excerpt}`;
}

/** 续写类请求共用的「只准输出结论」指令 */
const CONCLUDE_INSTRUCTION =
  '上面的思考没有写完。请不要再继续分析、不要调用工具，直接把已经得出的最终结论完整写出来。';

/**
 * 发起一次「无工具」补全请求。
 *
 * requestFinalConclusion（正文为空时续写结论）和
 * requestSummaryWithoutTools（工具轮次耗尽时收尾总结）共用这套
 * 请求 + 解析 + 降级逻辑，差别只在要不要把已有思考回灌成 assistant 上下文。
 *
 * 关键点：**不传 tools** —— 否则模型又会陷进工具调用循环，
 * 输出预算再次被烧光，正文还是空。
 */
async function concludeWithoutTools(
  modelCfg: any,
  historyMessages: any[],
  thinkingToFeed: string,
  signal: AbortSignal,
  instruction: string
): Promise<string | null> {
  const apiUrl = `${modelCfg.baseUrl.replace(/\/+$/, '')}/chat/completions`;

  // 思考太长时掐中间，只留头尾 —— 续写要的是结论，不是完整推理
  const trimmed = thinkingToFeed.length > 12_000
    ? thinkingToFeed.slice(0, 6_000) + '\n\n…（中间已省略）…\n\n' + thinkingToFeed.slice(-6_000)
    : thinkingToFeed;

  const messages: any[] = [...historyMessages];
  if (trimmed.trim()) messages.push({ role: 'assistant', content: trimmed });
  messages.push({ role: 'user', content: instruction });

  const reqBody: any = {
    model: modelCfg.modelId,
    messages,
    stream: false,
    // 补全请求没有工具调用负担，但模型仍可能继续思考；
    // 给足预算，避免「续写这一次又把预算烧在思考上」。
    max_tokens: Math.max(modelCfg.maxTokens || 8192, 8192),
    temperature: modelCfg.temperature || 0.7,
  };

  try {
    const res = await fetch(apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${modelCfg.apiKey}`
      },
      body: JSON.stringify(reqBody),
      signal
    });

    if (!res.ok) {
      const errText = await res.text();
      console.warn(`[Model] 收尾请求失败 HTTP ${res.status}: ${errText.slice(0, 120)}`);
      return null;
    }

    const data: any = await res.json();
    const choice = data?.choices?.[0];
    if (!choice) {
      console.warn(`[Model] 收尾请求无 choices（通道错误）: ${JSON.stringify(data).slice(0, 120)}`);
      return null;
    }

    const rawContent = typeof choice?.message?.content === 'string' ? choice.message.content : '';
    const cleaned = stripThinkTags(rawContent);
    if (cleaned) return cleaned;

    // 收尾仍然只有思考没有正文 → 降级
    const rc = typeof choice?.message?.reasoning_content === 'string' ? choice.message.reasoning_content : '';
    if (rc.trim()) return buildDegradedAnswer(modelCfg, rc, choice?.finish_reason);
    if (rawContent.trim()) return buildDegradedAnswer(modelCfg, rawContent, choice?.finish_reason);
    return null;
  } catch (err: any) {
    if (err?.name === 'AbortError') throw err;   // 用户中止：向上抛，不要吞掉
    console.warn(`[Model] 收尾请求异常: ${err.message}`);
    return null;
  }
}

/**
 * 续写最终结论。
 *
 * 场景：推理模型把输出预算全烧在思考上，正文为空。
 * 做法：把它已经产生的思考当作 assistant 上下文再问一次「只要最终结论」。
 *
 * 返回 null 表示续写也没拿到任何可用内容，调用方应走 buildDegradedAnswer。
 * 用户中止（AbortError）会向上抛，由调用方的中止处理逻辑接管。
 */
export async function requestFinalConclusion(
  modelCfg: any,
  historyMessages: any[],
  reasoning: string,
  signal: AbortSignal
): Promise<string | null> {
  return concludeWithoutTools(modelCfg, historyMessages, reasoning || '', signal, CONCLUDE_INSTRUCTION);
}

/**
 * 工具轮次耗尽时的收尾总结。
 *
 * 场景：agent 循环跑满了工具轮次上限（长任务），此时上下文里
 * 全是 assistant/tool 往返，模型**没有机会**输出结论。
 * 做法：不带 tools 再问一次，让它把已经查到的东西讲完。
 *
 * 与 requestFinalConclusion 的区别：这里不回灌思考内容
 * （上下文里本来就有完整轨迹），只要一句「停止调用工具，总结」。
 */
export async function requestSummaryWithoutTools(
  modelCfg: any,
  historyMessages: any[],
  signal: AbortSignal
): Promise<string | null> {
  return concludeWithoutTools(
    modelCfg,
    historyMessages,
    '',
    signal,
    '工具调用轮次已达上限。请不要再调用任何工具，' +
      '基于上面已经完成的调查，直接给出最终结论：已经确认了什么、改动了什么、还有哪些没做完。'
  );
}
