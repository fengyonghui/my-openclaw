# My-OpenClaw 项目记忆

> 最后更新：2026-12-22

## 项目概述

**my-openclaw** 是一个多 Agent 协作开发平台，采用 monorepo 结构：
- `backend/` - Fastify 后端 (端口 3001)，纯 TypeScript，无数据库（文件存储）
- `ui/` - React + Vite + TypeScript + Tailwind CSS 前端 (端口 5173)

## 当前开发阶段

正在推进 **Phase 1-6 项目化改造**（多项目隔离架构）

### Phase 完成度

| Phase | 内容 | 完成度 | 备注 |
|-------|------|--------|------|
| Phase 0 | 基线梳理 | ✅ 完成 | |
| Phase 1 | Project 壳层 | ✅ 完成 | CRUD/import/ProjectContext |
| Phase 2 | Chat/Session 项目化 | 🔶 基本完成 | 核心 bug 已修复 |
| Phase 3 | Agent 项目化 | 🔶 部分完成 | Agent 绑定已修通 |
| Phase 4 | Runtime 隔离与并发 | 🔶 部分完成 | status API 已新增 |
| Phase 5 | Memory/Activity/Settings | 🔶 部分完成 | Activity 已增强 |
| **Phase 6** | **测试、灰度、上线** | 🔶 部分完成 | 文件解析功能已实现 |

## 技术细节

### 存储架构
- `backend/data/db.json` - 全局数据（项目列表、全局 Agent/Model/Skill、心跳配置）
- `backend/data/system-commands.json` - 系统命令（自动生成，不要手动修改）
- 各项目 `data/chats/*.json` - 按项目隔离的会话文件

**会话真相来源**：项目文件 `data/chats/<id>.json` 是**真实数据源**，db.json 只存**元数据索引**
- 读：项目文件优先 → db.json 兜底（`ChatStorageHelper.readChat`）
- 写：只写项目文件；db.json 由 `DataSyncService` 启动时同步（只存索引，不存正文）
- **前提**：项目 workspace 必须能通过 `DbService.getProjectWorkspace(projectId)` 解析到，
  否则写入被跳过、读取落空（见 Bug #13）——新建项目后务必确认该接口可用
- db.json 已从 125MB 瘦身到 **0.36MB**（见 Bug #15）；`DbService.load()` 从 ~660ms 降到 ~10ms

**db.json 瘦身后的会话条目结构**（`DbService.toChatIndex`）：
`{id, projectId, agentId, modelId, title, name, createdAt, updatedAt, messageCount, sessionMemory?, _indexOnly}`
- **不含 `messages` 正文** —— 正文只在项目文件里
- `_indexOnly: true` 标记索引条目；`getChatWithBody()` 据此区分「有正文」与「只有索引」
- `readChat` 兜底必须用 `getChatWithBody()`，用 `getChat()` 会把无正文的索引条目
  当成合法会话返回 → LLM 收到空历史答非所问（与 Bug #13 同类症状）
- **孤儿例外**：项目 workspace 目录已不存在的会话，正文只此一份，db.json 保留全文
  （判定见 `DbService.shouldKeepChatBody`：项目文件确实存在才降级为索引）

### 路径处理
- `PathService.ts` - Windows ↔ WSL 路径转换
- Windows: `d:\workspace\xxx` → WSL: `/mnt/d/workspace/xxx`
- **注意**: `getProjectWorkspacePath()` 不可双重调用

### 核心服务
- `DbService` - 全局数据读写
- `ProjectDataService` - 项目文件存储 (data/chats/)
- `ProjectChatService` - 项目会话 CRUD
- `HeartbeatService` - 心跳调度
- `PathService` - 跨平台路径
- `FileParserService` - 文档解析（Word/Excel/PDF/TXT/图片）
- `MemoryAutoSaveService` - 双层记忆自动提取（L1 会话层，L2 项目层 MEMORY.md）
- `MemoryFileHandler` - 手动记忆写入（"请注意"触发词 + "请牢记"等）

## 记忆系统

### 存储层次
| 层级 | 存储位置 | 触发方式 |
|------|----------|----------|
| 会话层 | `chat.json` → `sessionMemory[]` | 自动：LLM 提取最近 10 条消息 |
| 项目层 | 项目 `MEMORY.md` | 自动（每日分区）+ 手动（"请注意"前缀） |
| 数据库层 | `db.json` → `memories[]` | 自动同步 + 前端手动添加 |

### 记忆写入触发词（`MemoryFileHandler.ts`）
`请注意`、`请记住`、`记住`、`记住：`、`请牢记` — 触发后将内容追加到 MEMORY.md

### 摘要去重逻辑（写入前强制执行）
- 从 MEMORY.md 现有内容提取所有 `- [category] content（来源: ...）` 行
- 对每条内容做**规范化**：去空格 → 去中文标点 → 小写化
- 与待写入内容同样规范化后做 Set 比对，命中则跳过
- 同样逻辑适用于 `MemoryAutoSaveService.saveProjectMemory()` 和 `MemoryFileHandler.saveToMemoryFile()`

### MEMORY.md 格式
```markdown
## 2026-05-29 自动提取
**摘要**: 一句话描述

- [项目信息] 内容（来源: 来源描述）
- [技术决策] 内容（来源: 来源描述）
```

## 模型同步功能

### 后端接口
- `POST /api/v1/models/sync-from-provider` - 从当前 glue provider 自动同步所有可用模型
- 自动读取 db.json 中现有 glue 模型配置的 baseUrl/apiKey
- 保留现有模型的 temperature/maxTokens 设置
- 返回同步结果统计

### 前端入口
- `ui/src/pages/ModelsPage.tsx` - 新增「同步模型」按钮（绿色渐变）
- 显示同步结果提示（成功/失败）
- 同步后自动刷新模型列表

## 文件上传与 AI 解读功能

