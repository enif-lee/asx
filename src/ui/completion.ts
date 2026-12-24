import { systemHomes } from '../store/paths.js';
import { launchMatches, providerArg, shortcuts } from './providers.js';
import type { Command } from 'commander';
import { launchModes } from '../launcher/run.js';
import { listProviderIds } from '../providers/index.js';
import { accountHarness, listAccounts } from '../store/accounts.js';

// Each shell passes only complete words before the cursor and matches the current prefix itself.
const scripts = {
  bash: `_asx_complete() {
  local candidate
  COMPREPLY=()
  while IFS= read -r candidate; do
    [[ "$candidate" == "\${COMP_WORDS[COMP_CWORD]}"* ]] && COMPREPLY+=("$candidate")
  done < <(asx __complete "\${COMP_WORDS[@]:1:COMP_CWORD-1}")
  return 0
}
complete -F _asx_complete asx`,
  zsh: `_asx_complete() {
  local -a candidates
  candidates=("\${(@f)$(asx __complete "\${words[@]:1:$((CURRENT-2))}")}")
  compadd -- "\${(@)candidates:#}"
}
compdef _asx_complete asx`,
  fish: `function __asx_candidates
    set -l tokens (commandline -opc)
    asx __complete $tokens[2..-1]
end
complete -c asx -f -a '(__asx_candidates)'`,
};

export function registerCompletion(program: Command): void {
  program.command('completion <shell>')
    .description('Print a shell completion script (bash, zsh, fish)')
    .action((shell: string) => {
      if (!Object.hasOwn(scripts, shell)) throw new Error('Choose a shell: bash, zsh, fish');
      console.log(scripts[shell as keyof typeof scripts]);
    });
}

const providers = listProviderIds();
const native = providers.filter((p) => p !== 'zai');

function positionalValues(command: string, args: string[]): string[] {
  if (command === 'set' && args.length === 1) return listAccounts().map((a) => a.name);
  if (command === 'use' && args.length === 1) return listAccounts(providerArg(args[0])).map((a) => a.name);
  if (command === 'usage') {
    const taken = new Set(args.flatMap((a) => a.split(',').map((s) => s.trim()).filter(Boolean)));
    return [...providers, ...shortcuts, ...listAccounts().map((a) => a.name)].filter((v) => !taken.has(v));
  }
  if (args.length) return [];
  switch (command) {
    case 'completion': return Object.keys(scripts);
    case 'import':
    case 'login': return [...native, ...shortcuts];
    case 'add': return ['zai'];
    case 'list':
    case 'use': return [...providers, ...shortcuts];
    case 'desktop':
      return listAccounts().filter((a) => !a.disabled && a.kind === 'native_profile'
        && (a.provider === 'codex' || a.provider === 'claude')).map((a) => a.name);
    case 'remove':
    case 'rename': return listAccounts().map((a) => a.name);
    default:
      return native.includes(command)
        ? listAccounts().filter((a) => !a.disabled && accountHarness(a) === command).flatMap((a) => a.alias ? [a.name, a.alias] : [a.name])
        : [];
  }
}

function optionValues(flag: string, selectedProviders: string[] = [], takenAccounts: Set<string> = new Set()): string[] {
  switch (flag) {
    case '--provider': return [...providers, ...shortcuts];
    case '--window': return ['5h', '7d', 'daily', 'weekly', 'monthly', 'total'];
    case '--from': return ['24h', '48h', '7d', '14d'];
    case '--estimate': return ['linear', 'work', 'simple', 'text'];

    case '--harness': return ['claude', 'codex'];
    case '--account': {
      const provSet = selectedProviders.length
        ? new Set(selectedProviders.map((p) => providerArg(p)).filter(Boolean) as string[])
        : null;
      return listAccounts()
        .filter((a) => (!provSet || provSet.has(a.provider)) && !takenAccounts.has(a.name))
        .map((a) => a.name);
    }
    case '--to': return listAccounts().filter((a) => !a.disabled).map((a) => a.name);
    default: return [];
  }
}

