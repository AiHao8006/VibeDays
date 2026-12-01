import { sortDiaryProjects } from './projects.js';

/** The same restrained palette and allocation rules serve previews and saved colors. */
export const PROJECT_COLOR_PALETTE = Object.freeze(['#4870b7', '#be6548', '#6c8d42', '#8e66ae', '#288b89', '#c2952e', '#b65885', '#647b92', '#9b7044', '#5f8cbf', '#ae764e', '#638778', '#a0699d', '#7278b3', '#b77e88', '#69894a']);
/** Familiar named colors for explicit selection; automatic allocation stays stable. */
export const PROJECT_COLOR_PRESETS = Object.freeze(['#ff0000', '#ffa500', '#ffff00', '#008000', '#00ff00', '#008080', '#00ffff', '#0000ff', '#000080', '#800080', '#ff00ff', '#ffc0cb', '#a52a2a', '#ffd700', '#808080', '#000000']);
export const SINGLE_DAY_PROJECT_COLOR = '#808080';

/** Model classifications, repositories and directory names do not prove that a
 * user assigned a conversation to a native project. Keep that source evidence
 * through canonical grouping; unknown membership stays unknown. */
export function hasNativeProjectMembership(project) {
  if ((project.sources || []).some(hasNativeProjectMembership)) return true;
  if (typeof project.native_project_membership === 'boolean') return project.native_project_membership;
  if (['project', 'mixed'].includes(project.membership_status)) return true;
  if (project.membership_status != null) return false;
  return Boolean(project.native_project_identity);
}

export function isSingleDayStandaloneProject(project) {
  return !project.user_created && project.activity_day_count === 1 && Boolean(project.first_active_day)
    && project.first_active_day === project.last_active_day && !hasNativeProjectMembership(project);
}

export const projectColorMembers = project => [...new Set([...(project.members || []).map(member => typeof member === 'string' ? member : member.source_id + '/' + member.project_id), ...(project.sources || []).map(source => source.source_id + '/' + source.project_id), ...(project.identity_members || [])])].sort();
const compareVersions = (one, two) => String(one?.updated_at || '').localeCompare(String(two?.updated_at || '')) || String(one?.change_id || '').localeCompare(String(two?.change_id || '')) || String(one?.updated_by || '').localeCompare(String(two?.updated_by || ''));

// Persisted conflicting rows use the SHA-256 of their JSON as the final tie
// breaker. Keep that rare tie identical in Node and the browser; Web Crypto is
// asynchronous, while allocation is a synchronous shared presentation helper.
const shaConstants = [0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
const rotate = (value, count) => value >>> count | value << 32 - count;
function rowDigest(row) {
  const bytes = new TextEncoder().encode(JSON.stringify(row)), size = Math.ceil((bytes.length + 9) / 64) * 64;
  const buffer = new Uint8Array(size); buffer.set(bytes); buffer[bytes.length] = 0x80;
  const data = new DataView(buffer.buffer), bits = bytes.length * 8;
  data.setUint32(size - 8, Math.floor(bits / 0x100000000)); data.setUint32(size - 4, bits >>> 0);
  const state = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19], words = new Uint32Array(64);
  for (let offset = 0; offset < size; offset += 64) {
    for (let index = 0; index < 16; index++) words[index] = data.getUint32(offset + index * 4);
    for (let index = 16; index < 64; index++) {
      const one = words[index - 15], two = words[index - 2];
      words[index] = (rotate(one, 7) ^ rotate(one, 18) ^ one >>> 3) + words[index - 16] + (rotate(two, 17) ^ rotate(two, 19) ^ two >>> 10) + words[index - 7];
    }
    let [a,b,c,d,e,f,g,h] = state;
    for (let index = 0; index < 64; index++) {
      const first = h + (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)) + (e & f ^ ~e & g) + shaConstants[index] + words[index];
      const second = (rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) + (a & b ^ a & c ^ b & c);
      h = g; g = f; f = e; e = d + first | 0; d = c; c = b; b = a; a = first + second | 0;
    }
    for (const [index, value] of [a,b,c,d,e,f,g,h].entries()) state[index] = state[index] + value | 0;
  }
  return state.map(value => (value >>> 0).toString(16).padStart(8, '0')).join('');
}
const newer = (row, previous) => !previous || compareVersions(row.version, previous.version) > 0 || compareVersions(row.version, previous.version) === 0 && rowDigest(row) > rowDigest(previous);

/** A missing canonical ID can follow only a verified alias or unanimous members. */
export function effectiveProjectColorAssignments(document, projects, aliases = {}) {
  const ids = new Set(projects.map(project => project.id)), claims = new Map(), selected = new Map();
  for (const project of projects) for (const member of projectColorMembers(project)) {
    if (!claims.has(member)) claims.set(member, new Set());
    claims.get(member).add(project.id);
  }
  for (const row of document?.assignments || []) {
    let id = ids.has(row.project_id) ? row.project_id : Object.hasOwn(aliases, row.project_id) ? aliases[row.project_id] : null;
    if (row.members?.length) {
      const targets = row.members.map(member => claims.get(member));
      // A recycled canonical ID or a split cannot inherit a former group's pin.
      id = null;
      if (targets.every(target => target?.size === 1)) {
        const unique = new Set(targets.map(target => [...target][0]));
        if (unique.size === 1) id = [...unique][0];
      }
    }
    if (ids.has(id) && newer(row, selected.get(id))) selected.set(id, row);
  }
  return selected;
}

