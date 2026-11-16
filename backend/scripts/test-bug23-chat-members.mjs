/**
 * Bug #23 验证脚本：对话页「团队成员」数字与设置页不一致
 *
 * 场景：D:\workspace\test 的 workspace/agents/ 有 6 个文件（2 孤儿 + 3 全局副本 + 1 私有）
 *   - 修复前 getProjectAgents()（对话页数据源）返回 6（含孤儿）
 *   - 设置页 enabledAgents = enabledAgentIds ∩ 全局池 + projectAgents = 4
 *
 * 验证：导入项目后 getProjectAgents()（对话页）与设置页数据源完全一致 = 4 个成员
 */
import { DbService } from '../src/services/DbService.js';

const WORKSPACE = 'D:/workspace/test';
const PROJECT_ID = 'test-bug23';

const run = async () => {
  // 清理上次残留
  const fs = await import('node:fs');
  if (fs.existsSync('backend/data/db.json')) {
    const raw = JSON.parse(fs.readFileSync('backend/data/db.json', 'utf8'));
    if ((raw.projects || []).some(p => p.id === PROJECT_ID)) {
      await DbService.deleteProject(PROJECT_ID);
      console.log('[setup] 已清理上次测试项目');
    }
  }

  console.log('--- 1. importProject（Bug #22 修复后的回填）---');
  const proj = await DbService.importProject('test-bug23', '', WORKSPACE);
  console.log('enabledAgentIds:', JSON.stringify(proj.enabledAgentIds));
  console.log('projectAgents:', JSON.stringify((proj.projectAgents || []).map(a => a.id)));

  console.log('--- 2. 对话页数据源 getProjectAgents() ---');
  const chatAgents = await DbService.getProjectAgents(PROJECT_ID);
  console.log('对话页成员数量:', chatAgents.length);
  chatAgents.forEach(a => console.log('-', a.id, '|', a.name));

  console.log('--- 3. 设置页数据源（对照）---');
  const globals = await DbService.getAgents();
  const enabled = proj.enabledAgentIds || [];
  const settingsAgents = [
    ...globals.filter(a => enabled.includes(a.id)),
    ...(proj.projectAgents || [])
  ];
  console.log('设置页已启用数量:', settingsAgents.length);

  const chatIds = chatAgents.map(a => String(a.id));
  const settingsIds = settingsAgents.map(a => String(a.id));
  const sameCount = chatAgents.length === settingsAgents.length;
  const sameIds = settingsIds.every(id => chatIds.includes(id))
    && chatIds.every(id => settingsIds.includes(id));
  console.log(sameCount && sameIds
    ? '✅ PASS — 对话页与设置页成员完全一致（' + chatAgents.length + ' 个）'
    : '❌ FAIL — 不一致: 对话页 ' + JSON.stringify(chatIds) + ' vs 设置页 ' + JSON.stringify(settingsIds));

  // 孤儿断言
  const hasOrphan = chatIds.includes('1780973906203') || chatIds.includes('1780975050255');
  console.log(!hasOrphan ? '✅ PASS — 孤儿副本不再计入团队成员' : '❌ FAIL — 孤儿仍在对话页成员里');

  // 清理
  await DbService.deleteProject(PROJECT_ID);
  console.log('[cleanup] 测试项目已删除');

  if (!(sameCount && sameIds && !hasOrphan)) process.exit(1);
};

run().catch(e => { console.error('FAIL:', e); process.exit(1); });
