import { scriptsRoot, workspaceRoot } from '../core/common.mjs';
import { registerSkillDiscovery } from '../app/skill-discovery.mjs';

const args = process.argv.slice(2), options = { scope: 'project', skill: 'vibedays' }, seen = new Set();
for (let at = 0; at < args.length; at++) {
  const argument = args[at];
  if (seen.has(argument)) throw new Error('Skill setup options cannot be repeated.');
  seen.add(argument);
  if (argument === '--user') options.scope = 'user';
  else if (argument === '--skill' && args[at + 1] && !args[at + 1].startsWith('--')) options.skill = args[++at];
  else throw new Error('Use scripts/skill-setup.mjs [--user] [--skill vibedays|vibedays-history].');
}
process.stdout.write(JSON.stringify(await registerSkillDiscovery({ scriptsRoot, workspaceRoot }, options), null, 2) + '\n');
