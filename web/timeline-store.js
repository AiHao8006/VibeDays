import { addDays, datesBetween } from './timeline-model.js';

export class RequestPool {
  constructor(limit = 2) { this.limit = limit; this.active = 0; this.queue = []; this.inflight = new Map(); }
  cancelGroup(group, keepKey = null) {
    for (const job of [...this.queue]) if (job.group === group && job.key !== keepKey) {
      this.queue.splice(this.queue.indexOf(job), 1); this.inflight.delete(job.key);
      job.reject(Object.assign(new Error('Superseded queued request.'), { name: 'AbortError' }));
    }
  }
  request(key, loader, priority = 0, { group = null } = {}) {
    if (group) this.cancelGroup(group, key);
    if (this.inflight.has(key)) {const queued=this.queue.find(job=>job.key===key);if(queued){queued.priority=Math.max(priority,queued.priority);if(group)queued.group=group;}return this.inflight.get(key);}
    const promise = new Promise((resolve, reject) => this.queue.push({ key, loader, priority, group, resolve, reject }));
    this.inflight.set(key, promise); this.pump(); return promise;
  }
  pump() {
    this.queue.sort((a, b) => b.priority - a.priority);
    while (this.active < this.limit && this.queue.length) {
      const job = this.queue.shift(); this.active++;
      Promise.resolve().then(job.loader).then(job.resolve, job.reject).finally(() => {
        this.active--; this.inflight.delete(job.key); this.pump();
      });
    }
  }
}

function clipped(segment, from, to) {
  return { ...segment, display_start: segment.start < from ? from : segment.start, display_end: segment.end > to ? to : segment.end, clipped_start: segment.start < from, clipped_end: segment.end > to };
}

// Cache coverage includes absent diary files: an empty date is evidence that a
// range was read, rather than a reason to keep requesting the same range.
export class TimelineStore {
  constructor() { this.epochs = new Map(); this.epoch = null; this.latestStamp = -1; this.histories = new Map(); }
  ingest(value, stamp = 0, { activate = true } = {}) {
    const epoch = value.source_epoch || `${value.day_boundary_version || 'legacy'}:${value.day_boundary_hour ?? 4}`;
    if (!this.epochs.has(epoch)) this.epochs.set(epoch, { days: new Map(), segments: new Map(), projects: new Map(), meta: null, stamp: -1 });
    const bucket = this.epochs.get(epoch);
    const incoming = new Map((value.days || []).map(day => [day.date, day]));
    const ids = new Set((value.segments || []).map(segment => segment.id));
    for (const date of datesBetween(value.from, value.to)) {
      if ((bucket.days.get(date)?.stamp ?? -1) > stamp) continue;
      bucket.days.set(date, { day: incoming.get(date) || { date, projects: [] }, revision: value.data_revision, stamp });
    }
    for (const [id, item] of bucket.segments) if (item.segment.start <= value.to && item.segment.end >= value.from && !ids.has(id) && item.stamp <= stamp) bucket.segments.delete(id);
    for (const segment of value.segments || []) if ((bucket.segments.get(segment.id)?.stamp ?? -1) <= stamp) bucket.segments.set(segment.id, { segment, stamp });
    for (const project of value.projects || []) if ((bucket.projects.get(project.id)?.stamp ?? -1) <= stamp) bucket.projects.set(project.id, { project, stamp });
    if (stamp >= bucket.stamp) { bucket.meta = value; bucket.stamp = stamp; }
    if (activate && stamp >= this.latestStamp) { this.epoch = epoch; this.latestStamp = stamp; }
    return epoch === this.epoch;
  }
  get bucket() { return this.epochs.get(this.epoch); }
  hasRange(from, to, revision = null, epoch = this.epoch) {
    const bucket = this.epochs.get(epoch);
    return !!bucket && datesBetween(from, to).every(date => bucket.days.has(date) && (!revision || bucket.days.get(date).revision === revision));
  }
  snapshot(from, to, epoch = this.epoch) {
    const bucket = this.epochs.get(epoch);
    if (!bucket?.meta) return null;
    const segments = [...bucket.segments.values()].map(item => item.segment).filter(segment => segment.start <= to && segment.end >= from).map(segment => clipped(segment, from, to));
    const ids = new Set(segments.map(segment => segment.project_id));
    return {
      ...bucket.meta, from, to,
      days: datesBetween(from, to).flatMap(date => bucket.days.has(date) ? [bucket.days.get(date).day] : []),
      segments, projects: [...bucket.projects.values()].map(item => item.project).filter(project => ids.has(project.id)),
    };
  }
  saveHistory(id, value, stamp) {
    const key = `${value.source_epoch || this.epoch}/${id}`;
    if ((this.histories.get(key)?.stamp ?? -1) <= stamp) this.histories.set(key, { value, stamp });
  }
  history(id, revision = null) {
    const item = this.histories.get(`${this.epoch}/${id}`);
    return item && (!revision || item.value.data_revision === revision) ? item.value : null;
  }
}

export function edgeRange(span, direction, bounds, count = 14) {
  if (direction < 0 && span.from > bounds.from) return { from: span.from > addDays(bounds.from, count) ? addDays(span.from, -count) : bounds.from, to: addDays(span.from, -1) };
  if (direction > 0 && span.to < bounds.to) return { from: addDays(span.to, 1), to: span.to < addDays(bounds.to, -count) ? addDays(span.to, count) : bounds.to };
  return null;
}

export function extendSpan(span, extra) {
  if (extra.from > addDays(span.to, 1) || extra.to < addDays(span.from, -1)) return span;
  return { from: extra.from < span.from ? extra.from : span.from, to: extra.to > span.to ? extra.to : span.to };
}
