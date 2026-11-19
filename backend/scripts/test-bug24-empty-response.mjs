/**
 * Bug #24 验证：代理把上游错误包成 HTTP 200 + 错误 JSON（无 choices）时，
 * chats.ts 必须把它当失败处理（throw → 进入模型切换重试链），
 * 而不是静默返回空响应（SSE [DONE] 无内容 = 用户看到「停止响应」）。
 */
import http from 'node:http';

// 场景矩阵
const SCENARIOS = [
  { name: '200 + 402 额度耗尽包装', status: 200, body: { type: 'error', error: { type: 'insufficient_balance_error', message: '当前已达到 Token Plan 用量上限 (2067)', http_code: '402' } } },
  { name: '200 + 503 auth_unavailable 包装', status: 200, body: { error: { message: 'auth_unavailable: no auth available', type: 'server_error' } } },
  { name: '正常响应（对照）', status: 200, body: { choices: [{ message: { role: 'assistant', content: '正常回复内容' }, finish_reason: 'stop' }] } },
];

const PORT = 18080;
const server = http.createServer((req, res) => {
  let b = '';
  req.on('data', c => (b += c));
  req.on('end', () => {
    const body = JSON.parse(b || '{}');
    // 按请求内容路由场景：模型名带 -ok 的走正常，其余轮流出错误
    const model = body.model || '';
    if (model.includes('ok-model')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(SCENARIOS[2].body));
      return;
    }
    // 错误模型：交替返回两种包装错误
    const s = SCENARIOS[(errFlip++) % 2];
    res.writeHead(s.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(s.body));
  });
});

let errFlip = 0;

server.listen(PORT, async () => {
  console.log(`mock proxy on :${PORT}`);

  // ===== 模拟修复后的 chats.ts 解析逻辑 =====
  const parseResponse = async (model) => {
    const reqBody = JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }], stream: false });
    const res = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: reqBody
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const choice = data.choices?.[0];

    // --- 修复逻辑（Bug #24）---
    if (!choice) {
      const errInfo = data?.error || {};
      const providerMsg = typeof errInfo.message === 'string'
        ? errInfo.message.slice(0, 200)
        : JSON.stringify(data).slice(0, 200);
      throw new Error(`模型通道返回错误（无 choices）: ${providerMsg}`);
    }
    // --- 修复逻辑结束 ---

    return choice.message?.content || '';
  };

  const results = [];
  // 场景 1+2：错误包装 → 必须抛错
  for (let i = 0; i < 2; i++) {
    try {
      const content = await parseResponse('bad-model');
      results.push({ case: `错误包装 #${i + 1}`, ok: false, detail: `未抛错！返回: "${content}"` });
    } catch (e) {
      const isExpected = e.message.includes('模型通道返回错误');
      results.push({ case: `错误包装 #${i + 1}`, ok: isExpected, detail: isExpected ? `正确抛错: ${e.message.slice(0, 60)}...` : `错误类型不对: ${e.message}` });
    }
  }
  // 场景 3：正常响应 → 不误伤
  try {
    const content = await parseResponse('ok-model');
    results.push({ case: '正常响应', ok: content === '正常回复内容', detail: content === '正常回复内容' ? '正常通过' : `误伤: "${content}"` });
  } catch (e) {
    results.push({ case: '正常响应', ok: false, detail: `误抛错: ${e.message}` });
  }

  let allPass = true;
  for (const r of results) {
    console.log(`${r.ok ? '✅' : '❌'} ${r.case}: ${r.detail}`);
    if (!r.ok) allPass = false;
  }
  console.log(allPass ? '\n=== PASS — 修复逻辑验证通过 ===' : '\n=== FAIL ===');
  server.close();
  process.exit(allPass ? 0 : 1);
});
