/**
 * think 标签常量与解析。
 *
 * ⚠️ 这里用拼接而不是字面量，是为了避免源码里的尖括号标签在编辑/写入链路里
 *    被当成标记吞掉（实测把正则啃坏导致编译失败）。
 *
 * 闭标签历史上写错过：`'[/think]'`（方括号）—— 后端和模型从来只吐
 * `<\/think>`（尖括号），于是 `lastIndexOf` 恒为 -1，
 * 整个思考块被当成正文渲染，用户看到的是「满屏自言自语、没有结论」。
 * 详见 backend/src/routes/chats/ModelResponseHelper.ts 的同名约定。
 */
export const START_THINK = '<' + 'think>';
export const END_THINK = '<' + '/think>';

export interface ParsedThinkContent {
  /** 思考块正文 */
  thinkContent: string;
  /** 思考块之后的正文 */
  body: string;
}

/**
 * 从一条 assistant 消息里拆出「思考块」和「正文」。
 *
 * 三种形态：
 *   1. 有完整标签对       → thinkContent = 中间内容，body = 闭标签之后
 *   2. 只有开标签（被 max_tokens 砍断）→ 整体当正文（保持旧行为）
 *   3. 没有 think 标签    → 整体当正文
 */
export function parseThinkContent(content: string): ParsedThinkContent {
  const src = content || '';
  const tIdx = src.lastIndexOf(END_THINK);
  const sIdx = src.indexOf(START_THINK);

  if (tIdx !== -1 && sIdx !== -1 && tIdx > sIdx) {
    return {
      thinkContent: src.slice(sIdx + START_THINK.length, tIdx).trim(),
      body: src.slice(tIdx + END_THINK.length).trimStart(),
    };
  }
  return { thinkContent: '', body: src };
}
