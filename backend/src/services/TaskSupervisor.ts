/**
 * TaskSupervisor - 任务执行协调器
 *
 * 管理 LLM 任务执行，包括自动续跑、超时控制、轮次限制等
 */

/**
 * 默认协调器配置
 */
export const DEFAULT_SUPERVISOR_CONFIG = {
  /** 最大自动续跑次数 */
  maxAutoContinues: 3,
  /** 全局最大工具轮次（保险丝） */
  maxTotalRounds: 300,
  /** 时间预算（毫秒） */
  timeBudgetMs: 60000,
  /** Token 预算（启用时显示） */
  tokenBudget: 'enabled',
  /** 进度检测窗口（毫秒） */
  progressWindow: 5000,
};

/**
 * 协调器配置
 */
export interface SupervisorConfig {
  /** 最大自动续跑次数 */
  maxAutoContinues: number;
  /** 全局最大工具轮次（保险丝） */
  maxTotalRounds: number;
  /** 时间预算（毫秒） */
  timeBudgetMs: number;
  /** Token 预算（启用时显示） */
  tokenBudget: 'enabled' | 'disabled' | number;
  /** 进度检测窗口（毫秒） */
  progressWindow: number;
}

/**
 * 从环境变量解析协调器配置
 */
export function resolveSupervisorConfigFromEnv(): SupervisorConfig {
  const envMaxTotalRounds = process.env.OPENCLAW_SUPERVISOR_MAX_TOTAL_ROUNDS;
  const envTimeBudget = process.env.OPENCLAW_SUPERVISOR_TIME_BUDGET_MS;
  const envTokenBudget = process.env.OPENCLAW_SUPERVISOR_TOKEN_BUDGET;

  return {
    ...DEFAULT_SUPERVISOR_CONFIG,
    maxAutoContinues: parseInt(process.env.OPENCLAW_SUPERVISOR_MAX_AUTO_CONTINES || '3'),
    maxTotalRounds: envMaxTotalRounds ? parseInt(envMaxTotalRounds) : DEFAULT_SUPERVISOR_CONFIG.maxTotalRounds,
    timeBudgetMs: envTimeBudget ? parseInt(envTimeBudget) : DEFAULT_SUPERVISOR_CONFIG.timeBudgetMs,
    tokenBudget: envTokenBudget || DEFAULT_SUPERVISOR_CONFIG.tokenBudget,
    progressWindow: parseInt(process.env.OPENCLAW_SUPERVISOR_PROGRESS_WINDOW_MS || '5000'),
  };
}

/**
 * 解析模型请求超时
 */
export function resolveModelRequestTimeoutMs(): number {
  const timeout = parseInt(process.env.OPENCLAW_MODEL_REQUEST_TIMEOUT_MS || '30000');
  return Math.max(5000, Math.min(120000, timeout));
}

/**
 * 任务执行结果状态
 */
export type SupervisorReason =
  | 'success'
  | 'max_rounds_exceeded'
  | 'time_budget_exceeded'
  | 'token_budget_exceeded'
  | 'progress_detected'
  | 'progress_window_timeout'
  | 'model_error';

/**
 * 任务执行结果
 */
export interface SupervisorResult {
  /** 执行状态 */
  status: SupervisorReason;
  /** 已使用的工具轮次 */
  toolRoundsUsed: number;
  /** 剩余时间（毫秒） */
  remainingTimeMs: number;
  /** 剩余 Token 数 */
  remainingTokens: number;
  /** 自动续跑次数 */
  autoContinuesUsed: number;
  /** 是否需要收尾 */
  needsConclusion: boolean;
  /** 收尾原因（可选） */
  conclusionReason?: string;
}

/**
 * 任务协调器
 */
export class TaskSupervisor {
  private config: SupervisorConfig;
  private toolRoundsUsed: number = 0;
  private autoContinuesUsed: number = 0;
  private startTime: number = 0;
  private lastProgress: number = 0;
  private needsConclusion: boolean = false;
  private conclusionReason: string | undefined;

  constructor(config: SupervisorConfig) {
    this.config = config;
    this.startTime = Date.now();
  }

  /**
   * 记录一次工具调用
   */
  recordToolCall(): void {
    this.toolRoundsUsed++;
    this.checkLimits();
  }

  /**
   * 检测是否有进展
   */
  detectProgress(): boolean {
    const elapsed = Date.now() - this.lastProgress;
    if (elapsed >= this.config.progressWindow) {
      this.lastProgress = Date.now();
      return true;
    }
    return false;
  }

  /**
   * 检查是否超过限制
   */
  private checkLimits(): void {
    // 检查轮次限制
    if (this.toolRoundsUsed >= this.config.maxTotalRounds) {
      this.needsConclusion = true;
      this.conclusionReason = 'max_rounds_exceeded';
    }
  }

  /**
   * 检查时间预算
   */
  private checkTimeBudget(): boolean {
    const elapsed = Date.now() - this.startTime;
    const remaining = Math.max(0, this.config.timeBudgetMs - elapsed);
    this.remainingTimeMs = remaining;

    if (elapsed >= this.config.timeBudgetMs) {
      this.needsConclusion = true;
      this.conclusionReason = 'time_budget_exceeded';
      return false;
    }

    return true;
  }

  /**
   * 检查 Token 预算
   */
  private checkTokenBudget(usedTokens: number): boolean {
    if (this.config.tokenBudget === 'enabled') {
      const remaining = Math.max(0, 200000 - usedTokens);
      this.remainingTokens = remaining;

      if (usedTokens >= 200000) {
        this.needsConclusion = true;
        this.conclusionReason = 'token_budget_exceeded';
        return false;
      }

      return true;
    }

    return true;
  }

  /**
   * 获取当前状态
   */
  getStatus(): SupervisorResult {
    this.checkTimeBudget();
    this.checkTokenBudget(this.toolRoundsUsed * 50); // 粗略估算

    return {
      status: this.needsConclusion ? this.conclusionReason || 'progress_window_timeout' : 'success',
      toolRoundsUsed: this.toolRoundsUsed,
      remainingTimeMs: this.remainingTimeMs,
      remainingTokens: this.remainingTokens,
      autoContinuesUsed: this.autoContinuesUsed,
      needsConclusion: this.needsConclusion,
      conclusionReason: this.conclusionReason,
    };
  }

  /**
   * 使用自动续跑
   */
  useAutoContinue(): boolean {
    if (this.autoContinuesUsed < this.config.maxAutoContinues) {
      this.autoContinuesUsed++;
      this.toolRoundsUsed++;
      return true;
    }
    return false;
  }

  /**
   * 重置
   */
  reset(): void {
    this.toolRoundsUsed = 0;
    this.autoContinuesUsed = 0;
    this.startTime = Date.now();
    this.lastProgress = Date.now();
    this.needsConclusion = false;
    this.conclusionReason = undefined;
  }
}