### 实现状态（Phase 6）

**前端** (`ui/src/pages/ChatDetailPage.tsx`)
- `addFileAsAttachment()` 函数：所有文件类型均通过 `FileReader.readAsDataURL` 读取 base64
- Word/Excel/TXT/PDF/图片均支持上传

**后端** (`backend/src/services/FileParserService.ts`)
- `parseFile()` - 统一分发入口
- `parseAttachments()` - 批量解析 attachments 数组
- `buildMessageWithAttachments()` - 将解析内容合并到用户消息文本

### Word 文档解析三层策略

| 策略 | 适用 | 方式 | 备注 |
|------|------|------|------|
| 1 | `.docx` | mammoth（内置 Node.js） | 主路径 |
| 2 | `.docx`+`.doc` | MinerU flash-extract | 兜底，免费无 token |
| 3 | `.doc` 兜底 | 二进制 UTF-16/GBK 扫描 | 纯 Node.js，无需依赖 |

- **MinerU CLI**: `~/.hermes/node/lib/node_modules/mineru-open-api-linux-x64/bin/mineru-open-api`
- **MinerU flash-extract 限制**: 10MB / 20页，无需 token
- **MinerU extract 模式**: 支持 `.doc`、表格识别、公式识别，需要 https://mineru.net/apiManage/token
- mammoth 只支持 `.docx`（ZIP/XML），不支持 `.doc` 二进制格式

### 支持的文件类型

| 类型 | 解析方式 | 后端模块 |
|------|----------|----------|
| `.docx` | mammoth → MinerU | FileParserService.parseWord |
| `.doc` | MinerU → 二进制扫描 | FileParserService.parseOldDoc |
| `.xlsx`/`.xls` | xlsx (SheetJS) | FileParserService.parseExcel |
| `.pdf` | pdf-parse | FileParserService.parsePdf |
| `.txt` | Node.js Buffer | FileParserService.parseText |
| 图片 | base64 透传 | FileParserService.parseImage |

### 消息内容合并格式
```
【Word 文档内容 - xxx.docx】
<提取的纯文本>
```

错误时在消息后追加：
```
📎 [xxx.doc]: <错误提示>
```

## ClawHub CLI 集成

**安装位置**: `~/.hermes/node/lib/node_modules/clawhub/`
**主要命令**:
- `clawhub search <query>` - 向量搜索技能
- `clawhub inspect <slug>` - 查看技能元数据（无需安装）
- `clawhub install <slug> --dir <path>` - 安装技能到本地目录
- `clawhub explore` - 浏览最新更新的技能

**工作流**: `clawhub search` → `clawhub inspect` → 读 SKILL.md → 调用对应工具

## 关键 Bug 修复记录

1. ✅ `chats.ts` 中 3 处双重 `getProjectWorkspacePath()` 调用 → 已修复
2. ✅ `db.chats.find()` → `ProjectChatService` → 已修复
3. ✅ DELETE 端点缺少 `projectId` query 参数 → 已修复
4. ✅ 新建会话时 `agentId/modelId` 未保存 → 已修复
5. ✅ mammoth 不支持 `.doc` 二进制格式 → 已修复（MinerU + 二进制扫描）
6. ✅ LLM 工具调用失败处理增强 (v0.3.16) → 已修复（JSON 解析、空响应检测等）
7. ✅ `handleJsonParseError` 兜底错误消息对 edit_file 场景不准确 → 已修复（2026-08-03，`ToolExecutor.ts:782-783`）
8. ✅ `chats.ts` / `StreamingChatHandler.ts` 中 `executeToolCall` 之后重复 `JSON.parse(原始截断 args)` 导致 "Unterminated string" 异常 → 已修复（2026-08-03）
   - `chats.ts` 3 处直接 `JSON.parse(toolCall.function.arguments)` 改为 `parseToolArgs()`（安全降级为空对象）
   - `StreamingChatHandler.ts` 2 处同理
9. ✅ `convertCmdToPowerShell` 缺少 CMD `if exist` 转换规则 → 已修复（2026-08-03，`ToolExecutor.ts:2038-2062`）
   - LLM 生成 CMD 风格的 `if exist D:\path\file.jar (echo JAR_FOUND) else (echo JAR_NOT_FOUND)` 命令
   - `convertCmdToPowerShell` 无匹配规则，直接透传，PowerShell 解析报 "Missing '(' after 'if'"
   - 新增转换：`if exist/unquoted-or-quoted-path (echo TRUE) [else (echo FALSE)]` → PowerShell `Test-Path` ternary
   - 同步更新 system prompt 警告 LLM 不要用 CMD 的 `if exist`
10. ✅ `unwrapPowerShellWrappers` 用 `lastIndexOf('"')` 找闭合引号 → 已修复（2026-08-04，`ToolExecutor.ts:1049-1100`）
    - LLM 把上一条命令的错误信息拼入新命令时（如 `"netstat -ano - Command failed: ..."`），
      `lastIndexOf` 停在错误信息末尾的引号上，导致引号不匹配报 "The string is missing the terminator"
    - 新增 `findLastUnescapedQuote()` 逐字符扫描，跳过 `\"` 转义引号，找到真正匹配的闭合引号
    - 已处理：`if exist`、`Unterminated string`（`parseToolArgs` 安全降级）、`Tee-Object` 管道等场景
11. ✅ MiniMax 推理模型工具调用格式未匹配 → 已修复（2026-08-04，`ModelRequestor.ts`）
12. ✅  缺少 curl -d JSON 引号转义 → 已修复（2026-08-07，）
   - LLM 生成 curl -d "{"key":"value"}" 时，内层 " 被 PowerShell 当作字符串结束符
   - 新增末尾 -d "..." 匹配：扫描内层未转义引号，替换为 PowerShell 转义形式 "
   - 已处理：curl POST JSON body、双引号内嵌 JSON、单引号 JSON（跳过）
    - MiniMax 推理模型输出格式: `to=functions.read_file code<|message|>{...}<|call|>`
