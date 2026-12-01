import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const cjkFont = /(?:msyh|msjh|simsun|simhei|deng|mingliu|pingfang|heiti|songti|stheiti|stsong|notosans(?:cjk|sc|tc|hk)|notoserif(?:cjk|sc|tc|hk)|sourcehan|wqy|wenquanyi|arialuni)/i;
let cached;

/** Conservative, model-free check of installed CJK font families. No locale or
 * environment variable alone grants Chinese UI support. Unknown fonts fall back
 * to English; this never changes source names or diary content. */
export function systemLanguageOptions({ platform = process.platform, home = os.homedir(), env = process.env, readDirectory = directory => fs.readdirSync(directory, { withFileTypes: true }) } = {}) {
  const cacheable = arguments.length === 0;
  if (cacheable && cached) return cached;
  const roots = platform === 'win32'
    ? [path.join(env.WINDIR || 'C:\\Windows', 'Fonts'), ...(env.LOCALAPPDATA ? [path.join(env.LOCALAPPDATA, 'Microsoft', 'Windows', 'Fonts')] : [])]
    : platform === 'darwin' ? ['/System/Library/Fonts', '/Library/Fonts', path.join(home, 'Library', 'Fonts')]
      : ['/usr/share/fonts', '/usr/local/share/fonts', path.join(home, '.local', 'share', 'fonts'), path.join(home, '.fonts')];
  let visited = 0;
  function containsCjk(directory, depth = 0) {
    if (depth > 6 || visited++ > 4096) return false;
    let entries;
    try { entries = readDirectory(directory); } catch { return false; }
    for (const entry of entries) {
      if (entry.isDirectory() && containsCjk(path.join(directory, entry.name), depth + 1)) return true;
      if (entry.isFile() && /\.(?:ttf|ttc|otf|otc)$/i.test(entry.name) && cjkFont.test(entry.name.replace(/[\s_-]/g, ''))) return true;
    }
    return false;
  }
  const result = { chineseFontAvailable: roots.some(root => containsCjk(root)) };
  if (cacheable) cached = result;
  return result;
}
