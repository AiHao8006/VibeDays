import { createHash } from 'node:crypto';
import { loadHistory, consecutivePeriods } from '../../../core/history.mjs';
import { readTimelineDays } from '../../../core/timeline.mjs';
import { diaryDate } from '../../../core/common.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const clean = (value, size = 400) => String(value || '').slice(0, size);
const fields = ['work', 'results', 'blockers', 'next_steps'];
const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const shiftDate = (date, offset) => new Date(Date.parse(date) + offset * 86400000).toISOString().slice(0, 10);
const status = value => ['complete', 'partial'].includes(value) ? value : 'unknown';
const combinedStatus = values => values.includes('partial') ? 'partial' : values.length && values.every(value => value === 'complete') ? 'complete' : 'unknown';
function textWindow(value, size, terms) {
  const text = String(value || ''), lower = text.toLocaleLowerCase();
  const positions = terms.map(term => lower.indexOf(term)).filter(index => index >= 0), hit = positions.length ? Math.min(...positions) : -1;
  const offset = text.length > size && hit >= size ? Math.max(0, hit - Math.floor(size / 3)) : 0;
  return { text: text.slice(offset, offset + size), offset, total_characters: text.length, truncated: text.length > size };
}
function compact(bubble, { detail = false, terms = [] } = {}) {
  const size = detail ? 1200 : 400, count = detail ? 8 : 3;
  const brief = textWindow(bubble.brief, size, terms);
  const truncation = { brief: brief.truncated, ...(brief.offset ? { brief_window: { offset: brief.offset, total_characters: brief.total_characters } } : {}), coverage_reason: String(bubble.coverage?.reason || '').length > size };
  const contents = Object.fromEntries(fields.map(key => {
    const items = bubble[key] || [];
    const ranked = items.map((value, index) => ({ value, index, score: terms.filter(term => String(value).toLocaleLowerCase().includes(term)).length })).sort((a, b) => b.score - a.score || a.index - b.index);
    const included = ranked.slice(0, count).map(item => ({ ...item, window: textWindow(item.value, size, terms) }));
    truncation[key] = { total: items.length, included: included.length, shortened: included.filter(item => item.window.truncated).length,
      ...(included.some((item, index) => item.index !== index) ? { reordered_for_relevance: true, original_indices: included.map(item => item.index) } : {}),
      ...(included.some(item => item.window.offset) ? { windows: included.filter(item => item.window.offset).map(item => ({ original_index: item.index, offset: item.window.offset, total_characters: item.window.total_characters })) } : {}) };
    return [key, included.map(item => item.window.text)];
  }));
  truncation.source_refs = { total: (bubble.source_refs || []).length, included: Math.min(16, (bubble.source_refs || []).length) };
  truncation.sources = { total: (bubble.sources || []).length, included: Math.min(8, (bubble.sources || []).length) };
  const textTruncated = truncation.brief || truncation.coverage_reason || Object.values(truncation).some(value => value && typeof value === 'object' && (value.included < value.total || value.shortened > 0));
  return { id: bubble.id, project_id: bubble.project_id, project_name: bubble.project_name, date: bubble.date, brief: brief.text, ...contents,
    coverage: { status: bubble.coverage?.status || 'unknown', ...(bubble.coverage?.reason ? { reason: clean(bubble.coverage.reason, size) } : {}) },
    provisional: bubble.provisional, edited: bubble.edited, ...(bubble.message_count ? { message_count: bubble.message_count } : {}),
    source_refs: (bubble.source_refs || []).slice(0, 16),
    sources: (bubble.sources || []).slice(0, 8).map(source => ({ source_id: source.source_id, source_name: source.source_name, project_id: source.project_id, coverage: source.coverage?.status, provisional: source.provisional })),
    content_truncated: textTruncated, content_coverage: truncation,
  };
}