13. ✅ 新建项目的会话消失 + LLM 收不到用户问题 → 已修复（2026-10-30，commit `1850862`）
    - **根因**：`DbService.load()` 一旦 `this.data` 非 null 就返回缓存，`_loadUnchecked()` 进程生命周期内只执行一次，
      而 `rebuildWorkspaceCache()` 只写在 `_loadUnchecked()` 里。`createProject`/`importProject` push 完
      `db.projects` 只调 `save()`，`save()` 只更新 `fileMtime` 不重建索引 → **服务启动后新建的项目永远不在索引里**，
      `getProjectWorkspace()` 返回 null
    - **级联**：`createChatDual` 跳过项目文件写入 → `listChatsForProject` 提前 `return []`（列表空）
      → `ProjectDataService.addMessage` 因文件不存在**静默丢弃** user 消息 → LLM 只收到 systemMessage
      → 服务端报 `chat content is empty`，或答成"没有具体说明需要我做什么"
    - **修复**：`DbService.save()` 写盘后重建索引（覆盖所有项目增删改路径）；
      `ProjectDataService.addMessage` 文件不存在时打告警不再无声丢消息；
      `ChatStorageHelper.appendMessageDual` db.json 未命中时扫描项目目录兜底；
      前端 send 请求带 `projectId` 走快速路径
    - **注意**：`DbService.getAllProjectWorkspaces()` 是同步方法却 fire-and-forget 调 `load()`，
      缓存未建立时返回空数组（`readChat` 第 2 步扫描会落空）
14. ✅ 附件 base64 超 1MB 被 fastify 打回 413 → 已修复（2026-10-30，commit `1850862`）
    - fastify 默认 `bodyLimit` 1 MiB，而前端把附件 base64 直接塞 JSON body（比 binary 大 33%）
      → 后端 413 直接拒绝，前端表现为"提交后页面空白 + LLM 没响应"（SSE 收不到任何 chunk）
    - 修复：`bodyLimit` 提至 50 MiB + 前端 fetch 非 2xx 时把错误写进 assistant 消息（不再静默空白）
    - `extractToolCallsFromContent` 原有 3 种匹配模式（`<invoke>` / JS函数调用 / Markdown代码块），未覆盖此格式
    - 新增第 4 种模式正则：`/to=functions\.(\w+)\s+code<\|message\|>([\s\S]*?)<\|call\|>/gi`
15. ✅ db.json 膨胀到 125MB → 瘦身到 0.36MB → 已修复（2026-11-11）
    - **根因**：db.json 的 `chats` 数组存的是会话**全文副本**，与项目文件重复
      （184 条会话中 175 条项目文件里已有副本 —— 113MB 几乎全是冗余）；
      且热路径 `appendMessageDual` 只写项目文件不写 db.json → 副本长期陈旧
      （实测 27 条会话项目文件里的消息数比 db.json 更多）
    - **第二个根因**：88MB 是 tool 执行结果，而发给 LLM 前
      `ChatMessageBuilder.truncateToolContent` 已截到 4000 字符 —— LLM 永远看不到的部分
    - **修复**：`DbService.toChatIndex()` 投影，db.json 只存元数据索引（去 messages 正文）；
      `upsertChat` 写索引而非全文；`DataSyncService.syncChats()` 同步只推索引
      （遍历源改用 db.json 的 projects 列表，不再硬编码 KNOWN_WORKSPACES 的 8 个项目）
    - **孤儿例外**：项目 workspace 目录已不存在的会话（9 条）正文只此一份 → 保留全文
      （`shouldKeepChatBody`：项目文件确实存在才降级为索引，否则保留正文防丢）
    - **配套**：`getChatWithBody()` 区分「有正文」与「只有索引」，
      `readChat` 兜底改用它 —— 用 `getChat()` 会把无正文索引条目当成合法会话，
      LLM 收到空历史答非所问（与 Bug #13 同类症状）
    - **存储侧截断**：`ProjectDataService.truncateStoredToolContent` 把 tool 结果截到 8000 字符
      （LLM 侧仍按 4000 截，两者独立）；截断时包 JSON envelope 保证 tool result 仍是合法 JSON
      —— MiniMax 严格校验，直接 slice 会破坏结构导致整条请求被拒
    - **验证**：`backend/scripts/regress-phase6.mjs` 14/14 通过（覆盖 Bug #13/#14 场景）
16. ✅ 会话文件错位（跨项目目录）→ 已修复（2026-11-11）
    - **现象**：5 个会话文件存放在错误的项目目录下
      （my-openclaw 目录里 1 个 onewindow-dv + 2 个 openclaw-test 空壳；
      voice-monitor 目录里 2 个 onewindow-dv）
    - **根因**：`onewindow-dv` 项目在 db.json 里的 workspace 路径少了一层目录
      （配的 `d:\workspace\onewindow-dv`，实际是 `d:\workspace\onewindow\onewindow-dv`），
      路径解析不到时 `getAllProjectWorkspaces()` 的纯路径扫描会命中第一个有该 chatId 的目录，
      把错位固化下来 —— 之后每次读写都写进错目录
    - **修复**：
      1. db.json 里 onewindow-dv 的 workspace 路径改为正确路径
      2. 5 个错位文件移回 onewindow-dv（openclaw-test 空壳的 projectId 一并改写），
         备份在 `D:\workspace\_chat-move-backup-20261111`
      3. `DbService.getAllProjectWorkspaceEntries()` 新增带 projectId 的条目接口；
         `ChatStorageHelper.readChat` / `appendMessageDual` 扫描时校验
         「目录归属」与「文件自述 projectId」是否一致，**以文件自述为准**并告警
    - **验证**：全盘扫描 247 个会话文件错位归零；onewindow-dv 列表 71 条可读；
      归位的 3 个会话内容完整；回归 14/14（改用 qwen3.5-plus，MiniMax 通道当时额度耗尽）
