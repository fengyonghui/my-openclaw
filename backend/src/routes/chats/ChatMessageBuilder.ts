/**
 * ChatMessageBuilder - 聊天消息构建器
 *
 * 构建系统消息和用户消息，处理多模态内容
 * 
 * 优化版本：
 * - token 预算滑动窗口：不再硬截断导致中间消息丢失
 * - 统一 Message 类型贯穿全流程
 * - 缓存系统消息（按 projectId + 配置 hash 失效）
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { loadMemoryFile } from './MemoryFileHandler.js';
import { getSystemInfo, getSystemCommands } from '../../services/SystemCommands.js';
import { buildMessageWithAttachments } from '../../services/FileParserService.js';

// ============================================================
// 类型定义
// ============================================================

export interface Message {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | any[];
  tool_calls?: any[];
  tool_call_id?: string;
  id?: string;
  timestamp?: string;
  attachments?: any[];
}

export interface ChatContext {
  project: any;
  coordinatorAgent: any;
  allProjectAgents: any[];
  allEnabledSkills: any[];
  sessionMemory?: any[];  // 当前对话的会话级记忆
}

// ============================================================
// 系统消息缓存（按 projectId + 配置 hash 失效）
// ============================================================
interface SystemCacheEntry {
  message: Message;
  configHash: string;  // Agent+Skills 配置的 hash
  invalidatedAt: number;
}

const _systemCache = new Map<string, SystemCacheEntry>();
const SYSTEM_CACHE_TTL_MS = 60_000; // 60s 兜底 TTL

/** 计算上下文配置的 hash（Agent/Skills/MEMORY.md 变更时缓存失效） */
function computeConfigHash(
  coordinatorAgent: any,
  allProjectAgents: any[],
  allEnabledSkills: any[],
  workspace?: string
): string {
  const agentIds = allProjectAgents.map((a: any) => a.id).sort().join(',');
  const skillIds = allEnabledSkills.map((s: any) => s.id).sort().join(',');
  const agentDesc = coordinatorAgent ? `${coordinatorAgent.id}|${coordinatorAgent.instructions?.slice(0, 100) || ''}` : '';

  // 加入 MEMORY.md 的 mtime，确保文件变更时缓存失效
  let memoryMtime = 'none';
  if (workspace) {
    try {
      const memoryPath = path.join(workspace, 'MEMORY.md');
      if (fs.existsSync(memoryPath)) {
        memoryMtime = fs.statSync(memoryPath).mtimeMs.toString();
      }
    } catch { /* 文件不存在或读取失败，使用默认值 */ }
  }

  return `${agentIds}|${skillIds}|${agentDesc}|${memoryMtime}`;
}

/** 清除系统消息缓存 */
export function invalidateSystemCache(projectId?: string): void {
  if (!projectId) {
    _systemCache.clear();
    return;
  }
  _systemCache.delete(projectId);
}

// ============================================================
// Token 估算
// ============================================================

/** 把 message.content（string / 多模态数组 / 对象）统一摊平成字符串，用于估算与压缩 */
export function flattenContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (content == null) return '';
  try {
    return JSON.stringify(content);
  } catch {
    return String(content);
  }
}

/**
 * 估算字符串 token 数（CJK 感知）。
 *
 * 原来一律按 `chars / 4`，对英文/代码接近实测值
 * （2026-12-25 用 MiniMax 真实 usage 标定：3.95 chars/token），
 * 但**中文严重低估** —— 一个汉字通常就是 1 个 token，不是 0.25 个。
 * 低估会让 token 预算「看着还剩很多」，实际早已打满，
 * 正是上下文超限却不再裁剪的原因之一。
 *
 * 取值：CJK 字符 1 token/字，其它 3.5 字符/token（比实测 3.95 略保守）。
 */
export function estimateTextTokens(s: string): number {
  if (!s) return 0;
  let cjk = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    // CJK 统一表意文字 + 扩展 A + 兼容标点 + 全角 + 假名
    if (
      (c >= 0x3000 && c <= 0x30ff) ||
      (c >= 0x3400 && c <= 0x4dbf) ||
      (c >= 0x4e00 && c <= 0x9fff) ||
      (c >= 0xac00 && c <= 0xd7af) ||
      (c >= 0xf900 && c <= 0xfaff) ||
      (c >= 0xff00 && c <= 0xff60)
    ) {
      cjk++;
    }
  }
  const other = s.length - cjk;
  return Math.ceil(cjk + other / 3.5);
}

/** 粗略估算字符串 token 数 */
function estimateStrTokens(s: string): number {
  return estimateTextTokens(s);
}

/** 估算消息的 token 数（支持字符串和数组 content） */
function estimateMessageTokens(msg: Message): number {
  if (msg.role === 'system') {
    return estimateStrTokens(typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content));
  }
  if (msg.role === 'tool') {
    const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
    return estimateStrTokens(content);
  }
  if (msg.role === 'assistant' && msg.tool_calls) {
    // 注意：assistant 带 tool_calls 时**也有 content**（MiniMax 把思考吐在这里，
    // 一轮能有一两万字）。原来只算 tool_calls 不算 content，直接把上下文里
    // 最大的一块漏掉了 → 预算虚低 → 不裁剪 → 上游打回超限。
    const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '');
    return estimateStrTokens(content) + estimateStrTokens(JSON.stringify(msg.tool_calls));
  }
  return estimateStrTokens(typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content));
}

// ============================================================
// Agent 能力摘要提取
// ============================================================

/**
 * 从 agent description 中提取结构化能力摘要
 * 替代直接粘贴完整 description（几千字符），节省 token 且更易读
 */
