import readline from 'node:readline';
import { loadHistory, historyView } from '../core/history.mjs';

const words = {
  en: { title: 'Work history', recent: 'Recent three diary days', projects: 'All projects', timeline: 'Project timeline', empty: '(no records)', noSummary: '(no summary)', noItems: '(none recorded)', work: 'Work', results: 'Results', blockers: 'Blockers', next_steps: 'Next steps', sources: 'Sources', coverage: 'coverage', provisional: 'day in progress', edited: 'manually edited', disabled: 'disabled', not_installed: 'not installed', unavailable: 'unavailable', active: 'active', completed: 'completed', unresolved: 'unresolved references', help: 'Enter a project ID or bubble ID. home: overview; back: previous view; help: commands; reload: reread files; quit: exit.', prompt: 'History> ', readOnly: 'Published local notes only · Beijing diary day starts at 04:00 · date ranges are recorded days, not hours', integration: 'Integration', legacy: 'Published legacy day boundary', noPrevious: 'No previous view.', reloaded: 'Published files reloaded.' },
  zh: { title: '工作历史', recent: '近三个日记日', projects: '全部项目', timeline: '项目时间线', empty: '（无记录）', noSummary: '（无短概括）', noItems: '（无已记录内容）', work: '工作', results: '结果', blockers: '阻碍', next_steps: '下一步', sources: '来源', coverage: '覆盖范围', provisional: '日记日尚未结束', edited: '手动修改', disabled: '已关闭', not_installed: '未安装', unavailable: '读取不可用', active: '未完成', completed: '已完成', unresolved: '未解析引用', help: '输入项目 ID 或气泡 ID。home/首页：总览；back/返回：上一层；help/帮助：命令；reload/重读：重新读取文件；quit/退出：结束。', prompt: '历史> ', readOnly: '仅本地已发布概括 · 北京时间 04:00 划分日记日 · 日期段表示记录日期，不表示工时', integration: '整合状态', legacy: '已发布旧版日记日分界', noPrevious: '没有上一层视图。', reloaded: '已重新读取发布文件。' },
};
// Published text is data. Keep terminal control sequences and embedded newlines
// from impersonating reader commands, prompts or additional project rows.
const clean = value => String(value ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
const line = value => clean(value).replace(/\s+/g, ' ').trim();
const flags = (bubble, w, today) => [bubble.coverage?.status !== 'complete' ? w.coverage + ': ' + (bubble.coverage?.status || 'unknown') : '', bubble.provisional ? bubble.date === today ? w.provisional : (w === words.zh ? '暂定记录' : 'provisional record') : '', bubble.edited ? w.edited : ''].filter(Boolean);
const periodText = periods => periods.map(period => period.from === period.to ? period.from : period.from + '～' + period.to).join(', ');
function notesText(project, w) {
  return project.annotations.map(note => note.state === 'ready'
    ? `${note.feature}: ${w.active} ${note.active ?? '?'}, ${w.completed} ${note.completed ?? '?'}${note.unresolved ? ` (${w.unresolved}: ${note.unresolved})` : ''}`
    : `${note.feature}: ${w[note.state] || note.state}`).join(' | ');
}

export function renderHistory(view, locale = 'en') {
  const w = words[locale] || words.en;
  const lines = [`${w.title} · ${view.today}`, w.readOnly, `${w.integration}: ${view.integration.state}`];
  if (view.published_day_boundary_hour !== 4) lines.push(`${w.legacy}: ${view.published_day_boundary_hour}:00`);
  const brief = bubble => `${bubble.id} | ${bubble.project_history_id} | ${line(bubble.project_name)} | ${bubble.date} | ${line(bubble.brief) || w.noSummary}${flags(bubble, w, view.today).length ? ' [' + flags(bubble, w, view.today).join('; ') + ']' : ''}`;
  const projectLine = project => `${project.id} | ${line(project.name)} | ${periodText(project.periods)} | ${notesText(project, w)}`;
  if (view.view === 'overview') {
    lines.push('', `${w.recent}: ${view.recent_range.from}～${view.recent_range.to}`, ...(view.recent.length ? view.recent.map(brief) : [w.empty]), '', w.projects, ...(view.projects.length ? view.projects.map(projectLine) : [w.empty]));
  } else if (view.view === 'project') {
    lines.push('', w.timeline, projectLine(view.project), ...view.timeline.map(brief));
  } else {
    const bubble = view.bubble;
    lines.push('', brief(bubble));
    for (const field of ['work', 'results', 'blockers', 'next_steps']) lines.push('', w[field], ...(bubble[field].length ? bubble[field].map(item => '- ' + clean(item).replaceAll('\n', '\n  ')) : [w.noItems]));
    lines.push('', w.sources);
    for (const source of bubble.sources) lines.push(`- ${line(source.source_id || source.sourceId || '')} | ${line(source.source_name || source.label || '')} | ${line(source.project_id || '')}${source.model ? ' | ' + line(source.model) : ''}${source.coverage ? ' | ' + w.coverage + ': ' + line(source.coverage.status || 'unknown') : ''}`);
    if (bubble.source_refs.length) lines.push(...bubble.source_refs.map(ref => '- ' + line(ref)));
    if (!bubble.sources.length && !bubble.source_refs.length) lines.push(w.noItems);
  }
  return lines.join('\n') + '\n';
}

export const historyHelp = 'node history.mjs [project-ID|bubble-ID] [--data-root <directory>] [--json] [--interactive]\n\nProject: p:<canonical-project-id>\nBubble: b:<canonical-project-id>@YYYY-MM-DD\n\nWithout an ID, a terminal opens interactive navigation; redirected output exits after the overview.\n--json outputs one JSON document and never prompts. --interactive also accepts piped navigation.\nNavigation: home, back, help, reload, quit.\nReads published local summaries only; no model, network, browser or file writes.\n';

function parseArgs(args) {
  const options = {}, seen = new Set();
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (['--json', '--interactive', '--help', '-h', '--data-root'].includes(arg)) {
      const key = arg === '-h' ? '--help' : arg;
      if (seen.has(key)) throw new Error('Duplicate option: ' + arg);
      seen.add(key);
      if (key === '--data-root') {
        const value = args[++index];
        if (!value || value.startsWith('--')) throw new Error('--data-root requires a directory.');
        options.dataRoot = value;
      } else options[key.slice(2)] = true;
    } else if (arg.startsWith('-')) throw new Error('Unknown option: ' + arg);
    else if (options.selection !== undefined) throw new Error('Provide one project or bubble ID.');
    else options.selection = arg;
  }
  if (options.json && options.interactive) throw new Error('--json cannot be combined with --interactive.');
  return options;
}