17. ✅ 版本号漂移（package.json 0.1.0 vs 发布 v0.3.34）→ 已修复（2026-11-12）
    - **根因**：`package-release.sh` 只给发布包写版本号，仓库自身的
      root/backend/ui 三个 package.json 从不同步；AppShell.tsx 另有硬编码 '0.3.16'
    - **修复**：三 package.json 对齐 0.3.34；AppShell 改为 import ui/package.json；
      打包脚本打包前 sed 同步三个 package.json；.gitignore 补 dist.zip 规则
    - **验证**：/api/version 返回 0.3.34；Vite 内联 import 正常；回归 14/14
18. ✅ release 泄漏维护者项目列表 + 硬编码 API Key → 已修复（2026-11-12）
    - **现象**：新机器跑 v0.3.34 出现 8 个「恢复项目」（维护者的项目）
    - **根因**：DataSyncService.ts 硬编码 KNOWN_WORKSPACES（8 个项目路径）
      + syncModels / MemoryAutoSaveService 硬编码 API Key 默认值，全部编译进包
    - **修复**：
      1. 项目恢复改读 `backend/data/known-workspaces.json`（本机私有，gitignore，
         不进 release；缺失 = 空列表，新机器靠 UI 正常建项目）
      2. Key 只从 OPENCLAW_API_KEY 环境变量 / 项目模型配置取，缺失警告并跳过
      3. package-release.sh 打包后隐私安全检查：包内禁止 db.json /
         known-workspaces.json / session-events，dist JS 禁止硬编码 Key
    - **验证**：模拟 fresh install（移走两文件重启）→ 零「恢复项目」、
      /projects 返回 []；dev 数据恢复后 11 项目回归；包内 grep 泄漏为 0
    - **注意**：known-workspaces.json 是 dev 机新产物，重装系统后需从
      db.json 的 projects 重建（一条 node 命令可提取）
19. ✅ release 包缺 backend/agents/ → 启用团队成员 500 → 已修复（2026-11-12）
    - **根因**：GLOBAL_AGENTS_DIR = backend/agents/ 是运行时资源目录，
      打包脚本只复制 backend/dist + ui/dist，包里没有 agents/ →
      findGlobalAgentFile 读目录失败 → throw「全局 Agent 不存在」→ 500
    - **修复**：打包补 `cp -r backend/agents`；toggle 错误信息区分
      「目录缺失」与「Agent 不存在」；AgentsPage toggle 失败时 alert 后端详情
      （原来静默失败，UI 无反馈）
    - **验证**：解压新包独立起实例（3101 端口）：/agents/global 返回 4 个
      Agent、逐一 toggle 全 200、停用正确删文件、错误路径可读；
      启动日志零「恢复项目」
    - **教训**：release 打包必须包含所有运行时资源目录（agents/），
      而非只有 dist/ —— 用「解压新包 + 独立实例 + 真实 API」验证最可靠
20. ✅ 启用成员后新对话找不到成员（ProjectContext 缓存）→ 已修复（2026-11-13）
    - **根因**：ProjectProvider 的 useEffect 只依赖 [projectId]，设置页
      toggle 成员后 refreshKey++ 但没传给 Provider —— ChatDetailPage
      从 context 读到的还是挂载时空的 agents 缓存
    - **修复**：ProjectProvider 加 refreshKey prop（App.tsx 传入），
      useEffect 依赖 [projectId, refreshKey]；后端数据链路本来就正确
    - **验证**：tsc + Vite 热更新 + release 独立实例
      （建项目→toggle→立即查 /agents 返回该成员）
    - **教训**：App 级 context 的刷新信号必须贯通所有数据缓存层，
      否则「设置页保存了但对话页看不到」这类陈旧缓存 bug 会反复出现
21. ✅ 切换成员 500「全局 Agent 不存在」（agents/global 数据源错配）→ 已修复（2026-11-16）
    - **现象**：发布包实例 toggle 成员报 `全局 Agent 不存在: <时间戳id>`
    - **根因**：`GET /projects/:id/agents/global` 调 `DbService.getAgents(id)`，
      带 projectId 时**优先读项目 workspace/agents/ 目录** —— 项目目录里
      6 月残留的孤儿 agent 副本（全局池已删的旧 agent）被当作「可启用全局成员」
      返回给 UI；用户 toggle 它 → `toggleProjectAgent` → `findGlobalAgentFile`
      只扫 `backend/agents/` 全局池 → 找不到 → 500
      （该路由 8 月被误传 id，原始设计就是 `getAgents()` 纯全局池）
    - **修复**：路由改回 `DbService.getAgents()`（读全局池 backend/agents/），
      孤儿不再出现在「可启用成员」列表，无法被 toggle
    - **验证**：发布包独立实例（3101 端口）—— agents/global 只返回全局池 4 个；
      toggle 全局池成员 200 且文件正确复制到项目目录；孤儿 ID 直调 API 报明确错误
    - **教训**：「列表数据源」与「操作查找源」必须一致，同一资源的读端点和写端点
      不能一个读 A 目录一个查 B 目录 —— 否则列表里出现的东西点下去必炸