/** The Web counter is exact human-user messages only when incomplete is false. */
function displayCount(row) {
  const metric = row.message_count;
  if (Number.isSafeInteger(metric?.value) && metric.value >= 0 && typeof metric.incomplete === 'boolean') return {
    value: metric.value, incomplete: metric.incomplete, unit: metric.incomplete ? 'mixed_frontend_display_count' : 'human_user_messages',
    fallback_sources: (metric.fallback_sources || []).map(source => ({ source_id: source.source_id, source_name: source.source_name })),
  };
  return { value: new Set((row.source_refs || []).filter(value => typeof value === 'string' && value.trim())).size, incomplete: true, unit: 'source_reference_count', fallback_sources: [] };
}
function dailyIndex(days) {
  return [...days].sort((a, b) => a.date.localeCompare(b.date)).map(day => {
    const rows = day.projects || [], counts = rows.map(displayCount), exact = rows.length > 0 && counts.every(metric => !metric.incomplete);
    return { date: day.date, project_ids: [...new Set(rows.map(row => row.project_id))].sort(), recorded_note_count: rows.length,
      recorded_fact_counts: Object.fromEntries(fields.map(field => [field, rows.reduce((sum, row) => sum + (row[field] || []).length, 0)])),
      coverage: { status: combinedStatus(rows.map(row => status(row.coverage?.status || day.coverage?.status))), provisional: rows.some(row => row.provisional ?? day.provisional), edited: rows.some(row => row.edited) },
      message_count: { value: exact ? counts.reduce((sum, metric) => sum + metric.value, 0) : null,
        displayed_value: counts.reduce((sum, metric) => sum + metric.value, 0), unit: exact ? 'human_user_messages' : 'mixed_frontend_display_count', incomplete: !exact,
        exact_projects: counts.filter(metric => !metric.incomplete).length, estimated_projects: counts.filter(metric => metric.incomplete).length,
        aggregation: 'sum_of_frontend_project_counters_not_work_hours_or_productivity' },
    };
  });
}

/** Reuse the published-only reader, injecting the same validated view as the Web. */
export async function companionSnapshot(config, { now, timeline = readTimelineDays, history = loadHistory } = {}) {
  const published = await timeline(config);
  const snapshot = await history({ dataRoot: config.dataRoot, featureModules: [],
    now: now || (config.demoMode ? new Date('2026-10-25T12:00:00+08:00') : new Date()), timeline: async () => published });
  const projects = new Map();
  const effectiveRows = new Map((published.days || []).flatMap(day => (day.projects || []).map(row => [row.project_id + '@' + day.date, row])));
  // The standalone reader intentionally hides non-manual projects with no notes;
  // the companion's permission catalogue follows the complete frontend catalogue.
  const catalogue = new Map((published.projects || []).map(project => [project.id, { project_id: project.id, name: project.name }]));
  for (const value of snapshot.projects.values()) if (!catalogue.has(value.project_id)) catalogue.set(value.project_id, value);
  for (const value of catalogue.values()) {
    const metadata = (published.projects || []).find(row => row.id === value.project_id);
    const bubbles = [...snapshot.bubbles.values()].filter(row => row.project_id === value.project_id).map(row => ({ ...row, message_count: displayCount(effectiveRows.get(row.project_id + '@' + row.date) || row) })).sort((a, b) => b.date.localeCompare(a.date));
    const project = { id: value.project_id, project_id: value.project_id, name: value.name, project_name: value.name,
      members: metadata?.identity_members || metadata?.members || (metadata?.sources || []).map(source => source.source_id + '/' + source.project_id),
      latest_date: bubbles[0]?.date || null };
    // Hash facts, identity and manual overlays, never Git or publication versions.
    const facts = bubbles.map(({ id, project_id, project_name, date, brief, work, results, blockers, next_steps, coverage, provisional, edited, message_count }) =>
      ({ id, project_id, project_name, date, brief, work, results, blockers, next_steps, coverage: { status: coverage?.status }, provisional, edited, message_count }));
    projects.set(project.id, { project, bubbles, fingerprint: digest({ project, facts }) });
  }
  return { history: snapshot, projects, dateIndex: dailyIndex(published.days || []), fingerprint: digest([...projects].sort(([a], [b]) => a.localeCompare(b)).map(([id, value]) => [id, value.fingerprint])) };
}

export function changedCompanionProjects(previous, current) {
  return [...current.projects].filter(([id, value]) => previous?.projects.get(id)?.fingerprint !== value.fingerprint).map(([id]) => id);
}

