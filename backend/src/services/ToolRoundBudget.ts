/**
 * ToolRoundBudget - 工具调用轮次预算管理
 *
 * 管理对话中工具调用的轮次限制，防止无限循环和上下文爆炸
 */

// ============================================================
// 类型定义
// ============================================================

/**
 * 工具轮次预算配置
 */
export interface ToolRoundBudgetConfig {
  /** 上下文窗口大小（tokens） */
  contextWindow: number;
  /** 当前已使用的 prompt tokens */
  promptTokens: number;
  /** 当前工具调用数量 */
  toolCount: number;
  /** 最后一次用户消息内容 */
  userMessage: string;
  /** 历史消息数量 */
  historyCount: number;
}

/**
 * 工具轮次预算结果
 */
export interface ToolRoundBudgetResult {
  /** 预算分配原因 */
  reason: string;
  /** 本轮允许的工具轮次数 */
  roundMax: number;
  /** 全局最大工具轮次数 */
  totalMax: number;
  /** 当前已使用的工具轮次数 */
  currentToolRounds: number;
  /** 预计剩余上下文空间（tokens） */
  estimatedRemainingTokens: number;
}

/**
 * 工具调用签名
 */
export interface ToolSignature {
  name: string;
  description: string;
  parameters: Record<string, { type: string; description: string }>;
}

// ============================================================
// 常量
// ============================================================

const DEFAULT_ROUND_MAX = 5;
const DEFAULT_TOTAL_MAX = 20;
const MAX_TOOL_CALLS_PER_ROUND = 10;

// ============================================================
// 函数
// ============================================================

/**
 * 构建工具调用签名
 * @param tools - 工具列表
 * @param toolCallIds - 已调用的工具 ID 列表
 * @returns 工具签名列表
 */
export function buildToolSignature(
  tools: Array<{ name: string; description: string; parameters: any }>,
  toolCallIds: string[]
): ToolSignature[] {
  const signatures: ToolSignature[] = [];
  
  for (const tool of tools) {
    const signature: ToolSignature = {
      name: tool.name,
      description: tool.description,
      parameters: {},
    };
    
    // 如果该工具被调用过，添加参数信息
    if (toolCallIds.includes(tool.name)) {
      if (tool.parameters && typeof tool.parameters === 'object') {
        for (const [paramName, paramDef] of Object.entries(tool.parameters)) {
          signature.parameters[paramName] = {
            type: typeof paramDef === 'object' ? (paramDef.type || 'string') : 'string',
            description: paramDef.description || `参数 ${paramName}`,
          };
        }
      }
    }
    
    signatures.push(signature);
  }
  
  return signatures;
}

/**
 * 计算工具调用的 token 估算
 * @param tools - 工具列表
 * @param toolCallIds - 已调用的工具 ID 列表
 * @returns 估算的 token 数
 */
function estimateToolTokens(
  tools: Array<{ name: string; description: string; parameters: any }>,
  toolCallIds: string[]
): number {
  let tokens = 0;
  
  for (const tool of tools) {
    if (toolCallIds.includes(tool.name)) {
      // 基础 token + 参数 token
      tokens += 50 + (tool.name.length * 2);
      
      // 如果有参数定义，估算参数 token
      if (tool.parameters && typeof tool.parameters === 'object') {
        for (const [_, paramDef] of Object.entries(tool.parameters)) {
          tokens += 10 + (paramDef.description?.length || 0);
        }
      }
    }
  }
  
  return tokens;
}

/**
 * 解决工具轮次预算
 * @param config - 预算配置
 * @returns 预算结果
 */
export function resolveRoundBudget(config: ToolRoundBudgetConfig): ToolRoundBudgetResult {
  const {
    contextWindow,
    promptTokens,
    toolCount,
    userMessage,
    historyCount,
  } = config;

  // 估算工具调用部分的 token
  const toolTokens = estimateToolTokens([], []);
  const totalTokens = promptTokens + toolTokens;
  const remainingTokens = contextWindow - totalTokens;

  // 估算历史消息和工具结果占用的空间
  const historyOverhead = historyCount * 100;
  const estimatedTotalUsage = totalTokens + historyOverhead + toolTokens * 2;

  // 计算剩余空间百分比
  const usagePercent = Math.min(100, (estimatedTotalUsage / contextWindow) * 100);

  // 决定本轮允许的工具轮次数
  let roundMax = DEFAULT_ROUND_MAX;
  let reason = '正常';

  // 如果剩余空间不足 50%，减少轮次数
  if (usagePercent >= 80) {
    roundMax = 1;
    reason = '上下文即将耗尽';
  } else if (usagePercent >= 60) {
    roundMax = 2;
    reason = '上下文空间紧张';
  } else if (usagePercent >= 40) {
    roundMax = 3;
    reason = '使用中等';
  }

  // 如果用户消息较长，减少轮次数
  const userMessageLength = userMessage.length;
  if (userMessageLength > 500 && usagePercent >= 70) {
    roundMax = 1;
    reason = '用户消息较长且上下文紧张';
  }

  // 如果工具调用较多，减少轮次数
  if (toolCount > 5) {
    roundMax = Math.max(1, roundMax - 1);
    if (roundMax < 2) {
      reason = '工具调用较多';
    }
  }

  // 确定全局最大轮次
  let totalMax = DEFAULT_TOTAL_MAX;
  if (usagePercent >= 85) {
    totalMax = 5;
  } else if (usagePercent >= 75) {
    totalMax = 10;
  } else if (usagePercent >= 60) {
    totalMax = 15;
  }

  return {
    reason,
    roundMax,
    totalMax,
    currentToolRounds: 0, // 初始为 0，实际运行时需要累加
    estimatedRemainingTokens: remainingTokens,
  };
}

/**
 * 工具轮次追踪器（简化版，用于管理工具调用轮次）
 */
export class RoundBudgetTracker {
  private totalToolRounds: number = 0;
  private currentRoundToolCalls: number = 0;
  private maxToolCallsPerRound: number = MAX_TOOL_CALLS_PER_ROUND;
  private toolRoundBudget: ToolRoundBudgetResult | null = null;

  constructor() {
    this.toolRoundBudget = resolveRoundBudget({
      contextWindow: 128000,
      promptTokens: 0,
      toolCount: 0,
      userMessage: '',
      historyCount: 0,
    });
  }

  /**
   * 开始新的一轮工具调用
   */
  startRound(): void {
    this.currentRoundToolCalls = 0;
  }

  /**
   * 记录一次工具调用
   */
  recordToolCall(): void {
    this.currentRoundToolCalls++;
    this.totalToolRounds++;
  }

  /**
   * 检查是否允许继续调用工具
   */
  canContinue(): boolean {
    if (this.toolRoundBudget === null) {
      return true;
    }

    return (
      this.currentRoundToolCalls < this.toolRoundBudget.roundMax &&
      this.totalToolRounds < this.toolRoundBudget.totalMax &&
      this.currentRoundToolCalls <= this.maxToolCallsPerRound
    );
  }

  /**
   * 获取当前预算状态
   */
  getStatus(): ToolRoundBudgetResult {
    return this.toolRoundBudget!;
  }

  /**
   * 重置预算
   */
  reset(): void {
    this.totalToolRounds = 0;
    this.currentRoundToolCalls = 0;
  }
}
