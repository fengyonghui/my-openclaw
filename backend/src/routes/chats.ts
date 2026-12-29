/**
 * Chat Routes - 聊天路由
 * 
 * 使用模块化设计，将功能拆分到多个子模块中
 */

import { FastifyInstance } from 'fastify';
import { DbService } from '../services/DbService.js';
import { pruneContext, compactContext, getContextStats, getModelContextWindow, Message } from '../services/ContextManager.js';
import { buildToolList } from '../services/ToolDefinitions.js';
import { parseApiError, setModelRateLimited, calculateBackoff, isModelRateLimited, selectAvailableModel } from '../services/RateLimitHandler.js';
import { projectRuntimeManager } from '../services/ProjectRuntimeManager.js';
import { parseAttachments, buildMessageWithAttachments } from '../services/FileParserService.js';
import {
  stripThinkTags,
  extractThinkContent,
  buildDegradedAnswer,
  requestFinalConclusion,
  requestSummaryWithoutTools,
} from './chats/ModelResponseHelper.js';
import {
  readChat,
  writeChatDual,
  appendMessageDual,
  truncateMessagesDual,
  truncateMessagesAfterDual,
  updateMessageDual,
  deleteChatDual,
  createChatDual,
  listChatsForProject,
} from './chats/ChatStorageHelper.js';

// 导入模块化组件
import {
  setAbortController,
  clearAbortController,
  stopChat,
  saveToMemoryFile,
  loadMemoryFile,
  executeToolCall,
  buildSystemMessage,
  transformMessage,
  buildHistoryMessages,
  compactRunningContext,
  estimateTextTokens,
  flattenContent,
  cleanMentions,
  makeModelRequest,
  extractToolCalls,
  type ToolCall,
  type Message as ChatMessage
} from './chats/index.js';

/**
 * 共享 LLM 流式响应管道
 * - /send 在保存用户消息后调用
 * - /resend 在截断用户消息之后的回复后调用
 *
 * 假设：用户消息已在 DB 中（send 保存 / resend 截断后保留），
 * 调用方需自行设置 reply.raw 为 SSE 模式之前不要写入任何字节。
 */
