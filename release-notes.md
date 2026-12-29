## Release v0.3.36

### ✨ Features
- **启动端口可配置（默认 3001）** — 端口优先级统一为
  `命令行参数 > PORT > OPENCLAW_PORT > 默认 3001`
  - `npm start -- --port 4000` / `--port=4000` / `-p 4000`
  - `npm run dev -- --port 4000 --ui-port 4300`
  - `scripts/start-windows.cmd 3002`、`scripts/start-windows.ps1 3002`、`./scripts/start-linux.sh 3002`
  - 新增 `backend/src/config/port.ts`，同时支持 `--host` / `HOST` / `OPENCLAW_HOST`
  - 非法端口（0、非数字、越界）统一回退 3001 并给出 WARN 提示
- **前端统一走 `apiUrl()`** — 移除 16 处硬编码 `http://localhost:3001`，
  生产模式下前后端同源走相对路径 `/api`，不再随端口变化而失效

### 🔧 Fixes
- **上下文预算按模型真实窗口计算** — 不再按 `maxTokens*4` 估算，
  改用模型的 `contextWindow`（缺省 128000），模型切换时重新计算
- **工具轮次封顶** — 单模型 40 轮、全模型链 60 轮，防止模型循环空转烧 Token
- **回灌上下文时剥离思考原文** — Think 内容不再挤占上下文预算
- **跳过处于限流冷却期的备用模型** — 避免切换到同样被限流的模型

### 📦 Release / 打包
- **发布包启动脚本目录解析修复** — 脚本复制到发布包根目录后，
  `backend/` 与脚本同级（仓库中则与 `scripts/` 同级）；
  启动脚本改为探测 `backend/package.json` 自动适配两种布局
- **Windows CMD 启动脚本修复** — 优先定位真实 `node.exe`
  （`where node` 可能命中 yarn 的 `node.cmd` 包装，未加 `call` 会导致脚本提前退出），
  统一改用 `call npm start`
- **三平台启动脚本换行格式归位** — CMD / PS1 为 CRLF，Linux 脚本为 LF
- **版本号三处同步** — 根目录 / backend / ui 的 package.json 统一为 0.3.36

### 🧪 Testing
- 端口配置单元测试 15 项
- ModelResponseHelper 单元测试 18 项
- 上下文压缩单元测试 17 项
- Think-only 响应单元测试 16 项
- Windows 启动脚本端口矩阵验证（3002 / 4000 / 65535 / 0 / 非数字 / 越界 / 负数 / 空值）

### 📊 Summary
- **4** commits since v0.3.35
- Focus: 可配置启动端口、前端 API 地址去硬编码、上下文预算准确性、发布包启动脚本可用性

## Release v0.3.35

### 🔧 Fixes
- **「重发」删光整个对话**（Bug #25）— resend 把「含本条删除」的截断函数当成「保留本条」用，
  重发第一条消息时 `slice(0,0)` 删光全部消息；拆出 `deleteMessagesAfter` / `truncateMessagesAfterDual`
  专用函数，截断后历史为空直接拒绝空跑 LLM
- **代理错误被当成功 — SSE 静默空响应**（Bug #24）— OpenAI 兼容代理把上游 402/503/429 包成
  HTTP 200 无 choices，`res.ok` 即当成功 → 一个字不出就 [DONE]；现在校验响应体结构，
  进入模型切换重试链，全链路失败时 SSE 返回可见错误提示
- **对话页「团队成员」计数含孤儿副本**（Bug #23）— getProjectAgents 改为启用语义，
  与设置页、LLM 路由共享同一数据源语义
- **导入项目后设置页成员为空**（Bug #22）— 新增 workspace agent 文件扫描回填
  enabledAgentIds（目录∩全局池），孤儿不回填
- **切换成员 500「全局 Agent 不存在」**（Bug #21）— agents/global 路由改回纯全局池，
  列表数据源与操作查找源保持一致
