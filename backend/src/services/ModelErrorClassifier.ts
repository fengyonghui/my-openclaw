/**
 * ModelErrorClassifier - 模型错误分类器
 *
 * 分类 HTTP 错误和模型响应错误，判断是否可重试
 */

/**
 * 错误分类结果
 */
export interface ModelErrorClassification {
  /** 是否可重试 */
  retryable: boolean;
  /** 建议重试次数 */
  maxRetries: number;
  /** 建议的重试延迟（毫秒） */
  retryDelayMs: number;
  /** 错误类型 */
  errorType: string;
}

/**
 * HTTP 错误
 */
interface HttpError extends Error {
  status?: number;
}

/**
 * 模型响应错误
 */
interface ModelResponseError extends Error {
  status?: number;
  message?: string;
  error?: {
    type?: string;
    message?: string;
    code?: string;
  };
}

/**
 * 分类模型错误
 * @param err - 错误对象
 * @param extra - 额外信息（可选）
 * @returns 分类结果
 */
export function classifyModelError(
  err: HttpError | ModelResponseError,
  extra?: { status?: number }
): ModelErrorClassification {
  const status = (err as HttpError).status || (extra?.status || 0);

  // ============================================================
  // 4xx 错误（客户端错误）
  // ============================================================

  // 400 Bad Request
  if (status === 400) {
    return {
      retryable: false,
      maxRetries: 0,
      retryDelayMs: 0,
      errorType: 'bad_request',
    };
  }

  // 401 Unauthorized
  if (status === 401) {
    return {
      retryable: false,
      maxRetries: 0,
      retryDelayMs: 0,
      errorType: 'unauthorized',
    };
  }

  // 403 Forbidden
  if (status === 403) {
    return {
      retryable: false,
      maxRetries: 0,
      retryDelayMs: 0,
      errorType: 'forbidden',
    };
  }

  // 404 Not Found
  if (status === 404) {
    return {
      retryable: false,
      maxRetries: 0,
      retryDelayMs: 0,
      errorType: 'not_found',
    };
  }

  // 409 Conflict
  if (status === 409) {
    return {
      retryable: false,
      maxRetries: 0,
      retryDelayMs: 0,
      errorType: 'conflict',
    };
  }

  // 422 Unprocessable Entity
  if (status === 422) {
    return {
      retryable: true,
      maxRetries: 2,
      retryDelayMs: 1000,
      errorType: 'unprocessable_entity',
    };
  }

  // 429 Too Many Requests
  if (status === 429) {
    return {
      retryable: true,
      maxRetries: 3,
      retryDelayMs: 5000,
      errorType: 'rate_limit',
    };
  }

  // ============================================================
  // 5xx 错误（服务器错误）
  // ============================================================

  // 500 Internal Server Error
  if (status === 500) {
    return {
      retryable: true,
      maxRetries: 3,
      retryDelayMs: 2000,
      errorType: 'internal_error',
    };
  }

  // 502 Bad Gateway
  if (status === 502) {
    return {
      retryable: true,
      maxRetries: 3,
      retryDelayMs: 2000,
      errorType: 'bad_gateway',
    };
  }

  // 503 Service Unavailable
  if (status === 503) {
    return {
      retryable: true,
      maxRetries: 3,
      retryDelayMs: 3000,
      errorType: 'service_unavailable',
    };
  }

  // 504 Gateway Timeout
  if (status === 504) {
    return {
      retryable: true,
      maxRetries: 3,
      retryDelayMs: 5000,
      errorType: 'gateway_timeout',
    };
  }

  // ============================================================
  // 自定义错误类型
  // ============================================================

  // 推理内容溢出（finish_reason=length）
  if (err.message?.includes('length') || err.message?.includes('limit')) {
    return {
      retryable: false,
      maxRetries: 0,
      retryDelayMs: 0,
      errorType: 'content_limit_exceeded',
    };
  }

  // Token 预算耗尽
  if (err.message?.includes('token') || err.message?.includes('budget')) {
    return {
      retryable: false,
      maxRetries: 0,
      retryDelayMs: 0,
      errorType: 'token_budget_exceeded',
    };
  }

  // 账户余额不足
  if (err.message?.includes('balance') || err.message?.includes('insufficient_balance')) {
    return {
      retryable: false,
      maxRetries: 0,
      retryDelayMs: 0,
      errorType: 'insufficient_balance',
    };
  }

  // 认证错误
  if (err.message?.includes('auth') || err.message?.includes('authentication')) {
    return {
      retryable: false,
      maxRetries: 0,
      retryDelayMs: 0,
      errorType: 'authentication_error',
    };
  }

  // 网络超时
  if (err.message?.includes('timeout') || (status >= 500 && status < 510)) {
    return {
      retryable: true,
      maxRetries: 3,
      retryDelayMs: 2000,
      errorType: 'timeout',
    };
  }

  // 其他未知错误
  return {
    retryable: true,
    maxRetries: 2,
    retryDelayMs: 1000,
    errorType: 'unknown',
  };
}