function newestSpeechDate(snapshot) {
  const today = snapshot.history.metadata.today;
  if (!validDate(today)) return null;
  let latest = null;
  for (const { bubbles } of snapshot.projects.values()) for (const bubble of bubbles) {
    if (validDate(bubble.date) && bubble.date <= today && (!latest || bubble.date > latest)) latest = bubble.date;
  }
  return latest;
}

export function selectCompanionProject(snapshot, { changed = [], selected = null, spoken = new Map() } = {}) {
  const latest = newestSpeechDate(snapshot);
  if (!latest) return null;
  const candidates = [...snapshot.projects.values()].map(value => ({ ...value, bubbles: value.bubbles.filter(bubble => bubble.date === latest) })).filter(value => value.bubbles.length);
  const changedLatest = candidates.filter(value => changed.includes(value.project.id));
  const pool = changedLatest.length ? changedLatest : candidates;
  const winner = pool.sort((a, b) => Number(b.project.id === selected) - Number(a.project.id === selected)
    || Number(b.bubbles.some(bubble => bubble.blockers?.length || bubble.results?.length)) - Number(a.bubbles.some(bubble => bubble.blockers?.length || bubble.results?.length))
    || (spoken.get(a.project.id) || 0) - (spoken.get(b.project.id) || 0)
    || a.project.id.localeCompare(b.project.id))[0];
  return winner ? { ...winner.project, latest_date: latest } : null;
}