function buildAgentCapabilitySummary(agent: any): string | null {
  const desc = agent.description || '';
  const name = agent.name || 'Unknown';
  const role = agent.role || '';

  // 提取擅长领域：从 Core Competencies 段落提取编号标题（**xxx**）
  const strengths: string[] = [];
  const competencies = desc.match(/## Core Competencies([\s\S]*?)(?=##|$)/i);
  if (competencies) {
    // 匹配 **标题**：能提取结构化标题，而非整句
    const boldTitles = competencies[1].match(/\*\*([^*]{2,30})\*\*/g);
    if (boldTitles) {
      for (const bt of boldTitles) {
        const title = bt.slice(2, -2); // 去掉 ** 包裹
        // 过滤太短或太通用的词
        if (title.length >= 2 && !['API', 'UI', 'UX', 'PRD'].includes(title)) {
          if (!strengths.includes(title)) strengths.push(title);
        }
      }
    }
    // 兜底：如果没有 ** 标题，提取每行的前几个中文词
    if (strengths.length === 0) {
      const lines = competencies[1].split('\n').map(l => l.trim()).filter(Boolean).slice(0, 3);
      lines.forEach(l => {
        // 提取前 10 个中文字符作为关键词
        const cnMatch = l.match(/[一-龥]{2,10}/);
        if (cnMatch && cnMatch[0].length >= 2 && !strengths.includes(cnMatch[0])) {
          strengths.push(cnMatch[0]);
        }
      });
    }
  }

  // 提取默认技术偏好（如 Framework, Language, Styling 等）
  const techPrefs = desc.match(/## Default Technical Preferences([\s\S]*?)(?=##|$)/i);
  if (techPrefs) {
    techPrefs[1].split('\n').forEach(line => {
      const m = line.match(/-?\s*([\w]+):\s*(.+)/);
      if (m) {
        const val = m[2].trim().split(',')[0].trim();
        if (val && !strengths.includes(val) && val.length >= 2 && val.length <= 30) strengths.push(val);
      }
    });
  }

  // 如果没提取到任何东西，用 role 兜底
  if (strengths.length === 0 && role) {
    strengths.push(role);
  }

  // 提取输出位置（## Output 段落）
  const outputMatch = desc.match(/## Output\s*\n\s*-?\s*(.+?)(?:\n|$)/i);
  const outputPath = outputMatch ? outputMatch[1].trim() : '';

  // 提取适用任务：基于 agent 名称精确匹配（不扫描全文，避免误匹配）
  const taskKeywords: string[] = [];
  const lowerName = (name + ' ' + role).toLowerCase();

  // 优先匹配 agent 名称中的明确标识
  if (/后端|backend/i.test(name)) {
    taskKeywords.push('后端开发');
  } else if (/ux|前端|design|ui/i.test(name)) {
    taskKeywords.push('前端/UI');
  } else if (/qa|测试/i.test(name)) {
    taskKeywords.push('测试');
  } else if (/产品|pm/i.test(name)) {
    taskKeywords.push('产品设计');
  }

  // 兜底：如果没匹配到任何任务类型，用 role
  if (taskKeywords.length === 0) {
    taskKeywords.push(role || '通用');
  }

  // 组装摘要
  let summary = `### ${name}${role ? ` (${role})` : ''}`;
  summary += `\n- **擅长**: ${strengths.slice(0, 5).join(', ')}`;
  summary += `\n- **适用任务**: ${taskKeywords.join(', ')}`;
  if (outputPath) summary += `\n- **输出位置**: ${outputPath}`;
  return summary;
}

// ============================================================
// 核心：构建系统消息（带缓存）
// ============================================================

/**
 * 构建系统消息（包含跨平台命令参考）
 * 缓存策略：projectId 相同 + configHash 未变 → 直接返回缓存
 */
export function buildSystemMessage(
  context: ChatContext,
  projectId?: string
): Message {
  const { project, coordinatorAgent, allProjectAgents, allEnabledSkills } = context;
  const workspace = project.workspace;

  // 尝试命中缓存
  if (projectId) {
    const cached = _systemCache.get(projectId);
    const configHash = computeConfigHash(coordinatorAgent, allProjectAgents, allEnabledSkills, workspace);
    const now = Date.now();

    if (
      cached &&
      cached.configHash === configHash &&
      (now - cached.invalidatedAt) < SYSTEM_CACHE_TTL_MS
    ) {
      // 命中：只更新 workspace（可能变化），content 模板不变
      const cachedContent = (cached.message.content as string)
        .replace(/Project workspace: \*\*[^*]+\*\*/, `Project workspace: **${workspace}**`)
        .replace(/Project: [^"\n]+/, `Project: ${project.name}`);
      return { ...cached.message, content: cachedContent };
    }
  }

  // 获取当前平台信息和命令集
  const sysInfo = getSystemInfo();
  const cmds = getSystemCommands();

  const platformSection = `
## PLATFORM — CRITICAL: FOLLOW THESE RULES

**You are running on: ${sysInfo.platformName}**
- Shell: ${sysInfo.shell}
- Workspace: \`${workspace}\`
- Path format: ${sysInfo.isWindows ? 'Windows (D:\\...) — use Windows commands ONLY' : sysInfo.isWSL ? 'WSL/Linux — use Linux commands' : 'Linux/Mac — use Unix commands'}

⚠️ **MANDATORY RULES FOR SHELL COMMANDS:**
1. **NEVER use Linux/Unix commands on Windows:** \`ls\`, \`cat\`, \`grep\`, \`find\`, \`head\`, \`tail\`, \`pwd\`, \`rm\`, \`cp\`, \`mv\`, \`mkdir -p\`, \`touch\`, \`2>/dev/null\`, \`| tee\`
2. **NEVER use Unix commands on Linux/Mac:** \`dir\`, \`type\`, \`findstr\`, \`Get-ChildItem\`, \`powershell\`
3. **ALWAYS use the commands listed below under "SHELL COMMANDS (${sysInfo.platformName})"**
4. For file operations (read/write/search/list), use the structured tools: \`read_file\`, \`write_file\`, \`edit_file\`, \`list_files\`, \`search_files\` — NOT shell commands
5. For build/run commands (npm, mvn, gradle, git), use \`shell_exec\` with the correct platform commands

## SHELL COMMANDS (${sysInfo.platformName})
Use these commands for shell_exec tool. DO NOT guess commands.

**File operations:**
- list directory: ${cmds.listDir}
- read file: ${cmds.readFile}
- read first N lines: ${cmds.readFileLines}
- create directory: ${cmds.createDir}
- delete file: ${cmds.deleteFile}
- copy file: ${cmds.copyFile}
- move file: ${cmds.moveFile}

**Text search:**
- search in file: ${cmds.searchInFile}
- find files by name: ${cmds.findFiles}

**CRITICAL — Windows text search gotchas:**
- \`findstr\` 的 \`|\` 是字面字符，**"或"匹配必须加 \`/R\` 标志**（regex 模式），例如：
  \`findstr /R /N "主表\\|辅助表\\|isPrimary" file.tsx\`
  缺 \`/R\` 时 \\|\| 被当字面字符串，文件里没这个 → 退出码 1 → "无匹配"（不是真错）
- **优先使用 PowerShell \`Select-String\`**：原生支持 Unicode（中英文都行）、\`-Pattern\` 直接支持 \`|\` 语法
  \`powershell -NoProfile -Command "Get-Content -Path 'file.tsx' | Select-String -Pattern 'isPrimary|主表'"\`
- 退出码 1 + 空输出通常是"无匹配"，不是命令错误

**CRITICAL — Windows shell syntax gotchas (shell_exec 工具):**
- **Windows 上 shell_exec 默认是 cmd.exe，bash 风格语法在 cmd.exe 下会失败**。最稳的做法是用 PowerShell 包裹：
  \`powershell -NoProfile -Command "cd backend; mvn -q -DskipTests compile 2>&1 | Select-String -Pattern 'ERROR|BUILD' | Select-Object -First 30"\`
- 常见 bash 习惯错误 → cmd.exe 失败案例：
  - \`cd dir && command\` — cmd.exe 中 \`&&\` 可用但语义稍异，**最稳是把 cd 去掉（executor 已自动设 cwd）**
  - \`cd dir & command\` — cmd.exe 的 \`&\` 是"异步"，**绝对不要用** → 整个命令失败
  - \`command 2>&1 | tail\` — cmd.exe 不识别 \`2>&1\`（bash 语法），PowerShell 支持
  - \`if exist path (echo X) else (echo Y)\` — **CMD 语法，PowerShell 不支持**，改用 \`if (Test-Path "path") { ... } else { ... }\`
  - \`$VAR\` — cmd.exe 不展开变量，PowerShell 支持
  - \`$(command)\` — bash 命令替换，cmd.exe 用 \`%VAR%\` 或 PowerShell 用 \`$(command)\`
- **简化规则**：Windows 上执行复杂 shell 命令，**优先用 powershell -NoProfile -Command 包裹**（已自动处理 \\\$ 转义、2>&1、路径等）
- **绝对不要在 Windows shell_exec 里写 \`cd xxx && ...\`**（即使 PowerShell 也是）—— executor 已自动设置 cwd 到项目根目录，加 cd 反而容易失败

**IMPORTANT - Tool usage tips:**
- **read_file 不能读目录**（会报"目标不是文件"）。想看目录内容请用 \`list_files\` 工具
- 多次 read_file 同一文件的不同段落时，传 \`offset\` + \`limit\` 比多次 read 完整文件更高效

**IMPORTANT - Creating/Writing Files:**
- For multi-line content (HTML, JSON, code, etc.): **USE write_file tool** (NOT shell_exec with cat/echo)
- shell_exec is for running commands, NOT for writing file content
- write_file tool: provides path + complete file content as parameters
${sysInfo.isWindows ? `- createFile command (empty file only): ${cmds.createFile}` : ''}

**Process:**
- list processes: ${cmds.listProcesses}
- kill process: ${cmds.killProcess}

**Network:**
- list ports: ${cmds.listPorts}

**Git:**
- git status: ${cmds.gitStatus}
- git diff: ${cmds.gitDiff}
- git log: ${cmds.gitLog}
`;

  // Agent 身份提示
  let agentRolePrompt = '';
  if (coordinatorAgent) {
    agentRolePrompt = `\n## YOUR IDENTITY\nYou are **${coordinatorAgent.name}**${coordinatorAgent.role ? ` (${coordinatorAgent.role})` : ''}. ` +
      `${coordinatorAgent.description || 'A professional AI assistant.'}\n`;

    if (coordinatorAgent.instructions) {
      agentRolePrompt += `\n## YOUR INSTRUCTIONS\n${coordinatorAgent.instructions}\n`;
    }
  }

  // 团队成员提示
  const availableDelegates = allProjectAgents
    .filter((a: any) => String(a.id) !== String(coordinatorAgent?.id))
    .map((a: any) => a.name);

  let teamPrompt = '';
  if (availableDelegates.length > 0) {
    // 为每个非协调员 agent 生成结构化能力摘要（替代完整 description，节省 token）
    const memberSummaries = allProjectAgents
      .filter((a: any) => String(a.id) !== String(coordinatorAgent?.id))
      .map(a => buildAgentCapabilitySummary(a))
      .filter(Boolean)
      .join('\n\n');

    teamPrompt = `\n\n## YOUR TEAM\nYou can delegate tasks to these team members:\n\n${memberSummaries}\n\n## DELEGATION GUIDE\nWhen the user asks you to delegate a task, match the task type to the best agent:\n- **后端** → Java/Spring/数据库/API/架构相关任务\n- **UX** → React/TypeScript/Tailwind/前端组件/UI设计相关任务\n- **QA** → 测试计划/自动化测试/缺陷排查/回归测试\n- **产品经理** → PRD/用户故事/需求分析/产品规划\n\nAlways review each agent's "擅长" and "适用任务" fields above to choose the right agent.`;
  }

  // 加载项目 MEMORY.md（已带缓存）
  const memoryPrompt = '\n\n## PROJECT MEMORY\n' + loadMemoryFile(workspace);

  // 注入会话级记忆（最近 5 条，控制 token）
  const sessionMemorySection = (() => {
    if (!context.sessionMemory || context.sessionMemory.length === 0) return '';
    const recent = context.sessionMemory.slice(-5);
    const points = recent
      .filter((m: any) => m.content && !m.promoted) // 只注入未晋升的会话记忆
      .map((m: any) => `- ${m.content}`)
      .join('\n');
    if (!points) return '';
    return `\n\n## SESSION MEMORY (this chat)\n${points}`;
  })();

  // 构建系统消息内容
  const systemContent =
    `You are an AI assistant working inside project workspace: **${workspace}**\n` +
    `Project: ${project.name}\n` +
    `${agentRolePrompt}` +
    `${teamPrompt}` +
    `${memoryPrompt}` +
    `${sessionMemorySection}` +
    `${platformSection}` +
    `## TOOL CALLING RULES
- **CRITICAL — Build verification after code changes**:
  改完任何**影响构建**的文件（*.java / pom.xml / package.json / yarn.lock / tsconfig.json / *.gradle 等）后，**必须**调 shell_exec 跑对应命令验证，**禁止**只改代码就报告"我已修复"。
  - Java/Maven 项目 → \`powershell -NoProfile -Command "cd backend; mvn -q -DskipTests compile 2>&1 | Select-String -Pattern 'ERROR|BUILD FAILURE|BUILD SUCCESS' | Select-Object -First 30"\`
  - Node/npm 项目 → \`npm install --no-audit --no-fund 2>&1 | Select-String -Pattern 'error|warn|added|removed' | Select-Object -First 30\`
  - Node/yarn 项目 → \`yarn install --ignore-scripts 2>&1 | Select-String -Pattern 'error|Done in' | Select-Object -First 30\`
  - 必须**看**实际 stdout/stderr，**有** error → **必须**继续修，**不能**报"我已修复"完事
  - **报告"我已修复"前必跑构建**。跳过验证 = Case C bug
- **CRITICAL**: When the user asks you to modify, edit, change, update, implement, create, write, or do ANY task: **CALL THE APPROPRIATE TOOL IMMEDIATELY, do not respond with only text descriptions**
- Specifically for "帮我修改" / "修改" / "edit" / "implement": use read_file first to understand the file, then use edit_file or write_file
- Specifically for "帮我写" / "create" / "implement": use write_file immediately with the complete file content
- **CRITICAL for large files**: If the file content exceeds 5000 characters, write it in SEGMENTS using edit_file only (write_file only supports content ≤ ~10000 chars):
  1. First call: edit_file to create the file with partial content + "// ... (待补充 ... chars)"
  2. Second call: edit_file to replace "// ... (待补充" with the next segment
  3. Repeat until the file is complete, then one final edit_file to remove the "// ... (待补充" markers
- **Tool calls MUST appear in your response**: If you decide to call a tool, write the full tool_call XML **IN THE SAME RESPONSE** where you describe the action. Do not say "现在调用" or "下面调用" and then wait — embed the tool_call directly in the text. The tool call and your description must be in the same message.
- **IMPORTANT**: Do NOT describe what you will do before doing it. If you write "现在让我创建X" or "让我先创建X" and then STOP to summarize — this is wrong. **Call the tool FIRST, THEN summarize after the tool result arrives.**
- **IMPORTANT**: After receiving tool results, **DO NOT write another summary** — continue calling the next tool immediately until the task is 100% complete. Only after ALL changes are done, provide a brief final confirmation.
- If a tool call fails, READ the error message carefully and FIX the arguments
- For write_file: ALWAYS include BOTH path AND content parameters
- For edit_file: include path, oldText (exact text to find), and newText
- When the user asks to "execute", "implement", "do it", "以上全部" (all of the above), or any delegation request: **CALL THE APPROPRIATE TOOL IMMEDIATELY**
${availableDelegates.length > 0 ? `- To delegate a task to a team member: **USE delegate_to_agent tool immediately** with agent_name and task parameters` : ''}` +
    `- NEVER write user messages or error descriptions as file content\n` +
    `- When asked to implement a feature, write ACTUAL CODE, not descriptions\n` +
    `- write_file content must be COMPLETE file content, not a placeholder\n` +
    `- Do NOT write phrases like "完整文件内容" as content\n` +
    `\n\n## IMPORTANT RULES\n` +
    `- When a task requires specific expertise, delegate it to the appropriate team member\n` +
    `- Always use read_file before editing files\n` +
    `- You can understand and analyze images when provided\n` +
    `- Provide clear, concise, and helpful responses`;

  const message: Message = { role: 'system', content: systemContent };

  // 缓存
  if (projectId) {
    const configHash = computeConfigHash(coordinatorAgent, allProjectAgents, allEnabledSkills, workspace);
    _systemCache.set(projectId, {
      message,
      configHash,
      invalidatedAt: Date.now(),
    });
  }

  return message;
}

// ============================================================
// 工具函数
// ============================================================

/** 规范化 tool_call ID（确保 call_ 前缀格式）
 * 使用模块级缓存确保相同输入产生相同输出，避免 DB 重建时 ID 漂移导致孤儿 tool result。
 */
const _tcIdCache = new Map<string, string>();

export function normalizeToolCallId(id: string | undefined): string {
  if (id && id.startsWith('call_')) return id;
  const key = id ?? '__null__';
  if (!_tcIdCache.has(key)) {
    const hash = crypto.createHash('md5').update(key).digest('hex').slice(0, 12);
    _tcIdCache.set(key, `call_${hash}`);
  }
  return _tcIdCache.get(key)!;
}

/** 规范化消息中的所有 tool_call IDs */
function normalizeMessageToolIds(m: any): Message {
  if (m.role === 'tool') {
    return { ...m, tool_call_id: normalizeToolCallId(m.tool_call_id) };
  }
  if (m.role === 'assistant' && m.tool_calls) {
    return {
      ...m,
      tool_calls: m.tool_calls.map((tc: any) => ({
        ...tc,
        id: normalizeToolCallId(tc.id),
        function: tc.function
          ? { ...tc.function, arguments: safeArgumentsJson(tc.function.arguments) }
          : tc.function,
      })),
    };
  }
  return m as Message;
}

/**
 * 安全处理 tool_call 的 arguments JSON 字符串。
 * 关键场景：LLM 之前轮次生成 tool_call 时撞 max_tokens 被截断，arguments 是不闭合的 JSON。
 * 上游 LLM API 会拒绝整条请求："invalid function arguments json string"。
 *
 * 策略：
 * 1. 如果是合法 JSON → 原样返回
 * 2. 如果是 object → 序列化
 * 3. 如果不合法（被截断/损坏）→ 移除控制字符后再试一次
 * 4. 还不行 → 替换为 `{}`（保留 tc_id 链路，避免 tool result 变孤儿）
 */
function safeArgumentsJson(args: any): string {
  if (args == null) return '{}';
  if (typeof args !== 'string') {
    try { return JSON.stringify(args); } catch { return '{}'; }
  }
  // 尝试解析
  try {
    JSON.parse(args);
    return args;  // 有效 JSON，原样
  } catch {
    // 移除控制字符再试
    const cleaned = args.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
    try {
      JSON.parse(cleaned);
      return cleaned;
    } catch {
      // 还不行：用空对象兜底（保留 tc_id）
      console.warn(`[Sanitize] Invalid tool_call arguments JSON, replaced with {}: ${args.slice(0, 80)}...`);
      return '{}';
    }
  }
}

/** 转换单条消息格式（支持多模态） */
export function transformMessage(m: any): Message {
  let rawContent = m.content;

  // JSON 字符串还原 —— 只针对 tool result
  // 背景 (commit 392e65e)：safeToolContent() 存盘时已 JSON.stringify 一次，
  // 下游 estimateMessageTokens 看到 object 会再次 stringify，导致双重编码变 `"..."` 字符串。
  // 修复：从 DB 读取 tool result 时把 JSON 字符串还原为 object，避免下游双重编码。
  //
  // 注意 (bug fix 2026-09-18)：之前无差别对所有 role 做 JSON 还原，会把 user 消息里
  // 纯 JSON 文本（如 `{"question":"..."}`）错误地反序列化为 object，导致请求体里
  // content 变成 object —— OpenAI 兼容 API 不接受（只接受 string 或 multimodal array），
  // 引发 LLM 响应被截断。修复后 user / assistant 消息的 content 保持字符串不变。
  if (m.role === 'tool' && typeof rawContent === 'string') {
    const trimmed = rawContent.trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) ||
        (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        rawContent = JSON.parse(trimmed);
      } catch {
        // 非 JSON，保持原样
      }
    }
  }

  // 附件解析内容合并 —— 仅在 LLM 请求边界生效（不写入 m.content，不影响 UI 存储）
  // 背景 (2026-09-21)：附件内容不应出现在对话框 UI，只在调用 LLM 时传入。
  // /send 端点把解析结果存到 m.parsedAttachments（独立字段，UI 不渲染），
  // 这里合并成 LLM 看到的完整文本；message.content 在存储里保持干净（用户原话）。
  if (m.parsedAttachments && Array.isArray(m.parsedAttachments) && m.parsedAttachments.length > 0) {
    const origLen = typeof rawContent === 'string' ? rawContent.length : 0;
    rawContent = buildMessageWithAttachments(typeof rawContent === 'string' ? rawContent : '', m.parsedAttachments);
    console.log(`[transformMessage] merged ${m.parsedAttachments.length} parsedAttachments for role=${m.role}: ${origLen} → ${(rawContent as string).length} chars`);
  }

  let base: Message = { role: m.role, content: rawContent };

  if (m.role === 'tool') {
    return { ...base, tool_call_id: normalizeToolCallId(m.tool_call_id) };
  }

  if (m.role === 'assistant' && m.tool_calls) {
    return {
      ...base,
      tool_calls: m.tool_calls.map((tc: any) => ({ ...tc, id: normalizeToolCallId(tc.id) })),
    };
  }

  // 多模态附件处理
  // 背景：附件内容（txt/doc/pdf/excel 等）由 /send 端点解析后存到 m.parsedAttachments，
  //   上面已经合并进 rawContent（仅供 LLM）。message.attachments[] 仍保留供前端 UI 渲染缩略图。
  // 这里只把图片以 image_url 形式嵌入（让模型走 vision）。
  if (m.attachments && m.attachments.length > 0) {
    const hasImage = m.attachments.some((att: any) =>
      att.type?.startsWith('image/') || att.name?.match(/\.(jpg|jpeg|png|gif|webp|bmp|svg)$/i)
    );
    if (hasImage) {
      const content: any[] = [];
      // rawContent 已包含 parsedAttachments 合并后的文本（如果有）
      if (rawContent && typeof rawContent === 'string' && rawContent.trim()) {
        content.push({ type: 'text', text: rawContent });
      }
      m.attachments.forEach((att: any) => {
        if (att.type?.startsWith('image/') || att.name?.match(/\.(jpg|jpeg|png|gif|webp|bmp|svg)$/i)) {
          if (att.dataUrl) {
            content.push({ type: 'image_url', image_url: { url: att.dataUrl } });
          }
        }
      });
      return { ...base, content: content.length > 0 ? content : rawContent || '' };
    }
    // 没有图片：直接用 rawContent（已包含 parsedAttachments 合并）
    return base;
  }

  return base;
}

/** 截断超长工具消息内容 */
function truncateToolContent(msg: Message, maxChars = 4000): Message {
  if (msg.role !== 'tool') return msg;
  let content = msg.content;
  if (typeof content !== 'string') {
    try {
      content = JSON.stringify(content);
    } catch {
      content = String(content);
    }
  }
  if (content.length <= maxChars) return msg;

  const safe = content.slice(0, maxChars).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
  // 关键防御：如果 content 原本是 JSON 字符串（tool result 必须是合法 JSON），
  // 截断后会破坏 JSON 结构。上游 LLM API 拒绝整条请求。
  // 解决：包裹在 envelope 中，保留预览但保证输出仍是合法 JSON。
  const trimmed = safe.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return {
      ...msg,
      content: JSON.stringify({
        _truncated: true,
        _originalLength: content.length,
        _preview: safe,
      }),
    };
  }
  return { ...msg, content: safe + '\n\n[内容过长，已截断]' };
}

/**
 * 检测 assistant tool_call 的 arguments 是否为合法 JSON。
 * 用于识别"历史中残留的坏 tool_call"（如 LLM 之前轮次撞 max_tokens 截断）。
 */
function isToolCallArgsBroken(args: any): boolean {
  if (args == null) return false;  // 缺省不算坏（LLM 有时会不传）
  if (typeof args !== 'string') return false;  // object 形式不算坏
  try {
    JSON.parse(args);
    return false;
  } catch {
    return true;
  }
}

/**
 * 从消息数组中移除"破损的 tool_call"及其对应的 tool result。
 *
 * 触发场景：LLM 之前轮次生成 write_file 等大参数调用时撞 max_tokens，
 * 留下不闭合的 JSON（如 14002 chars 的 HTML 在中间截断）。
 * 之前用 safeArgumentsJson 兜底 `{}`，但 MiniMax 严格校验
 * `tool_call(args) + tool_result(content)` 一致性，空 args + JSON 解析
 * 失败的 result 会被 proxy 拒绝（"tool call result does not follow tool call"）。
 *
 * 策略：识别坏 tool_call id → 同时移除坏 tool_call 本身 + 对应 tool result
 *       + 移除全空 assistant 消息（无 content 无 tool_calls）。
 * 这样 LLM 完全看不到坏调用，请求顺利通过。
 */
function removeBrokenToolCalls(messages: Message[]): Message[] {
  // Step 1: 找出所有坏 tool_call 的 id
  const brokenTcIds = new Set<string>();
  for (const m of messages) {
    if (m.role === 'assistant' && Array.isArray((m as any).tool_calls)) {
      for (const tc of (m as any).tool_calls) {
        if (tc?.id && isToolCallArgsBroken(tc.function?.arguments)) {
          brokenTcIds.add(tc.id);
        }
      }
    }
  }
  if (brokenTcIds.size === 0) return messages;

  console.warn(`[Sanitize] Removing ${brokenTcIds.size} broken tool_call(s) and their results: ${Array.from(brokenTcIds).slice(0, 3).join(', ')}${brokenTcIds.size > 3 ? '...' : ''}`);

  // Step 2: 过滤消息
  return messages.filter(m => {
    // 移除坏 tool_call 对应的 tool result
    if (m.role === 'tool' && m.tool_call_id && brokenTcIds.has(m.tool_call_id)) {
      return false;
    }
    return true;
  }).map(m => {
    // 从 assistant 消息中移除坏 tool_calls
    if (m.role === 'assistant' && Array.isArray((m as any).tool_calls)) {
      const cleanTc = (m as any).tool_calls.filter((tc: any) => !brokenTcIds.has(tc.id));
      if (cleanTc.length === 0) {
        // 移除全部 tool_calls
        const { tool_calls, ...rest } = m as any;
        if (!rest.content || (typeof rest.content === 'string' && rest.content.trim() === '')) {
          // 整个消息全空，移除
          return null as any;
        }
        return rest as Message;
      }
      return { ...m, tool_calls: cleanTc };
    }
    return m;
  }).filter(m => m !== null) as Message[];
}

// ============================================================
// 核心：构建对话历史消息（滑动窗口，无中间丢失）
// ============================================================

/**
 * 构建对话历史消息
 * 
 * 新策略：token 预算滑动窗口
 * - 先将原始消息全部转换、规范化
 * - 用 token 预算（而非硬消息数）做滑动窗口
 * - 保留首尾意图 + 中间按 token 均匀采样
 * 
 * @param historyMessages    原始历史消息（来自磁盘）
 * @param maxTokens          最大 token 预算（默认 60K ≈ 历史消息部分的一半 128K）
 * @param preserveHeadCount   保留前 N 条（意图锚定）
 */
export function buildHistoryMessages(
  historyMessages: any[],
  maxTokens: number = 60_000,
  preserveHeadCount: number = 4
): Message[] {
  console.log(`[buildHistoryMessages] input.length=${historyMessages?.length ?? 'null/undefined'}, maxTokens=${maxTokens}, preserveHeadCount=${preserveHeadCount}`);

  if (!historyMessages || historyMessages.length === 0) {
    console.log(`[buildHistoryMessages] EARLY RETURN: empty input`);
    return [];
  }

  // 🛡️ 硬数量限制 + 确保包含最近用户问题 (2026-07-17/2026-08-01)
  // 当历史消息数大于 MAX_HISTORY_LEN 时，强制只保留最近的 MAX_HISTORY_LEN 条左右。
  //
  // 关键修复：之前只从末尾往前找 role === 'user' 的消息，但如果最近的 40 条全是
  // assistant/tool 交替（LLM 在长时间工具调用后还没收到新用户输入），就会把最后一条
  // user 消息截掉，导致 LLM 收到的是"倒数第二个问题"而非"最后的问题"。
  //
  // 修复策略：先找窗口内最近的 user 消息，如果没有，找整个历史最后的 user 消息，
  // 确保截断点包含至少一条用户输入。
  let processedHistory = historyMessages;
  const MAX_HISTORY_LEN = 60;
  if (historyMessages.length > MAX_HISTORY_LEN) {
    console.log(`[buildHistoryMessages] ⚠️ History too large (${historyMessages.length} msgs) — applying hard truncation`);

    const startIndex = historyMessages.length - MAX_HISTORY_LEN;

    // 在 [startIndex, end) 窗口内找最近的 user 消息
    let lastUserIdx = -1;
    for (let i = historyMessages.length - 1; i >= startIndex; i--) {
      if (historyMessages[i].role === 'user') {
        lastUserIdx = i;
        break;
      }
    }
    // 窗口内没有，找整个历史的最后 user 消息
    if (lastUserIdx === -1) {
      for (let i = historyMessages.length - 1; i >= 0; i--) {
        if (historyMessages[i].role === 'user') {
          lastUserIdx = i;
          break;
        }
      }
    }
    console.log(`[buildHistoryMessages] lastUserIdx=${lastUserIdx}`);

    // 截断点：确保包含最后的 user 消息
    // 如果 lastUserIdx 在窗口内或之后，用 startIndex（保留更多上下文）
    // 如果 lastUserIdx 在窗口前，用 lastUserIdx（确保包含用户问题）
    const cutoffIndex = lastUserIdx >= startIndex ? startIndex : lastUserIdx;

    // 同时，必须保留前 2 条消息作为意图锚点 (Preserve original user intent)
    const anchorMsgs = historyMessages.slice(0, 2);
    const recentMsgs = historyMessages.slice(cutoffIndex);
    processedHistory = [...anchorMsgs, ...recentMsgs];

    console.log(`[buildHistoryMessages] Truncated history from ${historyMessages.length} to ${processedHistory.length} messages (cutoffIndex=${cutoffIndex})`);
  }

  // Step 1: 全部转换 (使用经过硬截断的 processedHistory)（只做 content 还原，args 保持原样）
  // 注意：normalizeMessageToolIds 里的 safeArgumentsJson 会把坏 args 改成 "{}"，
  //       所以 removeBrokenToolCalls 必须在它之前跑，否则检测不到原坏 args。
  const transformed: Message[] = processedHistory.map(m => transformMessage(m));
  console.log(`[buildHistoryMessages] transformed.length=${transformed.length}, first few roles: ${transformed.slice(0,5).map(m=>m?.role).join(',')}`);

  // Step 1.2: 剥离 assistant 历史里的 <think> 思考块
  // 不剥离的话，一轮 2.6~3.3 万字符的思考会反复回灌，
  // 模型会「接着上次的推理继续想」→ 烧光输出预算 → 正文为空（回复中断）。
  const withoutThinking = stripThinkingFromHistory(transformed);
  if (withoutThinking !== transformed) {
    const before = transformed.reduce((s, m) => s + (typeof m.content === 'string' ? m.content.length : 0), 0);
    const after = withoutThinking.reduce((s, m) => s + (typeof m.content === 'string' ? m.content.length : 0), 0);
    console.log(`[buildHistoryMessages] stripThinking: ${before} → ${after} chars`);
  }

  // Step 1.5: 移除"破损的 tool_call"及其对应 tool result
  // （LLM 之前轮次撞 max_tokens 留下的坏 args，会让 MiniMax 拒绝整条请求）
  const cleaned = removeBrokenToolCalls(withoutThinking);
  if (cleaned.length !== withoutThinking.length) {
    console.log(`[buildHistoryMessages] removeBrokenToolCalls: ${withoutThinking.length} → ${cleaned.length}`);
  }

  // Step 1.7: 剩下的 tool_call 都是好的，做 id 规范化 + safeArgumentsJson（防御性）+ 截断
  const normalized: Message[] = cleaned.map(m =>
    truncateToolContent(normalizeMessageToolIds(m))
  );

  // Step 2: 收集有效 tool_call_ids（用于孤儿过滤）
  // 同时记录"已经有 tool result 的 tc_id"（pairedIds）和"声明了 tc_id 的 assistant 消息"（declaredIds），
  // 这样 Step 3 就能双向过滤：
  //   - 孤儿 tool result（declaredIds 里没有它的 tc_id）  →  删
  //   - 孤儿 assistant tool_call（pairedIds 里没有它的 tc_id）  →  删
  // MiniMax-M3（glue proxy）严格校验 "tool_call(args) 后面必须紧跟 role=tool 的 result"，
  // 缺一个就 400 "tool call result does not follow tool call (2013)"。
  const declaredIds = new Set<string>();   // assistant 声明的 tool_call.id
  const pairedIds = new Set<string>();     // 有匹配 tool result 的 tool_call.id
  for (const m of normalized) {
    if (m.role === 'assistant' && m.tool_calls) {
      for (const tc of m.tool_calls) {
        if (tc.id) declaredIds.add(tc.id);
      }
    } else if (m.role === 'tool' && m.tool_call_id) {
      if (declaredIds.has(m.tool_call_id)) {
        pairedIds.add(m.tool_call_id);
      }
    }
  }
  console.log(`[buildHistoryMessages] declaredIds.size=${declaredIds.size}, pairedIds.size=${pairedIds.size}, samples: ${Array.from(pairedIds).slice(0,3).join(',')}`);

  // Step 3: 双向过滤孤儿
  // 3a) 工具消息：没有对应 assistant 声明的 → 删
  // 3b) assistant 消息：tool_call 列表里有没配对的 → 删整条 assistant（带空 assistant 一起）
  const filtered: Message[] = [];
  let droppedUnpairedAssistant = 0;
  let droppedOrphanToolResult = 0;
  for (const m of normalized) {
    if (m.role === 'tool') {
      if (m.tool_call_id && declaredIds.has(m.tool_call_id)) {
        filtered.push(m);
      } else {
        droppedOrphanToolResult++;
      }
    } else if (m.role === 'assistant' && Array.isArray((m as any).tool_calls) && (m as any).tool_calls.length > 0) {
      // 过滤掉未配对的 tool_call；若过滤后为空且 content 也空，整条 assistant 删除
      const tcs = (m as any).tool_calls as any[];
      const survivingTcs = tcs.filter(tc => pairedIds.has(tc.id));
      if (survivingTcs.length === tcs.length) {
        filtered.push(m);
      } else if (survivingTcs.length > 0) {
        // 保留有配对的那部分
        filtered.push({ ...m, tool_calls: survivingTcs } as Message);
        droppedUnpairedAssistant += (tcs.length - survivingTcs.length);
      } else {
        // 全部未配对 → 若 content 也空，整条删除；否则保留无 tool_calls 的 assistant
        const content = (m as any).content;
        const contentEmpty = !content || (typeof content === 'string' && content.trim() === '');
        if (!contentEmpty) {
          const { tool_calls, ...rest } = m as any;
          filtered.push(rest as Message);
        }
        droppedUnpairedAssistant += tcs.length;
      }
    } else {
      filtered.push(m);
    }
  }
  if (droppedOrphanToolResult > 0 || droppedUnpairedAssistant > 0) {
    console.log(`[buildHistoryMessages] orphan filter: dropped ${droppedOrphanToolResult} orphan tool result(s), ${droppedUnpairedAssistant} unpaired assistant tool_call(s)`);
  }
  console.log(`[buildHistoryMessages] filtered.length=${filtered.length}`);

  // Step 4: Token 预算滑动窗口
  const result = slidingWindowByTokens(filtered, maxTokens, preserveHeadCount);
  console.log(`[buildHistoryMessages] slidingWindowByTokens returned ${result.length} messages`);

  // Step 5: 滑动窗口裁剪后再次过滤孤儿
  // slidingWindow 可能截断消息，导致新的孤儿 tool_call/tool_result
  // （递归分支也会通过 filterOrphanToolCalls 调用自身，确保不产生孤儿）
  const finalResult = filterOrphanToolCalls(result);
  console.log(`[buildHistoryMessages] after second orphan filter: ${result.length} → ${finalResult.length}`);
  return finalResult;
}

/**
 * 剥离 assistant 历史消息里的 <think> 思考块
 *
 * 背景 (2026-12-22)：MiniMax 推理模型把思考过程直接吐在 content 里，
 * 一轮就能攒 2.6~3.3 万字符。实测某个会话的上下文 21K token 里绝大部分是这些思考垃圾，
 * 而真正的用户输入只有几十个字。
 *
 * 更糟的是：这些思考往往是被 max_tokens 砍断的半截（`</think>` 之后正文为空），
 * 模型下一轮看到「上一轮我思考到一半被砍断」，会接着上次的推理继续想，
 * 把输出预算再次烧光 → 正文为空 → 表现为「回复被截断/中断」。
 *
 * 注意：tool_call 的 XML 标记在 </think> **之后**（实测位置 28863 > 关闭标签 28743），
 *       所以不会被误删。
 */
export function stripThinkingFromHistory(messages: Message[]): Message[] {
  let changed = false;
  const out = messages.map((m) => {
    if (m.role !== 'assistant') return m;
    const content = typeof m.content === 'string' ? m.content : '';
    if (!content.includes('<think>')) return m;

    let cleaned = content.replace(/<think>[\s\S]*?<\/think>/gi, '');
    const openIdx = cleaned.search(/<think>/i);
    if (openIdx >= 0) cleaned = cleaned.slice(0, openIdx);   // 未闭合的残块
    cleaned = cleaned.replace(/<\/?think>/gi, '').trim();
    changed = true;

    // 整条回复只有思考过程 → 换成占位说明，避免出现空 assistant 消息
    if (!cleaned) return { ...m, content: '[上一轮模型只输出了思考过程，未产出正文]' };
    return { ...m, content: cleaned };
  });
  return changed ? out : messages;
}

/**
 * 过滤孤儿 tool_call / tool_result
 * 用于 slidingWindow 裁剪后的二次清理
 *
 * 策略：
 * - 孤儿 tool result（无对应 assistant 声明）→ 删除
 * - 孤儿 assistant tool_call（无对应 tool result）→ 删除整条 assistant 消息
 *   （而非仅过滤 tool_calls 列表，因为 MiniMax 要求 tool_call 和 tool result 严格配对）
 */
export function filterOrphanToolCalls(messages: Message[]): Message[] {
  const declaredIds = new Set<string>();
  const pairedIds = new Set<string>();
  for (const m of messages) {
    if (m.role === 'assistant' && m.tool_calls) {
      for (const tc of m.tool_calls) {
        if (tc.id) declaredIds.add(tc.id);
      }
    } else if (m.role === 'tool' && m.tool_call_id) {
      if (declaredIds.has(m.tool_call_id)) {
        pairedIds.add(m.tool_call_id);
      }
    }
  }

  const filtered: Message[] = [];
  let droppedOrphanToolResult = 0;
  let droppedUnpairedAssistant = 0;

  for (const m of messages) {
    if (m.role === 'tool') {
      if (m.tool_call_id && declaredIds.has(m.tool_call_id)) {
        filtered.push(m);
      } else {
        droppedOrphanToolResult++;
      }
    } else if (m.role === 'assistant' && Array.isArray((m as any).tool_calls) && (m as any).tool_calls.length > 0) {
      const tcs = (m as any).tool_calls as any[];
      const survivingTcs = tcs.filter(tc => pairedIds.has(tc.id));
      if (survivingTcs.length === tcs.length) {
        filtered.push(m);
      } else if (survivingTcs.length > 0) {
        // 部分 tool_call 是孤儿：删除整条 assistant 消息
        // （partial 保留会导致 MiniMax 认为 tool_call 无 result，报 2013）
        droppedUnpairedAssistant += tcs.length;
      } else {
        // 全部未配对 → 若有文本内容则保留文本，否则删除整条
        const content = (m as any).content;
        const contentEmpty = !content || (typeof content === 'string' && content.trim() === '');
        if (!contentEmpty) {
          const { tool_calls, ...rest } = m as any;
          filtered.push(rest as Message);
        }
        droppedUnpairedAssistant += tcs.length;
      }
    } else {
      filtered.push(m);
    }
  }

  // Step 2: 二次扫描 — 上一步可能把 tool_call 从 assistant 剥离，
  // 导致对应的 tool result 变成孤儿（declaredIds 有，但 filtered 中已无声明）。
  // MiniMax 严格校验：tool result 必须紧跟声明它的 assistant tool_call，
  // 即使 tool result 在 declaredIds 里，只要 filtered 里没人声明就删除。
  const filteredDeclaredIds = new Set<string>();
  for (const m of filtered) {
    if (m.role === 'assistant' && m.tool_calls) {
      for (const tc of m.tool_calls) {
        if (tc.id) filteredDeclaredIds.add(tc.id);
      }
    }
  }
  const finalResult: Message[] = [];
  for (const m of filtered) {
    if (m.role === 'tool' && m.tool_call_id && !filteredDeclaredIds.has(m.tool_call_id)) {
      droppedOrphanToolResult++;
    } else {
      finalResult.push(m);
    }
  }

  if (droppedOrphanToolResult > 0 || droppedUnpairedAssistant > 0) {
    console.warn(`[buildHistoryMessages] ⚠️ slidingWindow created ${droppedOrphanToolResult} orphan tool result(s), ${droppedUnpairedAssistant} unpaired assistant tool_call(s)`);
  }
  return finalResult;
}

/**
 * Token 预算滑动窗口：保留头部意图 + 剩余按 token 均匀采样
 * 
 * 解决原策略的问题：
 *   原: 前2条 + 最近20条 = 中间N条全部丢失
 *   新: 前N条（意图锚定）+ 中间均匀采样 + 最近N条（上下文）
 */
function slidingWindowByTokens(
  messages: Message[],
  maxTokens: number,
  preserveHeadCount: number
): Message[] {
  const total = messages.length;
  if (total === 0) return [];

  const headMessages = messages.slice(0, preserveHeadCount);
  const headTokens = headMessages.reduce((s, m) => s + estimateMessageTokens(m), 0);
  const budgetForRest = maxTokens - headTokens;

  // 消息足够少，直接返回全部
  if (total <= preserveHeadCount + 2) {
    return messages;
  }

  // 计算剩余消息的总 token 数
  const tailMessages = messages.slice(preserveHeadCount);
  const tailTokens = tailMessages.reduce((s, m) => s + estimateMessageTokens(m), 0);

  // 未超出预算，返回全部
  if (tailTokens <= budgetForRest) {
    return messages;
  }

  // ── 调试日志 ──
  console.log(`[slidingWindow] total=${total} msgTokens=${tailTokens} budget=${maxTokens} budgetForRest=${budgetForRest} headTokens=${headTokens} preserveHead=${preserveHeadCount}`);

  // 超出预算：从尾向前均匀采样（贪心）
  // 策略：保留最近的消息（上下文敏感），前面的均匀采样
  // 我们用"比例保留"：最近 50% 全部保留，前面 50% 均匀采样
  const mid = Math.floor(total / 2);
  const recentHalf = messages.slice(mid);        // 后半部分（最近）全部保留
  const olderHalf = messages.slice(preserveHeadCount, mid); // 中间部分（需要采样）

  console.log(`[slidingWindow] mid=${mid} recentHalf=${recentHalf.length} olderHalf=${olderHalf.length}`);

  if (olderHalf.length === 0) {
    // 没有中间部分，只保留头部 + 最近部分
    const r = [...headMessages, ...recentHalf];
    return filterOrphanToolCalls(r);
  }

  // 计算后半部分 token 数
  const recentTokens = recentHalf.reduce((s, m) => s + estimateMessageTokens(m), 0);
  // ── BUG 修复：原代码用 budgetForRest - recentTokens，逻辑错误。
  //   当 recentTokens > budgetForRest 时 budgetForOlder 变负数，直接返回空！
  //   正确逻辑：预算用于全部 tail（recentHalf + olderHalf），
  //   olderHalf 的实际可用预算 = maxTokens - headTokens - recentTokens
  const actualBudgetForOlder = maxTokens - headTokens - recentTokens;
  console.log(`[slidingWindow] recentTokens=${recentTokens} budgetForRest=${budgetForRest} OLD_budgetForOlder=${budgetForRest - recentTokens} NEW_actualBudgetForOlder=${actualBudgetForOlder}`);

  if (actualBudgetForOlder <= 0) {
    // 预算不够，只保留头部 + 最近部分
    console.log(`[slidingWindow] budget exhausted, returning head(${headMessages.length}) + recent(${recentHalf.length})`);
    const r = [...headMessages, ...recentHalf];
    return filterOrphanToolCalls(r);
  }

  // 对 olderHalf 做均匀采样（按比例）
  const olderTokens = olderHalf.reduce((s, m) => s + estimateMessageTokens(m), 0);
  const sampleRatio = actualBudgetForOlder / Math.max(olderTokens, 1);
  console.log(`[slidingWindow] olderTokens=${olderTokens} sampleRatio=${sampleRatio.toFixed(4)}`);

  const sampledOlder: Message[] = [];
  let accumulatedTokens = 0;
  for (const msg of olderHalf) {
    accumulatedTokens += estimateMessageTokens(msg);
    // 保留第 1 条，然后按比例采样
    if (sampledOlder.length === 0 || accumulatedTokens >= (sampledOlder.length * actualBudgetForOlder / Math.max(olderHalf.length, 1))) {
      sampledOlder.push(msg);
    }
  }

  // 确保至少保留每 2 条中的 1 条
  const finalOlder: Message[] = [];
  for (let i = 0; i < olderHalf.length; i++) {
    if (i % 2 === 0 || i === olderHalf.length - 1) {
      finalOlder.push(olderHalf[i]);
    }
  }

  const result = [...headMessages, ...finalOlder, ...recentHalf];

  // 再次计算 token，如果仍超预算，递归压缩
  const resultTokens = result.reduce((s, m) => s + estimateMessageTokens(m), 0);
  console.log(`[slidingWindow] resultTokens=${resultTokens} resultLen=${result.length} exceedsBudget=${resultTokens > maxTokens}`);
  if (resultTokens > maxTokens && result.length > preserveHeadCount + 4) {
    // 简单策略：只保留头部 + 最近的一半
    const newTail = result.slice(preserveHeadCount);
    const halfTail = newTail.slice(Math.floor(newTail.length / 2));
    console.log(`[slidingWindow] RECURSIVE call with ${halfTail.length} messages`);
    // 递归返回前再次过滤孤儿，防止截断产生新的 tool_call/tool_result 不配对
    const recursiveResult = filterOrphanToolCalls([...headMessages, ...halfTail]);
    console.log(`[slidingWindow] RECURSIVE after orphan filter: ${headMessages.length + halfTail.length} → ${recursiveResult.length}`);
    return recursiveResult;
  }

  return filterOrphanToolCalls(result);
}

/** 估算一组消息的 token 数（对外暴露，供工具循环内的上下文裁剪复用） */
export function estimateMessagesTokens(messages: Message[]): number {
  return (messages || []).reduce((s, m) => s + estimateMessageTokens(m), 0);
}

/**
 * 把消息切成「不可拆分的组」，用于安全裁剪。
 *
 * 一组 = 一条带 tool_calls 的 assistant + 紧跟其后、id 能配对上的所有 tool 结果。
 * 其余消息各自成组。
 *
 * 为什么要分组：MiniMax 严格校验 tool_call 与 tool result 必须一一对应，
 * 逐条裁剪会留下孤儿 → 上游 400 "tool call result does not follow tool call (2013)"。
 * 整组删除则永远配对。
 */
function groupMessagesForTrimming(messages: Message[], startIndex: number): Message[][] {
  const groups: Message[][] = [];
  let i = startIndex;
  while (i < messages.length) {
    const m = messages[i];
    const tcs = (m as any).tool_calls;
    if (m.role === 'assistant' && Array.isArray(tcs) && tcs.length > 0) {
      const ids = new Set(tcs.map((tc: any) => tc?.id).filter(Boolean));
      const group: Message[] = [m];
      let j = i + 1;
      while (
        j < messages.length &&
        messages[j].role === 'tool' &&
        (messages[j] as any).tool_call_id &&
        ids.has((messages[j] as any).tool_call_id)
      ) {
        group.push(messages[j]);
        j++;
      }
      groups.push(group);
      i = j;
      continue;
    }
    groups.push([m]);
    i++;
  }
  return groups;
}

export interface RunningContextOptions {
  /** 整个数组（含 system）的 token 预算 */
  maxTokens: number;
  /** 保留最近 N 个工具轮次原文（更老的只留摘要） */
  keepRecentRounds?: number;
  /** 头部锚定消息条数（system 之后） */
  preserveHeadCount?: number;
  /** 老轮次工具结果截断长度 */
  oldToolMaxChars?: number;
  /** 最近轮次工具结果截断长度（给足，模型要看清刚刚跑出来的东西） */
  recentToolMaxChars?: number;
}

/**
 * 工具循环内的上下文压缩。
 *
 * 背景 (2026-12-25)：`buildHistoryMessages` / `pruneContext` 只在**进循环前**
 * 跑一次，循环里每轮往 finalMessages 追加 assistant + tool（含完整 shell 输出 /
 * 文件内容 / 模型思考原文），全程不再裁剪。实测一个会话从 1 条涨到 127 条，
 * 主模型直接被上游打回 "context window exceeds limit"。
 *
 * 策略（按省 token 效率排序，且永不破坏 tool_call 配对）：
 *   1. 老轮次的 tool 结果截断成摘要（大头都在这里）
 *   2. 仍超预算 → 整组丢弃最老的工具轮次
 *   3. system、头部意图锚点、最后一条 user 问题、最近 N 轮 —— 永远保留
 *
 * 返回新数组；未超预算时原样返回（引用不变，调用方可据此判断有没有动过）。
 */
export function compactRunningContext(
  messages: Message[],
  opts: RunningContextOptions
): { messages: Message[]; tokensBefore: number; tokensAfter: number; droppedGroups: number; truncatedTools: number } {
  const {
    maxTokens,
    keepRecentRounds = 3,
    preserveHeadCount = 2,
    oldToolMaxChars = 1200,
    recentToolMaxChars = 8000,
  } = opts;

  const tokensBefore = estimateMessagesTokens(messages);
  const noop = { messages, tokensBefore, tokensAfter: tokensBefore, droppedGroups: 0, truncatedTools: 0 };
  if (!messages || messages.length === 0 || tokensBefore <= maxTokens) return noop;

  // system 永远保留，且不参与分组
  const hasSystem = messages[0]?.role === 'system';
  const systemMsgs = hasSystem ? [messages[0]] : [];
  const groups = groupMessagesForTrimming(messages, hasSystem ? 1 : 0);

  // 最近 keepRecentRounds 组 = 原文区，其余 = 老区
  const recentCount = Math.max(0, keepRecentRounds);
  const splitAt = Math.max(0, groups.length - recentCount);

  // Step 1: 截断老轮次的 tool 结果
  let truncatedTools = 0;
  const shrunk: Message[][] = groups.map((g, gi) => {
    const limit = gi >= splitAt ? recentToolMaxChars : oldToolMaxChars;
    return g.map((m) => {
      if (m.role !== 'tool') return m;
      const raw = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
      if (raw.length <= limit) return m;
      truncatedTools++;
      return truncateToolContent(m, limit);
    });
  });

  // Step 2: 必保留组下标集合
  //   - 头部 preserveHeadCount 组（用户意图锚点）
  //   - 最后一条 user 问题所在组（否则模型不知道在答什么）
  //   - 最近 recentCount 组
  const mustKeep = new Set<number>();
  for (let i = 0; i < Math.min(preserveHeadCount, shrunk.length); i++) mustKeep.add(i);
  for (let i = splitAt; i < shrunk.length; i++) mustKeep.add(i);
  for (let i = shrunk.length - 1; i >= 0; i--) {
    if (shrunk[i].some((m) => m.role === 'user')) { mustKeep.add(i); break; }
  }

  const systemTokens = estimateMessagesTokens(systemMsgs);
  const groupTokens = shrunk.map((g) => estimateMessagesTokens(g));
  const sumKept = (keep: Set<number>) =>
    systemTokens + [...keep].reduce((s, i) => s + groupTokens[i], 0);

  // Step 3: 从最老的可丢弃组开始删，直到进预算
  const kept = new Set<number>(mustKeep);
  let droppedGroups = 0;
  const droppable = shrunk
    .map((_, i) => i)
    .filter((i) => !mustKeep.has(i))
    .sort((a, b) => a - b);
  for (const i of droppable) {
    if (sumKept(kept) <= maxTokens) break;
    kept.delete(i);
    droppedGroups++;
  }

  const out = [...systemMsgs, ...[...kept].sort((a, b) => a - b).flatMap((i) => shrunk[i])];
  // 兜底：万一有组间引用没配对干净
  let finalResult = filterOrphanToolCalls(out);

  // Step 4: 删无可删还是超预算（必保留组自己就装不下）→ 逐级加码压缩。
  // 分级而不是一刀切到 400：最近一轮工具输出往往是模型决定下一步动作的
  // 唯一依据，砍太狠等于让它失忆瞎猜（实测会退化成「反复读同一个文件」）。
  // 只压 tool：assistant 的 tool_calls.arguments 必须保持合法 JSON，
  // 截断它会触发上游 400（实测 "tool call result does not follow tool call"）。
  let tokensAfter = estimateMessagesTokens(finalResult);
  if (tokensAfter > maxTokens) {
    // [老轮次上限, 最近轮次上限]，从宽松到激进，压到进预算为止
    const ladder: Array<[number, number]> = [[400, 3000], [400, 1000], [300, 400]];
    for (const [oldLimit, recentLimit] of ladder) {
      if (tokensAfter <= maxTokens) break;
      const tailFrom = Math.max(0, finalResult.length - (keepRecentRounds * 2 + 1));
      finalResult = finalResult.map((m, idx) => {
        if (m.role !== 'tool') return m;
        const limit = idx >= tailFrom ? recentLimit : oldLimit;
        const raw = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
        if (raw.length <= limit) return m;
        truncatedTools++;
        return truncateToolContent(m, limit);
      });
      finalResult = filterOrphanToolCalls(finalResult);
      tokensAfter = estimateMessagesTokens(finalResult);
    }
    console.warn(
      `[compactRunningContext] 必保留组超预算 → 逐级压缩工具结果，现 ~${tokensAfter} tokens` +
      (tokensAfter > maxTokens ? `（仍超 ${maxTokens}，已压到极限）` : '')
    );
  }

  console.log(
    `[compactRunningContext] ${messages.length} → ${finalResult.length} 条, ` +
    `~${tokensBefore} → ~${tokensAfter} tokens (预算 ${maxTokens}, ` +
    `截断 ${truncatedTools} 个工具结果, 丢弃 ${droppedGroups} 个工具轮次)`
  );

  return { messages: finalResult, tokensBefore, tokensAfter, droppedGroups, truncatedTools };
}

/** 清理消息中的 @AgentName 提及 */
export function cleanMentions(content: string): { cleanContent: string; mentions: string[] } {
  const mentions = content?.match(/@[^\s@]+/g)?.map((m: string) => m.substring(1)) || [];
  const cleanContent = content?.replace(/@[^\s@]+/g, '$1').trim() || '';
  return { cleanContent, mentions };
}

export default {
  buildSystemMessage,
  transformMessage,
  normalizeToolCallId,
  buildHistoryMessages,
  cleanMentions,
  invalidateSystemCache,
  filterOrphanToolCalls,
};
