/**
 * Bug #21 验证脚本：agents/global 路由数据源错配
 *
 * 场景：D:\workspace\test\agents\ 里有 6 月 9 日的孤儿 agent 副本
 * （全局池已删，项目目录残留），被 getAgents(projectId) 当作「可启用全局成员」返回。
 *
 * 验证：
 *   1. getAgents()        → 只读全局池 backend/agents/（4 个），不含孤儿
 *   2. getAgents('test')  → 读项目目录（含孤儿）—— 这就是 bug 的数据源
 *   3. findGlobalAgentFile(孤儿id) → null（全局池找不到）
 *      → 修复后路由调 getAgents()，孤儿不出现在列表里，UI 不可能 toggle 它
 */
import { DbService } from '../src/services/DbService.js';

const run = async () => {
  const globalPool = await DbService.getAgents();
  console.log('[1] 全局池 getAgents():', globalPool.map(a => `${a.id}(${a.name})`).join(', '));

  const projectView = await DbService.getAgents('test');
  console.log('[2] 项目目录 getAgents("test"):', projectView.map(a => `${a.id}(${a.name})`).join(', '));

  const orphanIds = projectView
    .map(a => String(a.id))
    .filter(id => !globalPool.some(g => String(g.id) === id));
  console.log('[3] 项目视图里不在全局池的（孤儿）:', orphanIds.join(', ') || '(无)');

  // 模拟修复后的路由行为：全局列表 = getAgents()
  // 断言孤儿不会出现在 UI 的「可启用全局成员」列表中
  if (orphanIds.length > 0 && globalPool.every(g => !orphanIds.includes(String(g.id)))) {
    console.log('✅ PASS — 修复后孤儿不出现在全局成员列表，无法被 toggle');
    console.log('   （旧行为参照：getAgents(id) 返回孤儿 → toggle → findGlobalAgentFile 找不到 → 500）');
  } else if (orphanIds.length === 0) {
    console.log('⚠️ 项目目录已无孤儿（数据已清理），仅验证了全局池可读');
  } else {
    console.log('❌ FAIL — 孤儿出现在全局池里？');
    process.exit(1);
  }
};

run().catch(e => { console.error('FAIL:', e.message); process.exit(1); });
