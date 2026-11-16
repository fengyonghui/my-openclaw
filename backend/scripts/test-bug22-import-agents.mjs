/**
 * Bug #22 验证脚本：导入项目后两页成员显示脱节
 *
 * 场景：导入 D:\workspace\test（workspace/agents/ 已有 6 个 agent 文件）后，
 *   - 对话页「团队成员」显示 6（GET /projects/:id/agents 读文件目录）
 *   - 设置页「已启用成员」显示 0（enabledAgentIds=[] 过滤全局池）
 *
 * 验证：
 *   1. scanProjectAgentFiles('D:/workspace/test') 返回全局池存在的 4 个 ID
 *      （孤儿 1780973906203 / 1780975050255 和私有 PA_* 不回填）
 *   2. importProject 后 enabledAgentIds = 4 个全局池 ID
 *   3. getProjectAgents()（对话页数据源）与 enabledAgents（设置页数据源）一致
 */
import { DbService } from '../src/services/DbService.js';

const WORKSPACE = 'D:/workspace/test';
const PROJECT_ID = 'test-bug22';

const run = async () => {
  // 清理上次运行的残留
  await DbService.load();
  const db = DbService.getData?.() ?? null;
  const before = (await import('node:fs')).existsSync('backend/data/db.json');
  if (before) {
    const fs = await import('node:fs');
    const raw = JSON.parse(fs.readFileSync('backend/data/db.json', 'utf8'));
    const had = (raw.projects || []).some(p => p.id === PROJECT_ID);
    if (had) {
      // 用 deleteProject 走正规删除路径
      await DbService.deleteProject(PROJECT_ID);
      console.log('[setup] 已清理上次测试项目');
    }
  }

  console.log('--- 1. scanProjectAgentFiles ---');
  const ids = await DbService.scanProjectAgentFiles(WORKSPACE);
  console.log('回填的 enabledAgentIds:', JSON.stringify(ids));
  const expected = ['2', '1', '1774670276206']; // 目录里实际只有这 3 个全局池文件（ux.json 不在 D:workspace	estgents/）
  const ok1 = ids.length === 3 && expected.every(e => ids.includes(e))
    && !ids.includes('1780973906203') && !ids.includes('1780975050255');
  console.log(ok1 ? '✅ PASS — 只回填目录∩全局池的 3 个，孤儿/私有不回填' : '❌ FAIL');

  console.log('--- 2. importProject 回填 ---');
  const proj = await DbService.importProject('test-bug22', '', WORKSPACE);
  console.log('项目 enabledAgentIds:', JSON.stringify(proj.enabledAgentIds));
  console.log('项目 projectAgents:', JSON.stringify((proj.projectAgents || []).map(a => a.id)));
  const ok2 = JSON.stringify([...proj.enabledAgentIds].sort()) === JSON.stringify([...expected].sort());
  const ok2b = (proj.projectAgents || []).some(a => String(a.id) === 'PA_1780140589902');
  console.log(ok2 ? '✅ PASS — 全局成员导入时正确回填' : '❌ FAIL');
  console.log(ok2b ? '✅ PASS — 私有 Agent PA_1780140589902 导入时回填到 projectAgents' : '❌ FAIL');

  console.log('--- 3. 两页数据源一致性 ---');
  // 对话页数据源：getProjectAgents()（读项目目录文件 + 私有）
  const pageChat = (await DbService.getProjectAgents(PROJECT_ID)).map((a) => String(a.id));
  // 设置页数据源：全局池过滤 enabledAgentIds + projectAgents
  const globals = await DbService.getAgents();
  const pageSettings = [
    ...globals.filter((a) => proj.enabledAgentIds.includes(String(a.id))).map((a) => String(a.id)),
    ...(proj.projectAgents || []).map((a) => String(a.id))
  ];
  console.log('对话页成员:', JSON.stringify(pageChat));
  console.log('设置页已启用:', JSON.stringify(pageSettings));
  // 设置页的成员必须全部出现在对话页（对话页可含孤儿文件，设置页不该有）
  const ok3 = pageSettings.every(id => pageChat.includes(id)) && pageSettings.length === 4;
  console.log(ok3 ? '✅ PASS — 设置页 4 个启用成员（3 全局 + 1 私有）全部在对话页可见' : '❌ FAIL');

  // 清理
  await DbService.deleteProject(PROJECT_ID);
  console.log('[cleanup] 测试项目已删除');

  if (!(ok1 && ok2 && ok2b && ok3)) process.exit(1);
};

run().catch(e => { console.error('FAIL:', e); process.exit(1); });