export async function runHistoryCli(args = process.argv.slice(2), { input = process.stdin, output = process.stdout, errorOutput = process.stderr, load = loadHistory, now } = {}) {
  try {
    const options = parseArgs(args);
    if (options.help) { output.write(historyHelp); return 0; }
    const interactive = !options.json && (options.interactive || !options.selection && input.isTTY && output.isTTY);
    // Attach before the asynchronous disk read so piped IDs/EOF cannot be lost.
    const reader = interactive ? readline.createInterface({ input, crlfDelay: Infinity, terminal: false }) : null;
    const iterator = reader?.[Symbol.asyncIterator]();
    let pending = iterator?.next();
    try {
      let snapshot = await load({ ...(options.dataRoot ? { dataRoot: options.dataRoot } : {}), ...(now ? { now } : {}) });
      let selection = options.selection || '', current = historyView(snapshot, selection), previous = [];
      const print = () => output.write(options.json ? JSON.stringify(current, null, 2) + '\n' : renderHistory(current, snapshot.locale));
      print();
      if (!interactive) return 0;
      output.write(words[snapshot.locale].help + '\n');
      while (true) {
        if (input.isTTY) output.write(words[snapshot.locale].prompt);
        const next = await pending;
        if (next.done) break;
        pending = iterator.next();
        const command = next.value.trim();
        if (!command) continue;
        if (['quit', 'exit', 'q', '退出'].includes(command.toLowerCase())) break;
        if (['help', '?', '帮助'].includes(command.toLowerCase())) { output.write(words[snapshot.locale].help + '\n'); continue; }
        try {
          if (['reload', '重读', '重新读取'].includes(command.toLowerCase())) {
            const fresh = await load({ ...(options.dataRoot ? { dataRoot: options.dataRoot } : {}), ...(now ? { now } : {}) });
            let refreshed;
            try { refreshed = historyView(fresh, selection); }
            catch { selection = ''; refreshed = historyView(fresh); }
            snapshot = fresh; current = refreshed; previous = [];
            output.write(words[snapshot.locale].reloaded + '\n');
          } else if (['back', '返回'].includes(command.toLowerCase())) {
            if (!previous.length) { output.write(words[snapshot.locale].noPrevious + '\n'); continue; }
            selection = previous.pop(); current = historyView(snapshot, selection);
          } else {
            const target = ['home', '首页'].includes(command.toLowerCase()) ? '' : command;
            const view = historyView(snapshot, target);
            if (target !== selection) previous.push(selection);
            selection = target; current = view;
          }
          print();
        } catch (error) { errorOutput.write(`${error.code || 'HISTORY_READ_FAILED'}: ${line(error.message)}\n`); }
      }
      return 0;
    } finally { reader?.close(); }
  } catch (error) {
    const message = error instanceof SyntaxError ? 'Invalid published JSON.' : error.code?.startsWith('HISTORY_') || !error.code ? error.message : 'Unable to read the published data directory.';
    errorOutput.write(`${error.code || 'HISTORY_READ_FAILED'}: ${line(message)}\n`);
    return 1;
  }
}