- **启用团队成员后新对话找不到成员** — ProjectContext 缓存在 toggle 后立即刷新
- **会话文件跨项目错位** — 归位 + workspace 路径配置修复

### 📦 Release / 打包
- **release 包不再恢复维护者的项目列表** + 源码清除硬编码 API Key
- **release 包补 backend/agents/** — 修复发布包实例 toggle 成员 500 报错的根因
- **打包隐私检查强化** — 检测规则改通用模式（不写死密钥字面量，防脚本本身二次泄漏）
- **Windows 启动脚本** — 编码乱码、%VERSION% 占位符替换、CRLF 保底
- **版本号统一与自动同步** — 打包脚本 sed 同步三处 package.json，gitignore 补 zip 规则

### 📊 Summary
- **18** commits since v0.3.34
- Focus: agent 成员数据源一致性（#21/#22/#23）、LLM 响应链路健壮性（#24/#25）、发布包隐私与可用性

## Release v0.3.34

### ⚡ Performance
- **db.json 瘦身 125MB → 0.36MB（-99.7%）** — 会话正文不再在 db.json 里存全文副本
  - db.json 只保留会话元数据索引（id/title/时间戳/消息数），正文以项目文件为唯一真相源
  - `DbService.load()` 从 ~660ms 降到 ~10ms；`save()` 不再每次重写 125MB
  - 孤儿例外：项目 workspace 已删除的会话正文只此一份，仍保留全文防丢
- **tool 结果存储侧截断（8000 字符）** — 单条 2.4MB 的 shell 输出不再撑爆会话文件
  - 截断时包 JSON envelope，保证 tool result 仍是合法 JSON（MiniMax 严格校验）

### 🔧 Fixes
- **新建项目的会话消失 + LLM 收不到用户问题** — DbService 的 workspace 索引只在进程启动时构建一次，
  服务启动后新建的项目永远不在索引里，导致会话列表为空且 user 消息被静默丢弃
- **附件 base64 超 1MB 被 fastify 打回 413** — bodyLimit 提至 50MB，
  前端 fetch 非 2xx 时把错误写进 assistant 消息（不再静默空白）
- **LLM 看不到附件内容** — 附件解析结果改为 parsedAttachments 独立字段，仅在 LLM 请求边界合并
- **transformMessage JSON 还原误伤 user 消息** — 只对 role=tool 做 JSON 还原
- **/resend 只截断不触发 LLM** — 补全流式响应链路
- **edit_file 死循环耗尽 Token** — 连续无变化时直接终止模型循环
- **孤儿 tool_call 触发 2013 错误** — slidingWindow 裁剪后二次过滤孤儿 tool_call/tool_result
- **shell_exec self-kill** — taskkill / Stop-Process / pkill 误杀自身进程
- **PowerShell 命令转换** — cd 改 Set-Location、管道组合对象误报 exit code 1、unwrap 截断含分号命令

### ✨ Features
- **启动时数据同步服务** — 自动从项目目录导入会话，修复 DB_PATH 解析
- **新建项目默认启用 3 个 builtin 技能**（file-io / shell-cmd / inline-python-edit）
- **MiniMax-M3 tool_call 格式解析** + ChatDetailPage 加载状态
- **补充 /api/v1/chats/:id/status 端点** + 前端轮询兜底
- **release 包附 README 与一键启动脚本**（Windows CMD / PowerShell / Linux）

### 🧪 Testing
- 新增 `backend/scripts/regress-phase6.mjs` — 14 项端到端回归（覆盖新建项目、
  LLM 收发消息、附件上传、db.json 瘦身）
- 新增 `backend/scripts/test-tool-truncation-unit.mjs` — 10 项截断单元测试
  （重点验证截断后 JSON 结构不被破坏）

### 📊 Summary
- **71** commits since v0.3.33
- Focus: storage architecture, LLM context integrity, Windows shell compatibility