async function runChatLLMStream(chatId: string, reply: any): Promise<void> {
  // 设置 SSE 响应头
  reply.raw.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  reply.raw.setHeader('Cache-Control', 'no-cache');
  reply.raw.setHeader('Connection', 'keep-alive');
  reply.raw.setHeader('Access-Control-Allow-Origin', '*');
  reply.raw.write(`data: ${JSON.stringify({ chunk: '' })}\n\n`);

  // 创建 AbortController
  const abortController = new AbortController();
  setAbortController(chatId, abortController);

  const onAbort = () => {
    console.log(`[SSE Stop] Chat ${chatId} aborted by user`);
    try {
      reply.raw.write(`data: ${JSON.stringify({ chunk: '\n\n⏹️ 已停止生成' })}\n\n`);
      reply.raw.write(`data: [DONE]\n\n`);
      reply.raw.end();
    } catch {}
  };
  abortController.signal.addEventListener('abort', onAbort);

  let fullAssistantContent = '';
  // catch 分支（失败消息落库）也要用到项目 ID —— project 是在 try 内声明的，
  // catch 看不到，所以这里单独兜一个变量
  let resolvedProjectId: string | undefined;

  try {
    // 性能优化 (2026-09-12): 先用快速路径读 chat 拿到 projectId，
    // 避免 DbService.getChats() 加载整个 130MB db.json
    const chat = await readChat(chatId);
    if (!chat) throw new Error('会话不存在');
    resolvedProjectId = chat.projectId;
    const workspace = await DbService.getProjectWorkspace(chat.projectId);
    const project = workspace ? await DbService.getProject(chat.projectId) : null;
    const allModels = await DbService.getModels();

    if (!project) throw new Error('未找到所属项目');
    if (!allModels || allModels.length === 0) throw new Error('系统中未配置任何模型');

    // 获取项目的 Agent 和技能配置
    const enabledAgentIds = project?.enabledAgentIds || [];
    const allGlobalAgents = await DbService.getAgents();
    const projectPrivateAgents = project?.projectAgents || [];
    const allProjectAgents = [
      ...allGlobalAgents.filter(a => enabledAgentIds.includes(a.id)),
      ...projectPrivateAgents
    ];

    const coordinatorAgentId = project?.coordinatorAgentId || chat?.agentId || '1';
    const coordinatorAgent = allProjectAgents.find((a: any) => String(a.id) === String(coordinatorAgentId));

    const enabledSkillIds = project?.enabledSkillIds || [];
    const allGlobalSkills = await DbService.getGlobalSkills();
    const globalProjectSkills = allGlobalSkills.filter(s => enabledSkillIds.includes(s.id));
    const projectPrivateSkills = project?.projectSkills || [];
    const allEnabledSkills = [...globalProjectSkills, ...projectPrivateSkills];

    // 构建系统消息
    const systemMessage = buildSystemMessage({
      project,
      coordinatorAgent,
      allProjectAgents,
      allEnabledSkills
    });

    // 构建工具列表
    const tools = buildToolList(project, allProjectAgents, coordinatorAgentId, allEnabledSkills);

    // 获取聊天历史（chat 已通过 readChat 读出，messages 在 chat 上）
    const historyMessages = chat.messages || [];

    // ── 构建模型队列（必须先于历史构建：历史 token 预算依赖主模型的上下文窗口）──
    const activeModelId = chat?.modelId || project?.defaultModel;
    const primaryModel = allModels.find(m => m.id === activeModelId) || allModels[0];

    // 备用模型：按优先级挑选，并跳过处于 429 冷却期的模型。
    // 旧实现是 allModels.filter(...).slice(0, 2) —— 永远取 db.json 里的前两个，
    // 哪怕它们刚刚 429 / 额度耗尽，切换过去也只是换一个死路。
    const excludedModelIds: string[] = [primaryModel.id];
    const fallbackModels: any[] = [];
    for (let i = 0; i < 2; i++) {
      const next = selectAvailableModel(allModels as any, excludedModelIds);
      if (!next) break;
      fallbackModels.push(next);
      excludedModelIds.push(next.id);
    }
    const modelsToTry = [primaryModel, ...fallbackModels];
    console.log(`[Model] 主模型=${primaryModel.name} 备用链=${fallbackModels.map((m: any) => m.name).join(', ') || '(无)'}`);

    const sysPromptTokens = estimateTextTokens(flattenContent(systemMessage?.content));

    // ── 上下文预算：按「当前正在用的那个模型」的真实窗口算 ──
    // 历史备注 (2026-12-22)：这里的预算曾被写成常量 100，导致 slidingWindow
    //   的 budgetForRest 恒为负 → 永远走 "budget exhausted" 兜底分支。已恢复动态计算。
    // Bug 修复 (2026-12-25)：
    //   ① 原来只按 primaryModel 算一次预算，切到备用模型不重算 ——
    //      备用窗口更小就必然被打回 "context window exceeds limit"。
    //      （实测队列 MiniMax-M2.5-highspeed ≈ 196608、MiniMax-M3 ≈ 385000，差 2 倍；
    //        未配置的模型兜底成 maxTokens*4 = 16384，差 12 倍）
    //   ② 工具 schema（实测 10 个工具，约 3K tokens）每轮都在传，却完全没算进预算。
    //   ③ 预算要扣掉 max_tokens —— 上游是按 prompt + completion 一起算窗口的。
    const toolsTokens = estimateTextTokens(JSON.stringify(tools || []));

    /** 某个模型的整包请求预算（finalMessages 含 system，不含 tools schema） */
    const budgetFor = (m: any) =>
      Math.max(
        getModelContextWindow(m) - toolsTokens - (m.maxTokens || 8192) - 4_000,
        4_000
      );

    const requestBudgetInitial = budgetFor(primaryModel);
    let requestBudget = requestBudgetInitial;
    // 建历史时先按主模型预算；进模型循环后会按各自窗口重算并重新压缩
    const historyBudget = Math.max(requestBudgetInitial - sysPromptTokens, 2_000);
    console.log(
      `[Context] 主模型=${primaryModel.name} ` +
      `window=${getModelContextWindow(primaryModel)} sysPromptTokens=${sysPromptTokens} ` +
      `toolsTokens=${toolsTokens} maxTokens=${primaryModel.maxTokens || 8192} ` +
      `requestBudget=${requestBudgetInitial} historyBudget=${historyBudget}`
    );

    // 构建消息
    let apiMessages = buildHistoryMessages(historyMessages, historyBudget, 2);

    // 上下文管理
    const prunedMessages = pruneContext(apiMessages as Message[], {
      contextWindow: getModelContextWindow(primaryModel),
      keepLastAssistants: 3,
      softTrimMaxChars: 4000,
      softTrimHeadChars: 1500,
      softTrimTailChars: 1500
    });

    const contextStats = getContextStats(prunedMessages as Message[]);
    console.log(`[Context] Messages: ${contextStats.messageCount}, Tokens: ~${contextStats.estimatedTokens}`);

    if (contextStats.needsCompaction) {
      const { compacted } = await compactContext(prunedMessages as Message[]);
      apiMessages = compacted as any[];
    }

    // 发送请求
    const finalMessages = [systemMessage, ...apiMessages];

    let success = false;
    let lastError = '';
    let pickedModelCfg: any = null;
    let aborted = false;
    const MAX_RETRIES = 3;

    // 🛡️ edit_file 死循环防护：连续 3 次返回"无变化"时直接终止
    // 历史 bug: 旧逻辑 break 后 LoopGuard 重启循环 → LLM 再次生成相同参数 → 无限循环
    // 每轮 148 条消息 × ~5K token → 快速耗尽 Token 计划 → 所有模型 429
    let editFileStuckCount = 0;
    const EDIT_FILE_STUCK_THRESHOLD = 3;

    // 工具轮次上限。
    // MAX_TOOL_ROUNDS 是**单个模型**的上限，MAX_TOTAL_TOOL_ROUNDS 是**整条模型链**的上限
    // —— 只有前者的话，3 个模型可以各跑满，等于没封顶。
    //
    // 取值依据（2026-12-25 现场）：那条「分析 review_time 早 8 小时」的正常任务
    // 实际用了 36 轮工具调用才得出结论，所以单模型上限必须 > 36；
    // 而封顶前它是**没有上限**的（guard 每轮重置），可以一路跑到上下文炸。
    const MAX_TOOL_ROUNDS = 40;
    const MAX_TOTAL_TOOL_ROUNDS = 60;
    let totalToolRounds = 0;

    for (const modelCfg of modelsToTry) {
      if (success) break;

      // 全局轮次已打满 → 不再开新模型（否则 3 个模型 × 30 轮 = 90 次调用）
      if (totalToolRounds >= MAX_TOTAL_TOOL_ROUNDS) {
        console.warn(`[Coord] 全局工具轮次已达上限 (${MAX_TOTAL_TOOL_ROUNDS})，跳过 ${modelCfg.name}`);
        break;
      }

      // 备用模型若正处于 429 冷却期，直接跳过。
      // 主模型不做此判断 —— 用户可能就是想用它，且冷却期内的错误有专门的提示。
      if (modelCfg.id !== primaryModel.id) {
        const cooling = isModelRateLimited(modelCfg.id);
        if (cooling?.isRateLimited) {
          console.log(`[Model Skip] ${modelCfg.name} 处于限流冷却中（至 ${cooling.resetTime?.toISOString()}），跳过`);
          continue;
        }
      }

      console.log(`[Model Try] Using Model: ${modelCfg.name} (${modelCfg.modelId})`);
      const apiUrl = `${modelCfg.baseUrl.replace(/\/+$/, '')}/chat/completions`;

      // ★ 按**这个模型自己的窗口**重算预算。
      // 切换模型不重算是原来「备用模型也超限」的直接原因
      // （实测 M2.5-highspeed 窗口 ≈196608、M3 ≈385000，差 2 倍）。
      requestBudget = budgetFor(modelCfg);

      // 切换过来的上下文可能是上一个模型攒出来的，按新窗口立刻压一遍。
      // 不压的话「主模型超限 → 切备用 → 备用拿同一份更大的 payload → 继续超限」
      // 就是日志里三个模型全灭的路径。
      {
        const rebudget = compactRunningContext(finalMessages as Message[], {
          maxTokens: requestBudget,
          keepRecentRounds: 3,
          preserveHeadCount: 2,
        });
        if (rebudget.messages !== finalMessages) {
          finalMessages.length = 0;
          finalMessages.push(...(rebudget.messages as any[]));
        }
      }

      let modelRetryCount = 0;
      let currentModelSuccess = false;

      // 🛡️ 工具轮次上限必须**跨重试累计**，不能每轮重新归零。
      // 旧实现把 `let guard = 0` 写在外层 while 里面：内层 while(guard<8) 跑满 8 轮后
      // 「正常退出」（没抛异常 → modelRetryCount 不 ++，currentModelSuccess 仍是 false），
      // 外层条件 `modelRetryCount < 3 && !currentModelSuccess` 于是仍然成立
      // → 重新进入 → guard 又变回 0。结果就是**根本封顶不住**：
      // 实测单条请求跑了 37 次模型调用 / 51 次工具执行，messages 40 → 127，耗时 526 秒。
      const roundCap = Math.min(MAX_TOOL_ROUNDS, MAX_TOTAL_TOOL_ROUNDS - totalToolRounds);
      let toolRounds = 0;

      while (modelRetryCount < MAX_RETRIES && !currentModelSuccess && toolRounds < roundCap) {
        try {
          while (toolRounds < roundCap) {
            toolRounds++;
            totalToolRounds++;
            const reqBody: any = {
              model: modelCfg.modelId,
              messages: finalMessages,
              stream: false,
              max_tokens: modelCfg.maxTokens || 8192,
              temperature: modelCfg.temperature || 0.7
            };

            if (tools.length > 0) {
              reqBody.tools = tools;
              reqBody.tool_choice = 'auto';
            }

            console.log('');
            console.log('═'.repeat(60));
            console.log('🤖 MODEL REQUEST');
            console.log('═'.repeat(60));
            console.log(` Model: ${modelCfg.name} (${modelCfg.modelId})`);
            console.log(` API URL: ${apiUrl}`);
            console.log(` Messages: ${finalMessages.length}`);
            console.log(` Tools: ${tools.length > 0 ? tools.length : 'none'}`);
            console.log('═'.repeat(60));
            console.log('');

            const res = await fetch(apiUrl, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${modelCfg.apiKey}`
              },
              body: JSON.stringify(reqBody),
              signal: abortController.signal
            });

            if (!res.ok) {
              const errText = await res.text();
              throw new Error(`HTTP ${res.status}: ${errText.slice(0, 100)}`);
            }

            const data: any = await res.json();
            const choice = data.choices?.[0];
            const message = choice?.message || {};
            const toolCalls = extractToolCalls(choice);

            // 🛡️ 代理错误包装检测（Bug #24）：glue proxy 把上游错误（402 额度耗尽 /
            // 503 auth_unavailable / 429 限流）包成 HTTP 200 + 错误 JSON（无 choices）。
            // 之前 res.ok=true 就当成功解析 → choice undefined → message {} →
            // fullAssistantContent='' → success=true 但什么都不写 → SSE 空响应静默结束。
            // 必须识别这种形态并 throw，走模型切换重试链（failover 到可用模型）。
            if (!choice) {
              const errInfo = data?.error || {};
              const providerMsg = typeof errInfo.message === 'string'
                ? errInfo.message.slice(0, 200)
                : JSON.stringify(data).slice(0, 200);
              throw new Error(`模型通道返回错误（无 choices）: ${providerMsg}`);
            }

            if (toolCalls.length > 0) {
              // 处理工具调用
              console.log(`[DEBUG] Processing ${toolCalls.length} tool call(s)`);

              reply.raw.write(`data: ${JSON.stringify({
                type: 'tool_call',
                toolCalls: toolCalls.map((tc: any) => ({
                  id: tc.id,
                  name: tc.function?.name,
                  arguments: tc.function?.arguments
                }))
              })}\n\n`);

              // 回灌给模型的 assistant 消息**必须剥掉思考原文**。
              // MiniMax 推理模型一轮能吐 1.6~3.3 万字思考，原样 push 进
              // finalMessages 后每轮都在重复回灌：既是上下文爆炸的主因，
              // 又会让模型「接着上次的推理继续想」→ 再次烧光输出预算。
              // tool_call 的 XML 标记位于闭合标签之后，stripThinkTags 不会误删。
              const assistantRaw = typeof message.content === 'string' ? message.content : '';
              const assistantBody = stripThinkTags(assistantRaw);
              finalMessages.push({
                role: 'assistant',
                // 与 stripThinkingFromHistory 同一约定：剥完为空时给占位说明，
                // 避免出现「空 content + tool_calls」这种上游可能拒掉的形态
                content: assistantBody || (assistantRaw.trim() ? '[本轮仅输出思考过程]' : ''),
                tool_calls: toolCalls
              });

              for (const toolCall of toolCalls) {
                let toolResult: any;
                try {
                  toolResult = await executeToolCall(project, toolCall, allProjectAgents, allEnabledSkills, reply);
                } catch (err: any) {
                  toolResult = { error: err.message };
                }

                reply.raw.write(`data: ${JSON.stringify({
                  type: 'tool_result',
                  toolCallId: toolCall.id,
                  toolName: toolCall.function?.name,
                  result: toolResult
                })}\n\n`);

                finalMessages.push({
                  role: 'tool',
                  tool_call_id: toolCall.id,
                  content: JSON.stringify(toolResult)
                });

                // 跟踪 edit_file 无变化错误（连续触发 → 终止循环）
                const errMsg: string = typeof toolResult?.error === 'string' ? toolResult.error : '';
                const isEditFileStuck = toolCall.function?.name === 'edit_file' &&
                  errMsg.includes('替换未产生任何变化') &&
                  errMsg.includes('oldText 和 newText 相同');
                if (isEditFileStuck) {
                  editFileStuckCount++;
                } else {
                  editFileStuckCount = 0;
                }
              }

              // 🛡️ edit_file 死循环防护：达到阈值时终止所有模型循环
              if (editFileStuckCount >= EDIT_FILE_STUCK_THRESHOLD) {
                console.warn(`[Coord] edit_file 连续 ${editFileStuckCount} 次返回"无变化"，终止循环`);
                reply.raw.write(`data: ${JSON.stringify({
                  chunk: '\n\n⚠️ 编辑失败：连续多次尝试修改文件但未产生任何变化。请重新读取文件后确认内容。',
                  suggestion: '建议：1) 先用 read_file 确认文件当前内容 2) 再调用 edit_file 并提供准确的 oldText 3) 或改用 write_file 重写整个文件'
                })}\n\n`);
                // 跳出所有模型循环：置 success/currentModelSuccess + break 工具轮次循环
                success = true;
                currentModelSuccess = true;
                pickedModelCfg = modelCfg;
                fullAssistantContent = '';
                break;
              }

              // 🛡️ 每轮工具调用后重新压缩上下文。
              // 以前 buildHistoryMessages / pruneContext 只在**进循环前**跑一次，
              // 循环里只 push 不裁 → 上下文单调涨到 127 条 → 上游打回
              // "context window exceeds limit"，然后 3 次重试发的是**同一份**
              // 超限 payload（必然同样失败），再切备用模型继续涨。
              const compacted = compactRunningContext(finalMessages as Message[], {
                maxTokens: requestBudget,
                keepRecentRounds: 3,
                preserveHeadCount: 2,
              });
              if (compacted.messages !== finalMessages) {
                finalMessages.length = 0;
                finalMessages.push(...(compacted.messages as any[]));
              }

              continue;
            }

            // 获取最终响应
            const rawContent = typeof message.content === 'string' ? message.content : '';
            const reasoning = typeof message.reasoning_content === 'string' ? message.reasoning_content : '';
            const finishReason = choice?.finish_reason || '';

            // ★ 判空必须看**剥掉思考块之后的正文**，不能看 rawContent。
            // Bug #26 只处理了「content 完全为空」，但走 proxy 的 MiniMax-M3
            // 是把推理折进 content 的：实测一条响应 16443 字符里
            // 16441 字符是思考块，正文只剩 2 个空白字符。
            // rawContent.trim() 非空 → 旧代码当成成功直接落库，
            // 用户看到的就是「模型自言自语了一大段思考然后没了」。
            const bodyContent = stripThinkTags(rawContent);
            const thinkingSource = [reasoning, extractThinkContent(rawContent)]
              .find((s) => (s || '').trim()) || '';

            console.log(
              `[DEBUG] finish_reason=${finishReason || 'unknown'} ` +
              `content=${rawContent.length}字 正文=${bodyContent.length}字 ` +
              `思考=${thinkingSource.length}字`
            );

            if (!bodyContent.trim()) {
              // ── 空正文 ──
              // 两种形态，根因同一个：输出预算被思考吃光（finish_reason=length）
              //   A. content 为空，推理在 reasoning_content（MiniMax-M4 直连）
              //   B. content 只有  块，正文为空（MiniMax-M3 走 glue proxy）
              // 旧实现直接 fullAssistantContent='' + success=true → SSE 只发 [DONE]，
              // 而且空回复不落库 → 重发只会重放同一份上下文，永远复现同样的空回复。
              if (thinkingSource.trim()) {
                console.warn(
                  `[Model] ${modelCfg.name} 返回空正文（正文=${bodyContent.length}字, ` +
                  `思考=${thinkingSource.length}字, finish_reason=${finishReason || 'unknown'}），尝试续写最终结论`
                );
                const continued = await requestFinalConclusion(
                  modelCfg, finalMessages, thinkingSource, abortController.signal
                );
                fullAssistantContent = continued || buildDegradedAnswer(modelCfg, thinkingSource, finishReason);
              } else {
                // 连思考内容都没有 → 视为该模型失败，交给模型切换链
                throw new Error(`模型返回空正文（finish_reason=${finishReason || 'unknown'}）`);
              }
            } else {
              // 有正文：保留原始 content（含思考块），前端 ThinkBlock 依赖它做折叠展示
              fullAssistantContent = rawContent;
            }
            success = true;
            currentModelSuccess = true;
            pickedModelCfg = modelCfg;
            console.log(`[DEBUG] Response content: ${fullAssistantContent?.slice(0, 200)}`);
            break;
          }

          // ── 工具轮次上限触发 ──
          // 走到这里说明 toolRounds 打满本轮上限，模型一直在调工具、
          // 没给出结论。切到下一个模型重跑一遍同样的活大概率还是打转
          // （上下文里的东西它已经看过了），所以就地收尾：
          // 不带 tools 再问一次，让它把已经查到的结果讲完。
          if (toolRounds >= roundCap && !currentModelSuccess && !aborted) {
            console.warn(
              `[Coord] 工具轮次达上限 (${toolRounds}/${roundCap})，请求模型收尾总结（不再调用工具）`
            );
            const summary = await requestSummaryWithoutTools(
              modelCfg, finalMessages, abortController.signal
            );
            if (summary) {
              fullAssistantContent = summary;
              success = true;
              currentModelSuccess = true;
              pickedModelCfg = modelCfg;
              break;
            }
            // 收尾也失败 → 明确告诉用户发生了什么，而不是静默 [DONE]
            fullAssistantContent =
              `⚠️ 工具调用轮次已达上限 (${roundCap})，模型未能给出最终结论。` +
              `已完成的工具调用结果保留在上面的对话记录中，可直接查看。`;
            success = true;
            currentModelSuccess = true;
            pickedModelCfg = modelCfg;
            break;
          }
        } catch (err: any) {
          // 🛑 用户中止：立即跳出整条重试链，不再重试、不再退避等待。
          // 旧实现把 AbortError 当成「模型故障」→ 每个模型重试 3 次、每次还 sleep 指数退避，
          // 于是「停止」按钮要等十几秒才真正停下来；
          // 实测日志里 136 条 [Model Fail] 有 107 条是 aborted，15 条 [SSE Error Final] 有 12 条是 aborted。
          if (err?.name === 'AbortError' || /abort/i.test(err?.message || '')) {
            console.log(`[Model] ${modelCfg.name} 被用户中止，跳过重试并退出模型链`);
            lastError = err.message;
            aborted = true;
            break;
          }

          modelRetryCount++;
          console.error(`[Model Fail] ${modelCfg.name} failed (attempt ${modelRetryCount}/${MAX_RETRIES}): ${err.message}`);
          lastError = err.message;

          // --- 上下文超限：重试前先把上下文砍小，别发同一份超限 payload ---
          // 旧实现对 "context window exceeds limit" 一视同仁地退避重试 3 次，
          // 而重试发的还是**同一份**超限请求（finalMessages 一个字没变），
          // 所以 3 次必然 3 次同样失败（实测日志里连续三条一样的报错），
          // 白等 2s + 4s，然后才切模型，而切换后上下文还是超的。
          // 现在：识别超限 → 立刻按更小的预算重压上下文 → 再重试。
          if (/context window/i.test(err.message || '')) {
            const shrunk = compactRunningContext(finalMessages as Message[], {
              maxTokens: Math.max(Math.floor(requestBudget / 2), 4_000),
              keepRecentRounds: 2,
              preserveHeadCount: 1,
              oldToolMaxChars: 600,
              recentToolMaxChars: 4_000,
            });
            if (shrunk.messages !== finalMessages) {
              finalMessages.length = 0;
              finalMessages.push(...(shrunk.messages as any[]));
            }
            console.warn(
              `[Model] ${modelCfg.name} 上下文超限，已压缩至 ~${shrunk.tokensAfter} tokens 后重试`
            );
          }

          // --- 429 错误专门处理 ---
          const rateLimitInfo = parseApiError(err);
          if (rateLimitInfo?.isRateLimited) {
            setModelRateLimited(modelCfg.id, rateLimitInfo);
            console.log(`[429] ${modelCfg.name} rate limited. Reset at: ${rateLimitInfo.resetTime?.toISOString()}`);

            reply.raw.write(`data: ${JSON.stringify({
              type: 'rate_limit',
              model: modelCfg.name,
              retryAfter: rateLimitInfo.retryAfter,
              message: `⚠️ 模型 ${modelCfg.name} 触发限流，正在切换备用模型...`
            })}\n\n`);

            const waitTime = rateLimitInfo.retryAfter
              ? rateLimitInfo.retryAfter * 1000
              : calculateBackoff(modelRetryCount);

            if (modelRetryCount < MAX_RETRIES) {
              console.log(`[Model] Waiting ${waitTime / 1000}s before retry...`);
              await new Promise(resolve => setTimeout(resolve, Math.min(waitTime, 30000)));
            }
          } else {
            if (modelRetryCount < MAX_RETRIES) {
              const backoff = calculateBackoff(modelRetryCount);
              console.log(`[Model] Retrying ${modelCfg.name} in ${backoff}ms...`);
              await new Promise(resolve => setTimeout(resolve, backoff));
            }
          }
        }
      }

      // 用户中止后不再尝试后续模型
      if (aborted) break;
    }

    if (aborted) {
      // 交给外层 catch 走「已停止」分支，不要当成模型故障抛「所有模型均不可用」
      const abortErr: any = new Error('用户中止生成');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    if (!success || !pickedModelCfg) {
      throw new Error(`所有模型均不可用。最后错误: ${lastError}`);
    }

    // 模型切换通知（双写 db.json + 项目文件）
    if (pickedModelCfg.id !== activeModelId) {
      console.log(`[Model Switch] Notifying UI: ${pickedModelCfg.name}`);
      reply.raw.write(`data: ${JSON.stringify({
        info: `已自动切换至备用模型: ${pickedModelCfg.name}`,
        switchedModelId: pickedModelCfg.id
      })}\n\n`);

      // 通过快速路径读最新 chat，再双写更新 modelId（传入 projectId 跳过全表查）
      const chatToUpdate = await readChat(chatId, project?.id);
      if (chatToUpdate) {
        chatToUpdate.modelId = pickedModelCfg.id;
        await writeChatDual(chatToUpdate);
      }
    }

    // 发送最终响应（双写 db.json + 项目文件）
    if (fullAssistantContent) {
      reply.raw.write(`data: ${JSON.stringify({ chunk: fullAssistantContent })}\n\n`);
      await appendMessageDual(chatId, {
        role: 'assistant',
        content: fullAssistantContent
      }, project?.id);
    } else {
      // 🛡️ 空响应兜底（Bug #24 配套）：所有模型循环结束仍无内容时，
      // 不能静默 [DONE]（用户看到「停止响应」却不知道原因）。
      // 场景：模型返回 reasoning_content 但 content 空 / 空字符串。
      //
      // Bug 修复 (2026-12-22)：这条兜底消息**必须落库**。
      //   旧实现只写 SSE、不落库 → ① 刷新页面后这一轮什么都不剩（看起来像「回复凭空消失」）
      //   ② 对话状态不前进，用户点「重发」重放的是同一份上下文 → 必然复现同样的空回复。
      const emptyMsg = `\n\n⚠️ 模型未返回内容（${pickedModelCfg?.name || '未知模型'}）。` +
        `可能原因：模型额度耗尽 / 通道限流 / 模型只输出了思考过程。请切换模型或稍后重试。`;
      reply.raw.write(`data: ${JSON.stringify({ chunk: emptyMsg })}\n\n`);
      await appendMessageDual(chatId, {
        role: 'assistant',
        content: emptyMsg
      }, project?.id);
    }

    reply.raw.write(`data: [DONE]\n\n`);

  } catch (err: any) {
    console.error('[SSE Error Final]', err.message);

    if (err.name === 'AbortError' || err.message?.includes('aborted')) {
      console.log(`[SSE] Chat ${chatId} was stopped by user`);
    } else {
      const failMsg = `\n\n❌ 彻底失败: ${err.message}`;
      reply.raw.write(`data: ${JSON.stringify({ chunk: failMsg })}\n\n`);
      reply.raw.write(`data: [DONE]\n\n`);
      // 落库：否则刷新页面后这一轮什么都不剩，用户看到的就是「回复凭空消失」。
      // 落库后对话状态也向前推进，重发不会停在同一个坏状态上。
      try {
        await appendMessageDual(chatId, { role: 'assistant', content: failMsg }, resolvedProjectId);
      } catch (persistErr: any) {
        console.warn(`[SSE] 失败消息落库失败: ${persistErr.message}`);
      }
    }
  } finally {
    abortController.signal.removeEventListener('abort', onAbort);
    clearAbortController(chatId);
    try { reply.raw.end(); } catch {}
  }
}

export async function ChatRoutes(fastify: FastifyInstance) {
  // ============================================
  // GET / - 获取聊天列表
  // 性能优化：项目文件优先 + db.json 合并（替代 DbService.getChats() 全量加载 130MB）
  // ============================================
  fastify.get('/', async (request) => {
    const { projectId } = request.query as { projectId?: string };
    if (!projectId) {
      // 无 projectId 时回退到原 DbService 路径（兼容调用）
      return await DbService.getChats();
    }
    return await listChatsForProject(projectId);
  });

  // ============================================
  // GET /:id - 获取单个聊天
  // 性能优化：项目文件优先 → db.json 回退（130MB→单文件，~38 倍加速）
  // ============================================
  fastify.get('/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const { projectId: queryProjectId } = request.query as any;
    const chat = await readChat(id, queryProjectId);
    if (!chat) return reply.code(404).send({ error: '会话不存在' });
    return chat;
  });

  // ============================================
  // GET /:id/status - 查询会话实时状态（前端轮询用）
  // 返回：exists / streaming / lastActivity / stale
  // - exists: 会话是否在运行时管理器中存在
  // - streaming: 是否正在流式生成
  // - lastActivity: 最后活动时间戳（毫秒）
  // - stale: 流式状态超过 STREAMING_STALE_MS 视为卡死
  // 与前端 chat-hooks.ts 的 STREAMING_STALE_MS 保持一致（5 分钟）
  // ============================================
  fastify.get('/:id/status', async (request) => {
    const { id } = request.params as { id: string };
    const session = projectRuntimeManager.getChatSession(id);
    if (!session) {
      return { exists: false, streaming: false, lastActivity: 0, stale: false };
    }
    const STREAMING_STALE_MS = 5 * 60 * 1000;
    const lastActivity = session.lastActiveAt;
    const isStreaming = session.status === 'streaming';
    const stale = isStreaming && Date.now() - lastActivity > STREAMING_STALE_MS;
    return { exists: true, streaming: isStreaming, lastActivity, stale };
  });

  // ============================================
  // PATCH /:id - 更新聊天（双写：db.json + 项目文件）
  // ============================================
  fastify.patch('/:id', async (request) => {
    const { id } = request.params as { id: string };
    const { projectId: queryProjectId, ...updates } = request.body as any;
    // 先走快速路径读出当前会话
    const current = await readChat(id, queryProjectId);
    if (!current) return null;
    Object.assign(current, updates);
    return await writeChatDual(current);
  });

  // ============================================
  // POST / - 创建聊天（双写：db.json + 项目文件）
  // ============================================
  fastify.post('/', async (request) => {
    const { projectId, title, agentId, modelId } = request.body as any;
    return await createChatDual({ projectId, title, agentId, modelId });
  });

  // ============================================
  // DELETE /:id - 删除聊天（双源：db.json + 项目文件）
  // ============================================
  fastify.delete('/:id', async (request) => {
    const { id } = request.params as { id: string };
    const { projectId: queryProjectId } = request.query as any;
    return { success: await deleteChatDual(id, queryProjectId) };
  });

  // ============================================
  // POST /:id/send - 发送消息（核心 SSE 流）
  // ============================================
  fastify.post('/:id/send', async (request, reply) => {
    const { id: chatId } = request.params as any;
    const { content, attachments, projectId: queryProjectId } = request.body as any;

    console.log(`[SSE Start] ChatID: ${chatId}, Content: ${content?.slice(0, 50)}...`);

    // 清理消息中的 @AgentName 提及
    const { cleanContent, mentions } = cleanMentions(content);

    // 解析附件内容（背景：附件内容不能进 UI 对话框，只能在 LLM 调用时合并）
    //   - content 字段保持用户原文（UI 直接渲染）
    //   - parsedAttachments 单独存（不暴露给前端，由 transformMessage 在 LLM 请求边界合并）
    //   - attachments[] 保留供前端 UI 显示缩略图 / 文件名
    let parsedAttachments: any[] = [];
    if (attachments && attachments.length > 0) {
      try {
        parsedAttachments = await parseAttachments(attachments);
      } catch (err: any) {
        console.warn(`[Chat /send] 附件解析失败，跳过 LLM 注入: ${err.message}`);
      }
    }

    // 保存用户消息（双写：db.json + 项目文件）
    // content: 用户原文（不进附件文本）；attachments: UI 用；parsedAttachments: 仅 LLM 用
    await appendMessageDual(chatId, {
      role: 'user',
      content: cleanContent,
      mentions,
      attachments: attachments || [],
      parsedAttachments: parsedAttachments.length > 0 ? parsedAttachments : undefined,
    } as any, queryProjectId);

    // MEMORY.md 触发：仅 /send 时处理（resend 不重复触发）
    // 走轻量级 workspace 缓存，避免 getProject 触发 130MB db.json 解析
    const chatPre = await readChat(chatId, queryProjectId);
    const workspace = chatPre?.projectId ? await DbService.getProjectWorkspace(chatPre.projectId) : null;
    if (workspace && (content.startsWith('请注意') || content.startsWith('请记住'))) {
      const saved = await saveToMemoryFile(content, workspace);
      console.log(`[Memory] saveToMemoryFile result: ${saved}`);
    }

    await runChatLLMStream(chatId, reply);
  });
  // ============================================
  // POST /:id/stop - 停止对话生成
  // ============================================
  fastify.post('/:id/stop', async (request, reply) => {
    const { id: chatId } = request.params as any;
    console.log(`[Stop] Request to stop chat ${chatId}`);

    const stopped = stopChat(chatId);
    if (stopped) {
      console.log(`[Stop] Successfully stopped chat ${chatId}`);
      return { success: true, message: '已停止生成' };
    } else {
      return { success: false, message: '没有正在进行的生成' };
    }
  });

  // ============================================
  // POST /:id/resend - 重发用户消息（截断该消息之后的回复，重新触发 LLM 流）
  // ============================================
  fastify.post('/:id/resend', async (request, reply) => {
    const { id: chatId } = request.params as any;
    const { messageId, content, attachments, projectId: queryProjectId } = request.body as any;

    if (!messageId) {
      return { success: false, message: 'messageId 是必填参数' };
    }

    // 走快速路径读取（项目文件优先）
    const chat = await readChat(chatId, queryProjectId);
    if (!chat) {
      return { success: false, message: '对话不存在' };
    }

    // 找到要重发的消息索引
    const msgIndex = chat.messages.findIndex((m: any) => String(m.id) === String(messageId));
    if (msgIndex === -1) {
      return { success: false, message: '消息不存在' };
    }

    // 删除该消息之后的回复（保留该用户消息本身）
    // Bug #25: 之前误用 deleteMessagesFrom（含本条删除）——重发第一条消息
    // 时 slice(0,0) 删光整个对话 → 空历史 → "chat content is empty"。
    const truncated = await truncateMessagesAfterDual(chatId, messageId, chat.projectId);
    if (!truncated) {
      // 截断失败或截断后为空：返回错误而不是空跑 LLM（保护对话数据）
      return reply.code(500).send({ success: false, message: '截断历史失败，已保留原对话，请刷新后重试' });
    }

    // ── 以请求体内容为准补齐存储（Bug 修复 2026-12-22）──
    // 前端重发时会把 content / attachments 一起发来，但后端原先完全忽略这两个字段，
    // 只依赖存储里那条消息 —— 存储里文本为空时，重发就是拿一条空消息去跑 LLM。
    const targetMsg = chat.messages[msgIndex];
    const bodyContent = typeof content === 'string' ? content : '';
    const storedContent = typeof targetMsg?.content === 'string' ? targetMsg.content : '';
    const contentMismatch = bodyContent !== '' && bodyContent !== storedContent;
    const attachmentsMismatch = Array.isArray(attachments) && attachments.length > 0 &&
      (!Array.isArray(targetMsg?.attachments) || targetMsg.attachments.length === 0);

    if (contentMismatch || attachmentsMismatch) {
      const patch: any = {};
      if (contentMismatch) patch.content = bodyContent;
      if (attachmentsMismatch) {
        patch.attachments = attachments;
        try {
          const parsed = await parseAttachments(attachments);
          if (parsed.length > 0) patch.parsedAttachments = parsed;
        } catch (e: any) {
          console.warn(`[Resend] 附件解析失败，跳过 LLM 注入: ${e.message}`);
        }
      }
      const updated = await updateMessageDual(chatId, messageId, patch, chat.projectId);
      console.log(`[Resend] 请求体与存储不一致 → ${updated ? '已用请求体覆盖' : '覆盖失败'}` +
        `（content=${contentMismatch}, attachments=${attachmentsMismatch}）`);
    }

    console.log(`[Resend] ChatID: ${chatId}, re-generating from messageId: ${messageId}, history kept: ${truncated.messages.length} messages`);

    // 复用 /send 的 LLM 流管道（用户消息已存在 DB 中，无需 addMessageToChat）
    await runChatLLMStream(chatId, reply);
  });
}