/** Inspect Commander metadata without invoking a command, opening SQLite, or polling providers. */
export function complete(program: Command, words: string[]): string[] {
  const help = program.createHelp();
  let cmd = program;
  const args: string[] = [];
  const used = new Map<string, string>();
  const usedProviders: string[] = [];
  const usedAccounts = new Set<string>();
  const trailingOptionalValues: string[] = [];
  const isUsageCmd = () => cmd.name() === 'usage' || cmd.parent?.name() === 'usage';
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (word === '--') return [];
    const sub = !args.length ? help.visibleCommands(cmd).find((c) => c.name() === word || c.aliases().includes(word)) : undefined;
    if (sub) {
      if (sub.name() === 'help') return help.visibleCommands(cmd).map((c) => c.name());
      cmd = sub;
    } else if (word.startsWith('-')) {
      const [flag, value] = word.split('=', 2);
      const opt = cmd.options.find((o) => o.long === flag || o.short === flag);
      if (!opt) return [];
      if (opt.required && value === undefined && i === words.length - 1) {
        if (opt.argChoices) return opt.argChoices;
        if (opt.long === '--to' && cmd.name() !== 'sessions') return [];
        if (cmd.parent?.name() === 'config' && opt.long === '--account') {
          return listAccounts('codex').filter(a => a.kind === 'native_profile').map(a => a.name);
        }
        const stats = cmd.name() === 'stats' || cmd.name() === 'sessions' || used.has('--cost');
        if (stats && opt.long === '--provider') return [...new Set([...providers, ...Object.keys(systemHomes)])];
        if (stats && opt.long === '--account') {
          const selected = usedProviders.map(p => providerArg(p));
          const system = Object.keys(systemHomes).filter(p => !selected.length || selected.includes(p));
          return [...optionValues('--account', usedProviders, usedAccounts), ...system.map(p => 'system:' + p).filter(a => !usedAccounts.has(a))];
        }
        return optionValues(opt.long!, usedProviders, isUsageCmd() ? usedAccounts : new Set());
      }
      if (opt.optional && value === undefined && i === words.length - 1) {
        trailingOptionalValues.push(...optionValues(opt.long!, usedProviders, isUsageCmd() ? usedAccounts : new Set()));
      }
      const nextWord = words[i + 1];
      const consumesOptional =
        opt.optional &&
        value === undefined &&
        nextWord !== undefined &&
        (opt.long === '--estimate'
          ? /^(linear|work|worktime|simple|text)$/i.test(nextWord)
          : optionValues(opt.long!, usedProviders, isUsageCmd() ? usedAccounts : new Set()).includes(nextWord));
      const resolvedVal = value ?? (opt.required || consumesOptional ? words[++i]! : '');
      used.set(opt.long ?? opt.short!, resolvedVal);
      if (opt.long === '--provider' && resolvedVal) {
        if (isUsageCmd()) usedProviders.push(...resolvedVal.split(',').map((s) => s.trim()).filter(Boolean));
        else usedProviders.splice(0, usedProviders.length, resolvedVal.trim());
      }
      if (opt.long === '--account' && resolvedVal && isUsageCmd()) {
        for (const a of resolvedVal.split(',').map((s) => s.trim()).filter(Boolean)) usedAccounts.add(a);
      }
    } else {
      if (cmd.commands.length && cmd.name() !== 'usage') return [];
      args.push(word);
    }
  }

  const name = cmd.parent?.name() === 'usage' ? 'usage' : cmd.name();
  if (cmd.parent?.name() === 'alias' && name === 'remove') {
    return args.length ? [] : listAccounts().flatMap((a) => a.alias ? [a.alias] : []);
  }
  if (cmd.parent?.name() === 'config' && cmd.name() === 'sessions') {
    return [...(args.length ? [] : ['isolated', 'shared', 'inherit']), ...(used.has('--account') ? [] : ['-a', '--account'])];
  }
  if (cmd.parent?.name() === 'config') {
    return args.length ? [] : cmd.registeredArguments[0]!.argChoices ?? [];
  }
  const modes = launchModes(name);
  const isLauncher = native.includes(name);
  if (isLauncher && (args.length > 1 || (args[0] && !launchMatches(name, args[0]).length))) return [];
  const repeatableUsageFlags = new Set(['--account', '--provider']);
  const flags = help.visibleOptions(cmd)
    .filter((opt) => {
      if (used.has(opt.long ?? opt.short!) && !(name === 'usage' && repeatableUsageFlags.has(opt.long!))) return false;
      if (name === 'stats' && (opt.long === '--daily' || opt.long === '--weekly')) {
        return (!args.length || args[0] === 'chart') && !used.has('--daily') && !used.has('--weekly');
      }
      if (name === 'stats' && (opt.long === '--metric' || opt.long === '--cost')) {
        return args[0] === 'chart' && !used.has('--metric') && !used.has('--cost');
      }
      if (name === 'usage') {
        const flag = opt.long!;
        const costFlags = ['--account', '--provider', '--weekly', '--days', '--json', '--help'];
        if (used.has('--cost') && !costFlags.includes(flag)) return false;
        if (flag === '--cost' && [...used.keys()].some(k => !costFlags.includes(k))) return false;
        if (!used.has('--cost') && ['--weekly', '--days'].includes(flag)) return false;
        const online = ['--refresh', '--force', '--live'];
        if (used.has('--legacy-db') && online.includes(flag)) return false;
        if (flag === '--legacy-db' && online.some((key) => used.has(key))) return false;
        const imageFlags = ['--image', '--no-image'];
        const valueFlags = ['--values', '--no-values'];
        const estimateFlags = ['--estimate'];
        if (used.has('--json') && (imageFlags.includes(flag) || valueFlags.includes(flag) || estimateFlags.includes(flag))) return false;
        if (used.has('--no-image') && valueFlags.includes(flag)) return false;
        if (used.has('--no-chart') && (imageFlags.includes(flag) || valueFlags.includes(flag) || estimateFlags.includes(flag))) return false;
        if (imageFlags.some((k) => used.has(k)) && flag === '--json') return false;
        if (valueFlags.some((k) => used.has(k)) && ['--json', '--no-image', '--no-chart'].includes(flag)) return false;
        if (estimateFlags.some((k) => used.has(k)) && ['--json', '--no-chart'].includes(flag)) return false;
        for (const pair of [['--compact', '--full'], ['--interval', '--minutes'], ['--refresh', '--force'], imageFlags, valueFlags]) {
          if (pair.includes(flag) && pair.some((key) => used.has(key))) return false;
        }
      }
      if (name === 'sessions') {
        if (opt.long === '--json' && (used.has('--resume') || used.has('--to'))) return false;
        if (used.has('--json') && (opt.long === '--resume' || opt.long === '--to')) return false;
      }
      if (isLauncher) {
        if (opt.short === '-o') return true;
        if (used.has('--auto') || used.has('--bypass') || used.has('--no-bypass')) return opt.long === '--help' && !args.length;
        if (opt.long === '--auto') return modes.includes('auto');
        if (opt.long === '--bypass' || opt.long === '--no-bypass') return modes.includes('bypass');
        return !args.length;
      }
      return true;
    })
    .flatMap((opt) => [opt.short, opt.long].filter((s): s is string => !!s));
  if (name === 'stats' && !args.length && !used.has('--daily') && !used.has('--weekly')) {
    return [...(cmd.registeredArguments[0]?.argChoices ?? []), ...flags];
  }
  const commands = args.length ? [] : help.visibleCommands(cmd).flatMap((sub) => [sub.name(), ...sub.aliases()]);
  return [...new Set([...trailingOptionalValues, ...commands, ...positionalValues(name, args), ...flags])];
}
