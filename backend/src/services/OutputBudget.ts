/**
 * OutputBudget - 输出预算管理
 *
 * 管理 LLM 的输出 token 预算，防止推理过程耗尽预算导致正文为空
 */

// ============================================================
// 常量
// ============================================================

/** 默认最大 token 数（当模型未配置时） */
export const DEFAULT_MAX_TOKENS = 4096;

/** 推理模型的下限 token 数 */
const REASONING_MODEL_MIN_TOKENS = 16384;

/** 普通模型的下限 token 数 */
const NORMAL_MODEL_MIN_TOKENS = 4096;

// ============================================================
// 模型分类
// ============================================================

/** 推理模型列表（使用 reasoning_content 输出思考过程） */
const REASONING_MODELS = new Set([
  'MiniMax-M3',
  'mx27',
  'Qwen2.5-72B',
  'Claude-3.5',
  'Grok-3',
  // 这里添加所有使用 reasoning_content 的模型
]);

/** 支持 reasoning_content 的模型扩展列表 */
const REASONING_MODEL_EXTENSIONS = {
  'MiniMax-M3': true,  // 默认开启
};

// ============================================================
// 核心函数
// ============================================================

/**
 * 解析模型的输出预算
 * @param model - 模型配置
 * @param kind - 使用场景：'main'（主对话）、'short'（短上下文）、'summary'（摘要）
 * @param hasTools - 是否有工具调用（工具调用会消耗更多 token）
 * @returns 计算后的最大 token 数
 */
export function resolveMaxTokens({
  model,
  kind = 'main',
  hasTools = false,
}: {
  model: { id: string; maxTokens?: number; contextWindow?: number };
  kind?: 'main' | 'short' | 'summary';
  hasTools?: boolean;
}): number {
  const modelId = model.id;
  const configMaxTokens = model.maxTokens;
  const contextWindow = model.contextWindow;
  
  // 1. 如果模型配置了 maxTokens，优先使用配置值
  if (configMaxTokens) {
    return Math.min(configMaxTokens, contextWindow || 200000);
  }
  
  // 2. 如果模型配置了 contextWindow，使用 contextWindow 作为上限
  if (contextWindow) {
    // 推理模型需要更多空间给 reasoning_content
    const reasoningFactor = REASONING_MODELS.has(modelId) ? 2.0 : 1.0;
    return Math.floor(contextWindow * reasoningFactor);
  }
  
  // 3. 没有配置，使用默认值
  let baseTokens = DEFAULT_MAX_TOKENS;
  
  // 4. 根据模型类型调整
  if (REASONING_MODELS.has(modelId)) {
    // 推理模型需要更多空间
    baseTokens = REASONING_MODEL_MIN_TOKENS;
  } else {
    baseTokens = NORMAL_MODEL_MIN_TOKENS;
  }
  
  // 5. 根据场景调整
  if (kind === 'short') {
    // 短上下文场景减少预算
    baseTokens = Math.floor(baseTokens * 0.5);
  } else if (kind === 'summary') {
    // 摘要场景进一步减少
    baseTokens = Math.floor(baseTokens * 0.3);
  }
  
  // 6. 如果有工具调用，增加预算
  if (hasTools) {
    baseTokens = Math.floor(baseTokens * 1.3);
  }
  
  // 7. 确保最小值
  return Math.max(baseTokens, kind === 'short' ? 2048 : 4096);
}

/**
 * 描述模型的输出预算使用情况
 * @param model - 模型配置
 * @param kind - 使用场景
 * @param usedTokens - 已使用的 token 数
 * @returns 预算使用描述字符串
 */
export function describeBudget({
  model,
  kind = 'main',
  usedTokens = 0,
}: {
  model: { id: string; maxTokens?: number; contextWindow?: number };
  kind?: 'main' | 'short' | 'summary';
  usedTokens?: number;
}): string {
  const maxTokens = resolveMaxTokens({ model, kind });
  const usage = usedTokens || 0;
  const percentage = (usage / maxTokens) * 100;
  
  return `预算：${maxTokens} tokens，已使用：${usedTokens} (${(usage / maxTokens * 100).toFixed(1)}%)`;
}

/**
 * 应用推理努力（reasoning effort）
 * 根据模型类型调整推理内容的使用
 */
export function applyReasoningEffort(model: { id: string }): boolean {
  return REASONING_MODELS.has(model.id);
}