function explicitDates(text, today, available) {
  const matches = [], date = (year, month, day) => `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  for (const match of text.matchAll(/(?<!\d)(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})(?:日)?(?!\d)/gu)) {
    const value = date(match[1], match[2], match[3]); if (validDate(value)) matches.push({ date: value, index: match.index, end: match.index + match[0].length });
  }
  for (const match of text.matchAll(/(?<![\d年])(\d{1,2})月(\d{1,2})日/gu)) {
    const value = date(today.slice(0, 4), match[1], match[2]); if (validDate(value)) matches.push({ date: value, index: match.index, end: match.index + match[0].length });
  }
  for (const match of text.matchAll(/前天|昨天|昨日|今天|今日|(?:the\s+)?day\s+before\s+yesterday|yesterday|today/giu)) {
    const token = match[0].toLowerCase(), offset = /前天|before/.test(token) ? -2 : /昨天|昨日|yesterday/.test(token) ? -1 : 0;
    matches.push({ date: shiftDate(today, offset), index: match.index, end: match.index + match[0].length });
  }
  matches.sort((a, b) => a.index - b.index);
  const unique = matches.filter((value, index) => !matches.slice(0, index).some(previous => previous.index <= value.index && previous.end >= value.end));
  if (unique.length) {
    const dates = [...new Set(unique.map(value => value.date))].sort();
    const between = unique.length > 1 ? text.slice(unique[0].end, unique.at(-1).index) : '';
    const range = /到|至|~|～|—|–|\s-\s|\b(?:to|through|until)\b/iu.test(between);
    return { mode: range ? 'range' : 'dates', from: dates[0], to: dates.at(-1), ...(range ? {} : { dates }) };
  }
  const lastDays = /(?:最近|过去|近)\s*(\d{1,4})\s*天|(?:last|past)\s+(\d{1,4})\s+days?/iu.exec(text);
  if (lastDays && Number(lastDays[1] || lastDays[2]) > 0) return { mode: 'range', from: shiftDate(today, 1 - Number(lastDays[1] || lastDays[2])), to: today };
  if (/所有历史|全部历史|整个历史|\ball\s+(?:time|history)\b|entire\s+history/iu.test(text)) return { mode: 'all_history', from: available.from, to: available.to };
  return null;
}
function broadComparison(text) { return /哪(?:天|一天)|最多|最少|最忙|工作量|整体.*(?:对比|比较)|\bwhich\s+(?:day|date)\b|\b(?:busiest|most|least|highest|lowest|productive)\b/iu.test(text); }
function dateFollowup(text) {
  if (/以前|历史|曾经|最初|早期|之前|\b(?:historical|earlier|previously|originally|old)\b/iu.test(text)) return false;
  const chinese = text.replace(/我是说|我的意思是|我说|你觉得|怎么看|你看|看法|再说|继续|详细|说说|说一下|考虑|包括|所有|全部|全体|各个|每个|其他|其它|项目|整体|总体|一起|成果|进展|情况|具体|一点|原因|问题|为什么|怎么样|这些|这个|那些|那个|不只|而是|那么|然后|也|呢|吗|啊|呀|吧|请|那|都/gu, '').replace(/[\s\p{P}\p{S}]/gu, '');
  if (!chinese) return true;
  const words = text.toLowerCase().match(/[a-z]+/gu) || [];
  const allowed = new Set(['all', 'projects', 'project', 'please', 'and', 'what', 'about', 'why', 'how', 'across', 'them', 'those', 'ones', 'overall', 'i', 'mean', 'consider', 'other', 'others', 'every', 'each', 'the', 'as', 'well', 'then', 'results', 'progress']);
  return words.length > 0 && !/[\p{Script=Han}]/u.test(chinese) && words.every(word => allowed.has(word));
}
function lexicalMatches(snapshot, text) {
  const query = text.normalize('NFKC').toLocaleLowerCase();
  const genericNames = new Set(['项目', '所有项目', '全部项目', '整体', 'all', 'projects', 'project']);
  const mentions = [...snapshot.projects.values()].filter(value => value.project.name.length >= 2 && !genericNames.has(value.project.name.toLocaleLowerCase()) && query.includes(value.project.name.toLocaleLowerCase()) || value.project.id.length >= 3 && !genericNames.has(value.project.id.toLocaleLowerCase()) && query.includes(value.project.id.toLocaleLowerCase())).map(value => value.project.id);
  const englishStop = new Set(['all', 'project', 'projects', 'compare', 'comparison', 'history', 'historical', 'before', 'earlier', 'previously', 'where', 'what', 'show', 'tell', 'please', 'was', 'were', 'the', 'and', 'about', 'how', 'could', 'can', 'which', 'work', 'result', 'results', 'progress', 'done', 'when', 'yesterday', 'today', 'overall', 'consider', 'old']);
  const english = (query.match(/[a-z][a-z0-9]{2,}/gu) || []).filter(word => !englishStop.has(word));
  const technical = query.replace(/所有项目|全部项目|各个项目|这个项目|那个项目|其他项目|所有|全部|整体|总体|比较|对比|考虑|看看|情况|进展|成果|怎么样|如何|哪里|什么|哪个|过去|以前|之前|曾经|最初|历史|记录|现在|一下|还有|我想|想知道|请问|项目|请|的|了|呢|吗|是|在|我|你|和|与/gu, ' ');
  const chinese = (technical.match(/[\p{Script=Han}]{2,}/gu) || []).flatMap(phrase => Array.from({ length: phrase.length - 1 }, (_, index) => phrase.slice(index, index + 2)));
  const terms = [...new Set([...english, ...chinese])].filter(term => term.length <= 80).slice(0, 48);
  const candidates = [];
  for (const { project, bubbles } of snapshot.projects.values()) for (const bubble of bubbles) {
    const material = [bubble.brief, ...fields.flatMap(field => bubble[field] || [])].join('\n').toLocaleLowerCase();
    const matchingTerms = terms.filter(term => material.includes(term));
    const named = mentions.includes(project.id);
    if (!named && !matchingTerms.length) continue;
    const blockerTerms = matchingTerms.filter(term => (bubble.blockers || []).some(value => value.toLocaleLowerCase().includes(term))).length;
    candidates.push({ id: bubble.id, project_id: project.id, date: bubble.date, score: (named ? 8 : 0) + matchingTerms.length * 2 + blockerTerms });
  }
  candidates.sort((a, b) => b.score - a.score || b.date.localeCompare(a.date) || a.project_id.localeCompare(b.project_id));
  return { source: 'whole_validated_published_timeline', method: 'bounded_lexical_match', query_terms: terms, project_mentions: mentions, searched_bubbles: [...snapshot.projects.values()].reduce((sum, value) => sum + value.bubbles.length, 0), candidates };
}
function chatSelection(snapshot, text, messages, index) {
  const today = snapshot.history.metadata.today, available = { from: index[0]?.date || today, to: index.at(-1)?.date || today };
  let selection = explicitDates(text, today, available), origin = 'latest_question', anchorDay = today;
  if (!selection && broadComparison(text)) selection = { mode: 'all_history', ...available };
  let followupText = text.toLocaleLowerCase();
  for (const { project } of snapshot.projects.values()) if (project.name.length >= 2) followupText = followupText.split(project.name.toLocaleLowerCase()).join('项目');
  if (!selection && dateFollowup(followupText)) for (const message of [...messages].reverse()) {
    if (message?.role !== 'user') continue;
    const previous = String(message.text ?? message.content ?? '');
    const priorDay = Number.isFinite(Date.parse(message.created_at)) ? diaryDate(new Date(message.created_at), 'Asia/Shanghai', 4) : today;
    selection = explicitDates(previous, priorDay, available) || (broadComparison(previous) ? { mode: 'all_history', ...available } : null);
    if (selection) { origin = 'conversation'; anchorDay = priorDay; break; }
  }
  if (!selection) { origin = 'default_recent'; selection = { mode: 'recent', ...snapshot.history.metadata.recent_range }; }
  const matched = index.filter(day => selection.dates ? selection.dates.includes(day.date) : day.date >= selection.from && day.date <= selection.to);
  let excerptDates = matched.map(day => day.date);
  if (['all_history', 'range'].includes(selection.mode) && matched.length > 9) {
    const exact = matched.length > 0 && matched.every(day => day.message_count && !day.message_count.incomplete);
    const ranked = [...matched].sort((a, b) => (exact ? b.message_count.value - a.message_count.value : b.recorded_note_count - a.recorded_note_count) || b.date.localeCompare(a.date));
    excerptDates = [...new Set([...ranked.slice(0, 3), ...ranked.slice(-3), ...matched.slice(-3)].map(day => day.date))].sort();
  }
  return { ...selection, origin, anchor_day: anchorDay, matched_dates: matched.map(day => day.date), excerpt_dates: excerptDates };
}
function projectCatalogue(snapshot) {
  return [...snapshot.projects.values()].sort((a, b) => a.project.id.localeCompare(b.project.id)).map(({ project, bubbles }) => ({
    id: project.id, name: project.name, latest_date: project.latest_date,
    date_periods: consecutivePeriods(bubbles.map(bubble => bubble.date)), recorded_note_count: bubbles.length,
    coverage: { complete: bubbles.filter(bubble => status(bubble.coverage?.status) === 'complete').length, partial: bubbles.filter(bubble => status(bubble.coverage?.status) === 'partial').length,
      unknown: bubbles.filter(bubble => status(bubble.coverage?.status) === 'unknown').length, provisional: bubbles.filter(bubble => bubble.provisional).length },
  }));
}

export function companionContext(snapshot, { projectId = null, text = '', mode = 'chat', messages = [] } = {}) {
  let selected = snapshot.projects.get(projectId) || snapshot.projects.get(snapshot.history.aliases?.[projectId]);
  if (mode === 'proactive') {
    const latest = newestSpeechDate(snapshot);
    const bubbles = latest && selected ? selected.bubbles.filter(bubble => bubble.date === latest).slice(0, 4).map(bubble => compact(bubble)) : [];
    return { project: bubbles.length ? { ...selected.project, latest_date: latest } : null, context: { today: snapshot.history.metadata.today, timezone: 'Asia/Shanghai', day_boundary_hour: 4,
      integration: snapshot.history.metadata.integration, diary_changed: false, bubbles,
      speech_recency: { policy: 'newest_published_diary_day', latest_recorded_date: latest, reference_diary_date: snapshot.history.metadata.today,
        is_current_diary_day: latest === snapshot.history.metadata.today, older_dates_excluded: true },
      references: bubbles.map(row => ({ id: row.id, label: (row.project_name || selected?.project.name || '') + ' · ' + row.date })) } };
  }
  const allBubbles = [...snapshot.projects.values()].flatMap(value => value.bubbles);
  const index = snapshot.dateIndex || dailyIndex([...new Set(allBubbles.map(bubble => bubble.date))].map(date => ({ date, projects: allBubbles.filter(bubble => bubble.date === date) })));
  const projects = projectCatalogue(snapshot);
  let selection = chatSelection(snapshot, text, messages, index), retrieval = null;
  if (selection.origin === 'default_recent') {
    retrieval = lexicalMatches(snapshot, text);
    if (retrieval.candidates.length) {
      const matchingDates = [...new Set([...selection.matched_dates, ...retrieval.candidates.map(candidate => candidate.date)])].sort();
      const relevantDates = [...new Set(retrieval.candidates.map(candidate => candidate.date))].slice(0, 6);
      const excerptDates = [...new Set([...relevantDates, ...selection.excerpt_dates.slice(-3)])].sort();
      selection = { ...selection, mode: 'relevant_history', origin: 'latest_question', from: matchingDates[0], to: matchingDates.at(-1), dates: matchingDates, matched_dates: matchingDates, excerpt_dates: excerptDates };
    }
  }
  const matching = allBubbles.filter(bubble => selection.dates ? selection.dates.includes(bubble.date) : bubble.date >= selection.from && bubble.date <= selection.to);
  const scores = new Map((retrieval?.candidates || []).map(candidate => [candidate.id, candidate.score]));
  const bubbles = matching.filter(bubble => selection.excerpt_dates.includes(bubble.date)).sort((a, b) => (scores.get(b.id) || 0) - (scores.get(a.id) || 0) || b.date.localeCompare(a.date) || a.project_id.localeCompare(b.project_id)).map(bubble => ({ ...compact(bubble, { detail: true, terms: retrieval?.query_terms || [] }), ...(scores.has(bubble.id) ? { retrieval_match: true, retrieval_score: scores.get(bubble.id) } : {}) }));
  const perProject = projects.map(project => ({ project_id: project.id, matching_bubbles: matching.filter(bubble => bubble.project_id === project.id).length,
    included_bubbles: bubbles.filter(bubble => bubble.project_id === project.id).length, text_truncated_bubbles: bubbles.filter(bubble => bubble.project_id === project.id && bubble.content_truncated).length }));
  const factsComplete = matching.length === bubbles.length && bubbles.every(bubble => !bubble.content_truncated);
  return { project: null, context: { scope: 'all_published_projects', today: snapshot.history.metadata.today, timezone: 'Asia/Shanghai', day_boundary_hour: 4,
    integration: snapshot.history.metadata.integration, published_day_boundary_hour: snapshot.history.metadata.published_day_boundary_hour ?? 4, diary_changed: false,
    ...(selected ? { focus_project: { id: selected.project.id, name: selected.project.name } } : {}),
    projects, date_index: index, date_selection: selection, bubbles,
    ...(retrieval ? { retrieval: { ...retrieval, candidates: undefined, candidate_bubbles: retrieval.candidates.length,
      included_match_bubbles: bubbles.filter(bubble => bubble.retrieval_match).length, omitted_match_bubbles: retrieval.candidates.length - bubbles.filter(bubble => bubble.retrieval_match).length,
      matched_project_ids: [...new Set(retrieval.candidates.map(candidate => candidate.project_id))], selected_match_ids: bubbles.filter(bubble => bubble.retrieval_match).map(bubble => bubble.id) } } : {}),
    coverage: { source: 'validated_effective_published_timeline', catalogue_complete: true, date_index_complete: true,
      history_date_range: { from: index[0]?.date || null, to: index.at(-1)?.date || null }, matched_bubbles: matching.length, included_bubbles: bubbles.length, omitted_bubbles: matching.length - bubbles.length,
      text_truncated_bubbles: bubbles.filter(bubble => bubble.content_truncated).length, per_project: perProject,
      facts_complete_for_selection: factsComplete, comparison_complete: factsComplete && matching.every(bubble => status(bubble.coverage?.status) === 'complete' && !bubble.provisional),
      history_message_counts_complete: index.length > 0 && index.every(day => !day.message_count.incomplete), supports_workload_ranking: false,
      metric_interpretation: 'Message counts describe user interactions, estimated counters may mix source-reference fallbacks, and recorded notes/facts are not work hours, effort, productivity or project completion.' },
    prompt_budget: { catalogue_projects: projects.length, date_index_days: index.length, fact_bubbles_available: matching.length, fact_bubbles_included: bubbles.length, fact_bubbles_omitted: matching.length - bubbles.length },
    references: bubbles.map(row => ({ id: row.id, label: row.project_name + ' · ' + row.date })),
  } };
}
