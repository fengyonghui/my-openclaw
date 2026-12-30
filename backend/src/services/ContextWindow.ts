/**
 * ContextWindow - 上下文窗口管理
 *
 * 提供默认的上下文窗口大小和根据模型配置获取上下文窗口的方法
 */

// 推理模型列表（与 OutputBudget.ts 保持一致）
const REASONING_MODELS = new Set([
  'MiniMax-M3',
  'mx27',
  'Qwen2.5-72B',
  'Claude-3.5',
  'Grok-3',
]);

// ============================================================
// 常量
// ============================================================

/**
 * 默认上下文窗口大小（tokens）
 * 适用于大多数模型
 */
export const DEFAULT_CONTEXT_WINDOW = 128000;

/**
 * 推理模型默认上下文窗口（tokens）
 * 推理模型通常支持更大的上下文窗口
 */
const REASONING_DEFAULT_CONTEXT_WINDOW = 256000;

// ============================================================
// 类型
// ============================================================

/**
 * 模型上下文窗口配置
 */
export interface ModelContextConfig {
  /** 模型 ID */
  id: string;
  /** 最大输出 token 数 */
  maxTokens?: number;
  /** 上下文窗口大小（tokens） */
  contextWindow?: number;
}

// ============================================================
// 函数
// ============================================================

/**
 * 根据模型配置获取上下文窗口大小
 * @param model - 模型配置
 * @returns 上下文窗口大小（tokens）
 */
export function getModelContextWindow(model: { id: string; maxTokens?: number; contextWindow?: number }): number {
  const modelId = model.id;
  const contextWindow = model.contextWindow;

  // 1. 如果模型配置了 contextWindow，使用配置值
  if (contextWindow) {
    return contextWindow;
  }

  // 2. 检查是否是推理模型
  if (REASONING_MODELS.has(modelId)) {
    // 推理模型默认使用更大的上下文窗口
    return REASONING_DEFAULT_CONTEXT_WINDOW;
  }

  // 3. 默认使用标准上下文窗口
  return DEFAULT_CONTEXT_WINDOW;
}