22. ✅ 导入项目后两页成员脱节（对话页 6 / 设置页 0 启用）→ 已修复（2026-11-16）
    - **现象**：发布包新实例导入 D:\workspace\test 后，对话页「团队成员」显示 6，
      设置页「已启用成员」一个都没有
    - **根因**：两页数据源不同 —— 对话页 `GET /projects/:id/agents` 读
      workspace/agents/ 文件目录（6 个文件全显示）；设置页用
      `enabledAgentIds` 过滤全局池（导入时硬编码 `[]`）→ 0。
      `importProject` / `createProject` / DataSyncService 恢复项目
      三处都硬编码 `enabledAgentIds: []`，不扫描 workspace 已有的 agent 文件
    - **修复**：新增 `DbService.scanProjectAgentFiles(workspace)`（目录∩全局池的
      agent ID 回填 enabledAgentIds，孤儿不回填）+
      `scanProjectPrivateAgentFiles(workspace)`（私有 PA_* 回填 projectAgents）；
      importProject 与 DataSyncService 恢复路径都调用
    - **验证**：`backend/scripts/test-bug22-import-agents.mjs` 5 项全过 +
      发布包独立实例（3101）完整复现用户流程：导入 → 对话页 6 / 设置页 4 启用
      （3 全局 + 1 私有），且设置页成员全部在对话页可见
    - **教训**：项目「启用状态」存了两个真相源（文件目录 + db 字段），
      任何新建/导入/恢复路径都必须两边对齐 —— 只写一边必然两页显示脱节
23. ✅ 对话页「团队成员」计数含孤儿副本（6 而非 4）→ 已修复（2026-11-16）
    - **现象**：#22 修复后导入 D:\workspace\test，设置页已启用 4，
      但对话页「团队成员」仍显示 6（多了 2 个孤儿副本 test/testa）
    - **根因**：`getProjectAgents()`（对话页数据源 `GET /projects/:id/agents`）
      直接读 workspace/agents/ 目录全部文件，不校验 enabledAgentIds ——
      目录里的孤儿副本（全局池已删）也被计入「团队成员」
    - **修复**：`getProjectAgents()` 改为与设置页完全一致的数据源：
      enabledAgentIds ∩ 全局池 + projectAgents（私有）；
      项目目录文件仅作为详情来源（优先用带项目定制化描述的文件版本）。
      与 chats.ts 的 LLM 路由 `allProjectAgents` 构建逻辑（同语义）对齐
    - **验证**：`backend/scripts/test-bug23-chat-members.mjs` 全过 +
      发布包独立实例（3101）复现用户流程：导入 → 对话页 4 = 设置页 4；
      toggle 启用 UX → 两页同步 5，再停用 → 回 4
    - **教训**：同一个「项目成员」概念的所有读端点（UI 列表 / 概览 / LLM 路由）
      必须共享同一套数据源语义 —— 各自实现一遍必然漂移出 6 vs 4 这种计数差
24. ✅ LLM「停止响应」无任何提示（代理错误包装被当成功）→ 已修复（2026-11-19）
    - **现象**：对话发出后 17 秒结束，SSE 正常 [DONE] 但一个字都没有，
      后端日志 `[DEBUG] Response content:` 后为空，无任何报错
    - **根因**：glue proxy 把上游错误（402 额度耗尽 / 503 auth_unavailable / 429）
      包成 **HTTP 200 + 错误 JSON（无 choices）**。chats.ts 只检查 `res.ok`，
      200 就当成功解析 → `choices?.[0]` undefined → `message {}` →
      `fullAssistantContent=''` 但 `success=true` → 落库/SSE 的
      `if (fullAssistantContent)` 不触发 → 静默 [DONE]（用户视角「停止响应」）
    - **修复**（`chats.ts` 两处）：
      1. 解析后校验 `choice` 存在，否则 throw「模型通道返回错误（无 choices）」
         进入现有模型切换重试链（failover 到可用模型，如 MiniMax 挂 → qwen 接管）
      2. 所有模型循环结束仍无内容时，SSE 写可见错误提示
         （⚠️ 模型未返回内容 + 可能原因），不再静默；空 assistant 不落库（保留历史截断修复约束）
    - **验证**：`test-bug24-empty-response.mjs`（mock 代理 3 场景：402 包装/503 包装/
      正常对照）全过 + 发布包独立实例（3101）端到端：破代理模型 → SSE 返回
      「❌ 彻底失败: 所有模型均不可用。最后错误: 模型通道返回错误（无 choices）: 额度耗尽」
    - **教训**：「HTTP 200」≠「业务成功」——OpenAI 兼容代理常把上游错误包成 200，
      必须校验响应体结构（choices 存在、content/tool_calls 至少一项非空），
      否则错误被静默吞掉，表现为最难排查的「无响应」
    - **当时触发背景**：MiniMax-M3 的 auth 池额度耗尽（Token Plan 上限），
      qwen3.5-plus 通道实测正常 —— 短期绕过：会话默认模型换非 MiniMax 通道
25. ✅ 点「重发」删光整个对话（resend 复用含本条删除的截断）→ 已修复（2026-12-03，commit `5721095`）
    - **现象**：ai-material-preview 项目会话 1796284959883 点重发第一条消息后，
      对话框全部消息丢失；后端日志 `[buildHistoryMessages] input.length=0` +
      上游 400 `chat content is empty`；落盘 chat 文件只剩 `messages: []`
    - **根因**：`POST /:id/resend` 把 fromMessageId（用户消息 id）传给
      `truncateMessagesDual` → `deleteMessagesFrom`，而后者语义是
      **含本条删除**（`slice(0, idx)`，删除按钮专用）。重发第一条消息时
      idx=0 → `slice(0,0)` 删光全部；重发中间消息时静默丢那条用户消息
      （问题内容没了，模型只看到旧上下文 → 答非所问，与 Bug #13 同症状）
    - **修复**：`ProjectDataService` 拆出 `deleteMessagesAfter`（保留本条，resend 专用）
      + `truncateMessagesAfterDual`（截断后历史为空 → 返回 null 拒绝空跑 LLM）；
      `/resend` 截断失败返回 500 保留原对话；`deleteMessagesFrom` 原语义不动（删除按钮）
    - **验证**：`tests/unit/chat-truncate.test.ts` 4 用例 + 真实实例 E2E
      （resend 首条 + stop → 首条消息幸存）；丢失会话已从 dev.log + git working
      tree 恢复到项目 data/chats/
    - **教训**：「重发」和「删除」对 fromMessageId 的语义天然相反（保留 vs 含本条删除），
      共享同一个截断函数必炸 —— 语义不同的操作必须各自有明确命名的函数
