import { atomicJson, hash } from '../../../core/common.mjs';
import { anchoredTodoProjectReference } from '../backend/projects.mjs';
import { todoEntryHash, validateTodoDocument, todoFile } from '../backend/store.mjs';

export async function initializeDemo({ config, catalog, today, locale }) {
  const rows = [
    ['aidiary', '补充日记编辑与撤销的键盘操作检查', 'Extend keyboard checks for diary editing and undo'],
    ['paper-notes', '核对离线索引的恢复提示', 'Review recovery messages for the offline index'],
    ['graph-lab', '固定检索基准样本，补齐召回率回归检查', 'Freeze retrieval benchmark samples and add recall regression checks'],
    ['portfolio', '检查手机布局、键盘操作和图片替代文本', 'Check the mobile layout, keyboard access and image alternative text'],
    ['morning-habits', '补测进程被回收后的计时恢复与通知权限', 'Test timer recovery after process death and notification permissions'],
    ['city-walks', '验证同步冲突的幂等重试与错误提示', 'Verify idempotent retries and error messages for sync conflicts'],
  ];
  const entries = rows.map(([raw, zh, en], index) => {
    const id = catalog.aliases[raw], project = catalog.projects.find(project => project.id === id);
    if (!project) throw new Error('DEMO_TODO_PROJECT_MISSING: ' + raw);
    const version = { updated_at: today + 'T08:00:00.000Z', updated_by: config.sourceId, change_id: 'demo-todo-' + index };
    const entry = { id: 'demo-task-' + index, project_ref: anchoredTodoProjectReference(catalog, id), text: locale === 'en' ? en : zh,
      completed: false, created_at: version.updated_at, ...version, position: { rank: index + '/1', ...version } };
    if (index === 3 || index === 5) {
      entry.completed = true;
      entry.completion = { reviewed_at: today + 'T09:00:00.000Z', model: 'simulated-demo', reasoning: 'not-applicable',
        provider: 'synthetic_test', authentication_verified: false, receipt_id: null,
        reason: locale === 'en' ? 'Simulated completion for this frozen demonstration.' : '冻结演示中预置的模拟完成状态。',
        evidence: [{ fact_id: 'demo-fact-' + hash(raw).slice(0, 24), date: today, member_key: 'demo-codex-laptop/' + raw,
          quote: locale === 'en' ? 'Simulated example completion; no model was called.' : '模拟完成示例，未调用模型。' }],
        entry_hash: todoEntryHash(entry), reviewed_version: version };
    }
    return entry;
  });
  const board = { schema_version: 2, date: today, revision: 1, entries, tombstones: [] };
  validateTodoDocument(board);
  await atomicJson(todoFile({ ...config, writerDataRoot: config.dataRoot }, today), board);
}
