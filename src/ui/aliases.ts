import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Command } from 'commander';
import { accountHarness, aliasSchema, listAccounts, updateAccount, withRegistrationGuard } from '../store/accounts.js';
import { loadSettings, updateSettings } from '../store/settings.js';
import { HARNESS_ABBREVIATIONS } from './providers.js';

const defaults: Record<string, string> = { codex: 'acdx', claude: 'acld', agy: 'aagy' };
const hook = 'if command -v asx >/dev/null 2>&1; then eval "$(asx alias --shell)"; fi # ASX launch aliases';

function manageHook(action: 'install' | 'uninstall' | 'status') {
  const rc = path.join(process.env.ZDOTDIR || os.homedir(), '.zshrc');
  const local = path.join(os.homedir(), '.zshrc.local');
  const read = (file: string) => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const main = read(rc);
  const sourcesLocal = /^\s*source\s+"\$HOME\/\.zshrc\.local"\s*$/m.test(main);
  const installed = [rc, local].filter((file) => read(file).split('\n').includes(hook));
  const active = installed.find((file) => file === rc || sourcesLocal);
  const file = active ?? (sourcesLocal ? local : rc);
  if (action === 'install' && !active) {
    const text = read(file);
    fs.appendFileSync(file, (text && !text.endsWith('\n') ? '\n' : '') + hook + '\n', { mode: 0o600 });
  } else if (action === 'uninstall') {
    for (const target of installed) {
      const remaining = read(target).split('\n').filter((line) => line !== hook);
      fs.writeFileSync(target, remaining.join('\n'));
    }
  }
  const enabled = action === 'status' ? Boolean(active) : action === 'install';
  console.log(`ASX Zsh aliases: ${enabled ? 'installed' : 'not installed'} (${file})`);
  if (action === 'status' && !sourcesLocal && installed.includes(local)) {
    console.log(`Inactive hook in ${local}`);
  }
}

export function registerAliases(program: Command) {
  const cmd = program.command('alias')
    .description('List and manage launch shortcuts')
    .option('--shell', 'Print Bash/Zsh aliases')
    .action((opts) => {
      const print = (name: string, target: string) => {
        console.log(opts.shell
          ? `command -v ${name} >/dev/null 2>&1 || alias ${name}='asx ${target}'`
          : `${name} -> asx ${target}`);
      };
      const names: Record<string, string> = { ...defaults, ...loadSettings().providerAliases };
      for (const [provider, name] of Object.entries(names)) {
        if (Object.hasOwn(HARNESS_ABBREVIATIONS, provider)) print(name, provider);
      }
      for (const a of listAccounts()) {
        if (!a.alias || a.disabled) continue;
        print(a.alias, opts.shell ? `@${a.alias}` : `${accountHarness(a)} ${a.name}`);
      }
    });

  for (const action of ['install', 'status', 'uninstall'] as const) {
    const description = action === 'status' ? 'Check Zsh alias installation' : `${action} the Zsh launch aliases`;
    cmd.command(action).description(description).action(() => manageHook(action));
  }

  cmd.command('set <shortcut> <target>')
    .description('Assign a shortcut to an account or provider')
    .option('--provider', 'Target a harness instead of an account')
    .action((shortcut: string, target: string, opts) => {
      aliasSchema.parse(shortcut);
      const providers = loadSettings().providerAliases;
      const owner = [...Object.entries(defaults), ...Object.entries(providers)]
        .find(([, name]) => name === shortcut)?.[0];
      if (owner && (!opts.provider || owner !== target)) throw new Error(`Alias already used by ${owner}`);
      if (opts.provider) {
        if (!Object.hasOwn(HARNESS_ABBREVIATIONS, target)) throw new Error(`Unknown harness: ${target}`);
        if (listAccounts().some((a) => a.alias === shortcut)) throw new Error(`Account alias already in use: ${shortcut}`);
        updateSettings({ providerAliases: { ...providers, [target]: shortcut } });
      } else {
        withRegistrationGuard(shortcut, () => updateAccount(target, (a) => ({ ...a, alias: shortcut })));
      }
      console.log(`${shortcut} -> ${target}`);
    });

  cmd.command('remove <shortcut>').description('Remove an account shortcut or restore a provider default')
    .action((shortcut: string) => {
      const providers = loadSettings().providerAliases;
      const provider = Object.keys(providers).find((p) => providers[p] === shortcut);
      if (provider) {
        delete providers[provider];
        updateSettings({ providerAliases: providers });
        return;
      }
      const account = listAccounts().find((a) => a.alias === shortcut);
      if (!account) throw new Error(`Unknown custom alias: ${shortcut}`);
      updateAccount(account.name, (a) => ({ ...a, alias: undefined }));
    });
}