function hsl(hue, saturation, lightness) {
  const amplitude = saturation * Math.min(lightness, 1 - lightness);
  const channel = offset => { const k = (offset + hue / 30) % 12; return Math.round(255 * (lightness - amplitude * Math.max(-1, Math.min(k - 3, 9 - k, 1)))); };
  return '#' + [channel(0), channel(8), channel(4)].map(value => value.toString(16).padStart(2, '0')).join('');
}
// OKLab measures visible differences more evenly than raw RGB distance.
const channels = color => {
  const [r, g, b] = [1, 3, 5].map(start => {
    const value = parseInt(color.slice(start, start + 2), 16) / 255;
    return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
  });
  const l = Math.cbrt(.4122214708 * r + .5363325363 * g + .0514459929 * b);
  const m = Math.cbrt(.2119034982 * r + .6806995451 * g + .1073969566 * b);
  const s = Math.cbrt(.0883024619 * r + .2817188376 * g + .6299787005 * b);
  return [.2104542553 * l + .793617785 * m - .0040720468 * s, 1.9779984951 * l - 2.428592205 * m + .4505937099 * s, .0259040371 * l + .7827717662 * m - .808675766 * s];
};
const distance = (one, two) => one.reduce((sum, value, index) => sum + (value - two[index]) ** 2, 0);

/** Canonical draft assignments need only project_id and color, without stamps. */
export function allocateProjectColors(projects, document = null, aliases = {}) {
  const assigned = effectiveProjectColorAssignments(document, projects, aliases), result = new Map(), used = [], usedHex = new Set();
  const seed = document?.seed?.value || 0;
  for (const project of projects) {
    const color = assigned.get(project.id)?.color?.toLowerCase();
    if (color) { result.set(project.id, color); used.push(channels(color)); usedHex.add(color); }
  }
  // Shared gray does not consume or influence the distinct-color pool.
  for (const project of projects) if (!result.has(project.id) && isSingleDayStandaloneProject(project)) result.set(project.id, SINGLE_DAY_PROJECT_COLOR);
  const candidates = [...PROJECT_COLOR_PALETTE.slice(seed % PROJECT_COLOR_PALETTE.length), ...PROJECT_COLOR_PALETTE.slice(0, seed % PROJECT_COLOR_PALETTE.length), ...Array.from({ length: 96 }, (_, index) => hsl((index * 137.508 + seed * 47) % 360, .46 + index % 3 * .06, .40 + index % 4 * .035))];
  const points = new Map(candidates.map(color => [color, channels(color)]));
  const latest = project => Number.isFinite(project.latest_activity) ? project.latest_activity : Date.parse(project.last_active_day || '') || 0;
  const display = sortDiaryProjects([...projects]).filter(project => !isSingleDayStandaloneProject(project) || assigned.get(project.id)?.color);
  const positions = new Map(display.map((project, index) => [project.id, index]));
  const ordered = [...projects].sort((a, b) => latest(b) - latest(a) || (positions.get(a.id) ?? Infinity) - (positions.get(b.id) ?? Infinity) || a.id.localeCompare(b.id));
  const recent = [];
  for (const project of ordered) {
    if (result.has(project.id)) {
      if (assigned.get(project.id)?.color) recent.unshift(result.get(project.id));
      continue;
    }
    const position = positions.get(project.id);
    const adjacent = [display[position - 1], display[position + 1]].map(project => result.get(project?.id)).filter(Boolean);
    const neighbors = [...new Set([...adjacent, ...recent.slice(0, 3)])].map(channels);
    let chosen, best = -1;
    for (const color of candidates) {
      if (usedHex.has(color)) continue;
      const point = points.get(color), global = used.length ? Math.min(...used.map(other => distance(point, other))) : 1;
      // Prioritize the closest recent neighbor, retaining broader separation.
      const local = neighbors.length ? Math.min(...neighbors.map((other, index) => distance(point, other) * (1 + index * .5))) : global;
      const score = .3 * global + .7 * local;
      if (score > best) { best = score; chosen = color; }
    }
    if (!chosen) {
      let offset = usedHex.size;
      do { chosen = hsl((offset++ * 137.508 + seed * 47) % 360, .50 + offset % 7 * .025, .36 + offset % 9 * .02); } while (usedHex.has(chosen));
    }
    result.set(project.id, chosen); usedHex.add(chosen); used.push(channels(chosen)); recent.unshift(chosen);
  }
  return result;
}

/** Editing a target or restoring the original colors alone does not dirty a form. */
export function projectColorStateSignature(state) {
  return JSON.stringify([state?.document?.seed?.value || 0, (state?.projects || []).map(project => [project.id, Boolean(project.manual), project.color.toLowerCase()]).sort(([a], [b]) => a.localeCompare(b))]);
}