26. ✅ 推理模型输出预算被 reasoning 吃光 → 正文为空被当成功，「回复中断」→ 已修复（2026-12-22）
    - **现象**：HTTP 200 但 `message.content` 为空，`finish_reason=length`，
      `usage.completion_tokens_details.reasoning_tokens = 4096/4096`（MiniMax-M4 直连
      api.minimaxi.com；实测加大 max_tokens 到 16384 无效，模型只会推理更久）。
      非审核拦截（`output_sensitive=false`）。走代理的 M3 由代理把推理折进 content，不会空
    - **根因**：`chats.ts` 用 `message.content || ''` 判成功 → 空字符串也 `success=true`，
      既不触发模型切换链，又因空回复不落库 → 对话状态不前进 → 「重发」重放同一份上下文
      → 必然复现同样的空回复（同一 messageId 连发 3 次、结果相同）
    - **修复**：新增 `chats/ModelResponseHelper.ts`——空正文且有 reasoning 时用
      `requestFinalConclusion` 续写（带思考作 assistant 上下文、**不传 tools** 防再陷工具循环），
      续写也失败则 `buildDegradedAnswer` 降级；空正文且无 reasoning 才抛错走切换链；
      空响应兜底与「彻底失败」两条消息都改为**落库**
    - **同批修复**：① 用户中止被当成模型故障重试（136 条 `[Model Fail]` 里 107 条是 aborted），
      改为识别 AbortError 立即跳出整条链；② `chats.ts` 历史预算写死 `100`
      （2026-09-09 模块化迁移的回归，迁移前是 `getModelContextWindow - sysPromptTokens - 4K`）
      → 恢复动态预算；③ 备用模型改用 `selectAvailableModel` 跳过 429 冷却期
      （原先永远取 db.json 前两个）；④ `/resend` 接收并采用请求体 `content`/`attachments`
      （原先完全忽略，存储里文本为空时就是拿空消息跑 LLM）；
      ⑤ `stripThinkingFromHistory` 在 LLM 请求边界剥离 assistant 历史里的 `<think>`
      （实测 146,878 → 657 字符）
    - **验证**：`tests/unit/model-response-helper.test.ts` 18 用例 +
      `tmp/e2e-llm-interrupt.py` 9 项端到端（桩模型走真实 HTTP/SSE）全通过
    - **教训**：「HTTP 200 + choices 存在」仍不等于成功 —— content / tool_calls
      至少一项非空必须显式校验；且**空回复必须落库**，否则重发会永远停在同一状态
27. ✅ 正文判空漏算 think 块 + 工具循环不裁上下文 → 「回复中断」+ 上下文超限 → 已修复（2026-12-25）
    - **现象**：chat 1798201707943 / req-27 耗时 526 秒，最终响应 16443 字符里
      16441 是思考块、正文只剩 2 个空白字符；前端把整段思考当正文渲染，看不到结论。
      同一条请求里主模型先连续 3 次报 `context window exceeds limit (2013)`
    - **根因（4 个，叠加）**：
      ① `chats.ts` 判空用 `!rawContent.trim()`，但走 glue proxy 的 MiniMax-M3
        把推理折进 `content`（`reasoning_content` 为空），思考块非空 → 当成成功落库。
        `stripThinkTags` 当时**只 import 未调用**（死导入）
      ② `buildHistoryMessages` / `pruneContext` 只在**进工具循环前**跑一次，
        循环里 `finalMessages` 只 push 不裁 → messages 40 → 127 → 上游打回超限；
        且每轮把上万字思考原文回灌，模型「接着上次想」→ 再次烧光输出预算
      ③ `while (guard++ < 8)` 的 `guard` 声明在外层 while **里面**：内层跑满后正常退出
        （不抛异常 → `modelRetryCount` 不自增）→ 外层条件仍成立 → guard 归零重来，
        **封顶完全失效**（实测 37 次模型调用 / 51 次工具执行）
      ④ 前端 `message-renderer.tsx` 的 `END_THINK` 写成 `'[/think]'`（方括号），
        模型吐的是 `` → `lastIndexOf` 恒为 -1 → think 永不折叠
    - **关键实测数据**（`getModelContextWindow` 的 `maxTokens*4` 估算不可信）：
      | 模型 | 真实 prompt 上限 | 估算值 | 偏差 |
      |---|---|---|---|
      | MiniMax-M2.5-highspeed | 197,688 通过 / 199,722 被拒 → 配 196608 | 16384 | 小 12 倍 |
      | MiniMax-M3 | 388,771 通过 → 配 385000 | 16384 | 小 24 倍 |
      标定 chars/token ≈ 3.95（英文）；`(2013)` 是 MiniMax **错误码**不是 token 数
    - **修复**：
      ① `ModelResponseHelper` 新增 `extractThinkContent` / `requestSummaryWithoutTools`；
        判空改成 `stripThinkTags(rawContent)`，思考来源 `reasoning_content || content 内的块`
      ② `ChatMessageBuilder` 新增 `compactRunningContext`：按**工具轮次分组**裁剪
        （assistant+其 tool 结果同生共死，避免孤儿触发 400）、只截 tool 不截
        `tool_calls.arguments`、system/头部/最后一条 user 必留；每轮工具后 + 切模型后各压一次
      ③ `guard` → 跨重试累计的 `toolRounds`（单模型 40 / 整链 60），打满走
        `requestSummaryWithoutTools` 收尾而不是静默结束
      ④ token 估算改 CJK 感知（汉字按 1 token，原 chars/4 低估 4 倍），
        并补算 assistant 带 tool_calls 时被漏掉的 `content`
      ⑤ 上下文预算扣掉 `toolsTokens` + `maxTokens`，切模型按新窗口重算；
        模型配置新增 `contextWindow`（后端类型 + db.json + 模型管理页表单）
      ⑥ 超限报错不再原样重试：捕获 `context window` 关键字后先把上下文砍半再重试
      ⑦ 前端 `END_THINK`/`START_THINK` 收敛到 `think-content.ts` 的 `parseThinkContent`
    - **验证**：`tests/unit/think-only-response.test.ts` 16 用例 +
      `tests/unit/running-context-compaction.test.ts` 14 用例（含「任意预算下 tool_call
      配对不变量」参数化用例）；用线上真实那条 16443 字响应跑新判据确认识别为空正文
    - **教训**：
      - 「正文是否为空」必须以**剥离思考块之后**的长度为准，`content` 非空 ≠ 有正文
      - 循环内的上下文必须**每轮**重新裁剪，进循环前算一次预算等于没算
      - 循环守卫计数器必须声明在**封顶作用域之外**，否则每次重试归零＝没有上限
      - 上游窗口不能由输出预算反推，要实测并写进配置
      - 探测上游真实上限会**烧 Token Plan 额度**（本次把 MiniMax 套餐打到 2056/2067 上限）

