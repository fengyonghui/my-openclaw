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

import { resolveMaxTokens, applyReasoningEffort } from '../../services/OutputBudget.js';
import { classifyModelError } from '../../services/ModelErrorClassifier.js';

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
  // ⚠️ 措辞必须区分「思考吃光预算」和其他原因，但**必须保留「未产出正文」**这个
  // 稳定标识（前端 ThinkBlock 折叠逻辑 + 既有测试都依赖它）。
  //   finish_reason=length → 确实是输出预算被思考耗尽
  //   其他值（stop/unknown）→ 模型自己没写正文，说成「预算耗尽」会让用户
  //   误以为要去调 max_tokens（实测 402 场景就是这么被误诊的）。
  const cause = finishReason === 'length'
    ? `（finish_reason=${finishReason}，输出预算被思考过程耗尽）`
    : `（finish_reason=${finishReason || 'unknown'}）`;
  return `⚠️ 模型 ${modelCfg?.name || '未知模型'} 未产出正文${cause}。` +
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
  instruction: string,
  kind: 'continue' | 'summary' = 'continue'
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
    //
    // ⚠️ 下限从 8192 提到 16384（2026-12-29）：
    // 推理模型一轮思考实测 1.4 万字（≈1 万 token），8192 预算下
    // 「续写」这一步自己就会再次 finish_reason=length，
    // 收尾请求 100% 落进 buildDegradedAnswer 降级分支 —— 用户看到的是
    // 「跑完 40 轮工具后只回一句⚠️模型未产出正文」。
    // 现在统一走 resolveMaxTokens（2026-12-29）：
    //   - 推理模型（MiniMax-M3/M4、DeepSeek…）下限 16384
    //   - 普通模型保留配置值，但至少 4096
    //   - 仍受上下文窗口 1/4 封顶
    max_tokens: resolveMaxTokens({ model: modelCfg, kind }),
    temperature: modelCfg.temperature || 0.7,
  };

  // ★ 续写/收尾必须**禁掉**思考（2026-12-29 实测标定）
  // 这条路径正是「预算被思考吃光 → 正文恒为 0」的现场。
  // 续写只要结论，不需要再展开推理 —— thinking:{type:'disabled'} 从源头掐掉。
  // 实测 M3：rt 2999→0，finish_reason length→stop，耗时 27s→6.9s。
  // ⚠️ M4/M3.1-Flash 强制 adaptive，由 resolveThinkingControl 自动跳过。
  applyReasoningEffort(reqBody, { model: modelCfg, kind });

  // 🩺 收尾/续写路径此前是**零日志**的黑盒：dev.log 里 7 次
  // 「工具轮次达上限」之后没有任何 [DEBUG] 行，无法判断收尾是否成功。
  // 这里补上请求侧日志，问题可观测。
  console.log(
    `[Conclude] 请求 ${modelCfg.name} | msgs=${messages.length} | ` +
    `回灌思考=${trimmed.length}字 | max_tokens=${reqBody.max_tokens} | ` +
    `thinking=${reqBody.thinking ? JSON.stringify(reqBody.thinking) : '(未下发)'}`
  );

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
      // ★ 配额/鉴权/限流类错误必须**向上抛**，不能降级成 buildDegradedAnswer。
      // 旧实现无论什么错都 return null → 调用方走 buildDegradedAnswer →
      // 用户看到「输出预算被思考过程耗尽」，把**额度问题误诊成预算问题**。
      // 实测：HTTP 402 Token Plan 用量上限 → 提示却是「预算被思考耗尽」，
      // 用户去调 max_tokens 完全是白费功夫。
      const httpErr: any = new Error(`HTTP ${res.status}: ${errText.slice(0, 200)}`);
      httpErr.status = res.status;
      const classification = classifyModelError(httpErr, { status: res.status });
      if (!classification.retryable) {
        throw httpErr;
      }
      return null;
    }

    const data: any = await res.json();
    const choice = data?.choices?.[0];
    if (!choice) {
      console.warn(`[Model] 收尾请求无 choices（通道错误）: ${JSON.stringify(data).slice(0, 120)}`);
      // HTTP 200 但无 choices = 代理把上游错误包成正常响应（glue proxy）。
      // 实测形态：{"type":"error","error":{"type":"insufficient_balance_error",...}}
      const errInfo = data?.error || {};
      const providerMsg = typeof errInfo.message === 'string'
        ? errInfo.message.slice(0, 200)
        : JSON.stringify(data).slice(0, 200);
      const wrapped: any = new Error(`模型通道返回错误（无 choices）: ${providerMsg}`);
      const classification = classifyModelError(wrapped);
      if (!classification.retryable) {
        throw wrapped;
      }
      return null;
    }

    const rawContent = typeof choice?.message?.content === 'string' ? choice.message.content : '';
    const cleaned = stripThinkTags(rawContent);
    const rc = typeof choice?.message?.reasoning_content === 'string' ? choice.message.reasoning_content : '';
    const fr = choice?.finish_reason || 'unknown';

    // 🩺 响应侧日志（与请求侧配对）：收尾到底有没有拿到正文，一眼可见。
    console.log(
      `[Conclude] ${modelCfg.name} finish_reason=${fr} ` +
      `content=${rawContent.length}字 正文=${cleaned.length}字 ` +
      `reasoning_content=${rc.length}字`
    );

    if (cleaned) return cleaned;

    // 收尾仍然只有思考没有正文 → 降级
    if (rc.trim()) return buildDegradedAnswer(modelCfg, rc, fr);
    if (rawContent.trim()) return buildDegradedAnswer(modelCfg, rawContent, fr);
    console.warn(`[Conclude] ${modelCfg.name} 收尾响应完全为空（正文/思考均为 0 字）`);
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
 * 续写被 max_tokens 砍断的正文。
 *
 * 场景（dev.log 第 5632 行实证）：
 *   [DEBUG] finish_reason=length content=14628字 正文=58字 思考=14553字
 *   输出预算被思考吃光，正文只挤出 58 字就被砍断。
 *
 * 旧实现只在「正文完全为空」时才续写，正文非空（哪怕只有 58 字）
 * 一律当成功落库 —— 用户看到的就是「话说一半突然停了」。
 *
 * 做法：把已产出的半截正文当作 assistant 上下文回灌，
 * 要求它**接着写完**，不要重头再来、不要调用工具。
 *
 * 返回 null 表示续写失败，调用方应保留半截正文 + 追加截断提示。
 */
export async function requestContinueTruncated(
  modelCfg: any,
  historyMessages: any[],
  partialBody: string,
  signal: AbortSignal
): Promise<string | null> {
  const instruction =
    '你上一条回复被输出长度限制截断了（只写出了一部分）。' +
    '请**紧接着上面已写出的内容继续写完**，不要重新开始、不要重复已写过的部分、' +
    '不要调用任何工具，直接把剩余内容补完。';
  return concludeWithoutTools(modelCfg, historyMessages, partialBody || '', signal, instruction);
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
      '基于上面已经完成的调查，直接给出最终结论：已经确认了什么、改动了什么、还有哪些没做完。',
    'summary'
  );
}