## Agent 角色
- `architect_agent.md` - 系统架构师
- `backend_agent.md` - 后端工程师
- `frontend_agent.md` - 前端工程师
- `ux_agent.md` - UI/UX 设计
- `pm_agent.md` - 产品经理
- `qa_agent.md` - QA 工程师

## MEMORY.md 维护规范

**核心原则**：只存稳定事实，不存临时任务状态和会话过程。

**写入前进行摘要去重**：
1. **合并同类项** — 同模块的多条修复记录合并为一个条目
2. **去除过程细节** — 不存"尝试了 A 方法失败"、"改了 B 代码"等过程，只存最终结论
3. **去除重复状态** — Active State / Pending User Asks / In Progress 等会话过程不写入
4. **稳定事实优先** — Bug 修复、技术决策、路径约定、工具版本等持久化信息才写入
5. **结构化压缩** — 用表格替代列表过长项，用分层标题减少重复描述

**MEMORY.md 只应包含**：
- 项目结构和技术栈（稳定）
- Bug 修复记录（最终结论，只留一条）
- 关键路径约定和坑点（避免重复踩坑）
- 工具安装和配置状态（持久化）
- Phase 完成度（定期更新）

**MEMORY.md 不应包含**：
- 任务进度和 TODO
- Active State / In Progress 等临时状态
- 具体错误日志和堆栈
- 已被覆盖的方案和尝试过程
- 用户 Ask 的详细描述

## 2026-06-03 自动提取
**摘要**: 更新了模型同步接口，并计划将 Gemini 3 Pro 模型配置更新为 Gemini 3.1 Pro。

- [项目信息] 项目包含 ui/src/pages/SettingsPage.tsx 文件。（来源: 第[5]至[7]条工具返回信息）
- [项目信息] 项目使用 db.json 存储模型配置，且 models.ts 中新增了 sync-from-provider 接口。（来源: 第[9]条和第[10]条助手思考内容）
- [技术决策] 在 models.ts 中新增 sync-from-provider 接口用于从提供商同步模型。（来源: 第[9]条助手思考内容）
- [待办事项] 检查后端是否运行，验证并调用新接口，确认前端是否需要更新调用逻辑。（来源: 第[9]条助手思考内容）
- [待办事项] 在 db.json 中将 Gemini 3 Pro 模型配置更新为 Gemini 3.1 Pro。（来源: 第[10]条助手思考内容）
**摘要**: 用户要求编写并运行一个测试特定接口的 PowerShell 脚本。

- [待办事项] 编写并运行 PowerShell 脚本测试 http://localhost:3001/nonexistent 接口。（来源: 用户在消息[1]中提出）
- [用户偏好] 偏好使用 PowerShell 编写测试脚本并使用 shell_exec 工具执行。（来源: 用户在消息[1]中提出）
**摘要**: 用户要求编写并运行一个测试本地接口的 PowerShell 脚本，但因故未成功执行。

- [用户偏好] 偏好使用 PowerShell 编写测试脚本，并通过 shell_exec 工具直接运行。（来源: 第1条用户消息）
- [待办事项] 编写 PowerShell 脚本测试 http://localhost:3001/nonexistent 接口并处理异常。（来源: 第1条用户消息）
**摘要**: 创建并运行了用于测试不存在接口的 PowerShell 脚本，并确定了脚本存放路径。

- [项目信息] 测试脚本保存在 `pm/test-nonexistent.ps1` 中。（来源: 助手在消息[2]中的回复）
- [技术决策] 使用 PowerShell 的 try-catch 结构请求接口，成功时用 ConvertTo-Json 输出，失败时打印错误。（来源: 用户在消息[1]中的请求）
- [用户偏好] 偏好使用 shell_exec 工具直接运行编写的脚本。（来源: 用户在消息[1]中的请求）


## 2026-06-07 自动提取
**摘要**: 从项目中移除 Gemini 3 Pro 模型并切换为 Gemini 3.1 Pro，已修改 ModelsPage.tsx 文件。

- [技术决策] 移除 Gemini 3 Pro 模型，并在 Antigravity 最新版本中切换为 Gemini 3.1 Pro。（来源: 用户在消息[1]中提出）
- [项目信息] 已对 ModelsPage.tsx 文件进行修改以确认移除 Gemini 3 Pro 模型。（来源: 助手在消息[2]中确认）
**摘要**: 确认系统中 Gemini 3 Pro 模型的清理情况，排查了相关组件文件中的引用。

- [项目信息] 项目正在进行 OpenClaw 项目化改造，引入 Project 作用域。（来源: 系统项目信息）
- [项目信息] 曾进行过移除 "Gemini 3 Pro" 模型并切换至 "Gemini 3.1 Pro" 的修改。（来源: 助手回复[8]）
- [项目信息] 经排查确认 ui/src/components/model/AddModelDialog.tsx 中不包含 "gemini" 引用。（来源: 助手回复[10]）


## 2026-06-08 自动提取
**摘要**: 首页版本信息展示功能已完成，修改了 AppShell.tsx 组件以从 package.json 引入并展示版本号。

- [项目信息] 首页版本信息展示已完成，修改了 ui/src/components/layout/AppShell.tsx 文件。（来源: 助手回复[2]）
- [技术决策] 通过从 package.json 引入版本号，并在左侧边栏底部展示。（来源: 助手回复[2]）
**摘要**: 完成了在项目侧边栏及未选择项目时的首页（ProjectListPage）展示版本号的功能。

- [项目信息] 当没有 projectId 时，系统会渲染 ProjectListPage 且该页面不被 AppShell 包裹。（来源: 助手在消息 [10] 中对首页路由逻辑的分析）
- [技术决策] 通过从 package.json 引入 version，在 AppShell 侧边栏和 ProjectListPage 中展示版本号。（来源: 助手在消息 [9] 和 [10] 中对版本号显示改动的说明）
**摘要**: 实现了版本号的动态获取，通过后端 API 读取 package.json 中的版本并在前端首页展示。

- [项目信息] 未选择项目时的首页是 ProjectListPage.tsx，该页面没有被 AppShell 包裹。（来源: 助手在对话 [4] 中的分析）
- [技术决策] 版本号展示需与 release 一致，决定通过后端 GET /api/version 接口动态获取。（来源: 用户在对话 [5] 中的要求及助手在对话 [10] 中的总结）
- [技术决策] 后端新增 GET /api/version 接口，从根目录 package.json 中读取 version 字段并返回。（来源: 工具在对话 [7]、[8] 中的操作及助手在对话 [10] 中的总结）
- [技术决策] 前端 ProjectListPage.tsx 等页面移除了静态导入版本号，改为动态调用后端接口获取。（来源: 助手在对话 [10] 中的总结）


## 2026-07-06 自动提取
**摘要**: 在stock项目中成功添加了私有成员“高级基金经理”，并更新了db.json配置文件。

- [项目信息] stock项目新增了私有成员“高级基金经理”，包含角色、描述、类型和ID等信息。（来源: 用户在消息[1]中要求添加，助手在消息[2]中确认完成）
- [技术决策] 项目成员等数据持久化存储在 backend/data/db.json 文件中。（来源: 助手在消息[2]中展示的实际修改文件路径）
## 📝 2026/07/06 17:19
- [自动提取] 在stock项目中成功添加了私有成员“高级基金经理”，并更新了db.json配置文件。

- stock项目新增了私有成员“高级基金经理”，包含角色、描述、类型和ID等信息。
- 项目成员等数据持久化存储在 backend/data/db.json 文件中。
**摘要**: 为 stock 项目在 backend/data/db.json 中配置并新增了 Finance 分类的技能。

- [项目信息] 为 `stock` 项目添加了 Finance 分类下的技能配置，修改了 `backend/data/db.json`。（来源: 助手在消息[2]中的回复）
- [技术决策] 使用 `backend/data/db.json` 文件中的 `availableSkills` 字段来配置和存储可用技能。（来源: 助手在消息[2]中的回复）
## 📝 2026/07/06 17:50
- [自动提取] 为 stock 项目在 backend/data/db.json 中配置并新增了 Finance 分类的技能。

- 为 `stock` 项目添加了 Finance 分类下的技能配置，修改了 `backend/data/db.json`。
- 使用 `backend/data/db.json` 文件中的 `availableSkills` 字段来配置和存储可用技能。


## 2026-07-07 自动提取
**摘要**: 为 stock 项目配置了 Finance 技能，并安装了 ClawHub 搜索结果中的 stock 相关技能。

- [项目信息] 为 `stock` 项目添加了 Finance 分类下的 6 个技能配置，修改了 `backend/data/db.json`。（来源: 第[8]条助手回复）
- [项目信息] 将 ClawHub 搜索结果中的 stock 相关技能加入 `stock` 项目，修改了 lock.json 和 SKILL.md。（来源: 第[10]条助手回复）
- [技术决策] 使用临时脚本 `tmp-install-stock.mjs` 来执行 stock 相关技能的安装。（来源: 第[10]条助手回复）
## 📝 2026/07/07 09:53
- [自动提取] 为 stock 项目配置了 Finance 技能，并安装了 ClawHub 搜索结果中的 stock 相关技能。

- 为 `stock` 项目添加了 Finance 分类下的 6 个技能配置，修改了 `backend/data/db.json`。
- 将 ClawHub 搜索结果中的 stock 相关技能加入 `stock` 项目，修改了 lock.json 和 SKILL.md。
- 使用临时脚本 `tmp-install-stock.mjs` 来执行 stock 相关技能的安装。

## 2026-08-03 自动提取
**摘要**: 修复了 ToolExecutor 中 handleJsonParseError 兜底错误消息对 edit_file 场景不准确的问题。

- [技术决策] 将兜底错误消息从"无法写入/分多次写入"改为"无法执行工具调用/分步骤 read_file + edit_file 小块替换"，适用于所有被截断的工具调用（edit_file、write_file 等）。修复文件：`backend/src/routes/chats/ToolExecutor.ts:782-783`。（来源: 用户报告 edit_file Unterminated string 错误后分析并修复）
- [项目信息] `handleJsonParseError` 支持 5 种 JSON 修复策略（Unterminated string / Unexpected end / 控制字符 / 单引号 / 片段提取），全部失败后返回结构化错误。（来源: 代码分析）


