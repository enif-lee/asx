/** Pure `asx list` / `asx ls` column policy. Tests assert this, not a TTY table. */

export interface ListFlags {
  vault?: boolean;
  system?: boolean;
  usage?: boolean;
}

export interface ListRowInput {
  provider: string;
  name: string;
  email: string;
  vaultUser?: string;
  vaultLabel?: string;
  active: boolean;
  live: boolean;
  usage: string;
}

export interface ListPresentation {
  headers: string[];
  cells: string[][];
}

/** Vault user string shown only when `-v` is set. */
export function vaultCell(row: ListRowInput): string {
  if (row.vaultUser) return row.vaultUser;
  const label = (row.vaultLabel || '').trim();
  if (label.startsWith('vault:')) return label.slice('vault:'.length);
  if (label && label !== row.name) return label;
  return '';
}

/**
 * Default: Provider / Account / Email only.
 * `-v`: add Vault.
 * `-s`: add Active / System.
 * `-u`: add Usage (unchanged meaning).
 */
export function presentList(rows: ListRowInput[], flags: ListFlags = {}): ListPresentation {
  const headers = ['Provider', 'Account', 'Email'];
  if (flags.vault) headers.push('Vault');
  if (flags.system) headers.push('Active', 'System');
  if (flags.usage) headers.push('Usage');

  const cells = rows.map((r) => {
    const row = [r.provider, r.name, r.email];
    if (flags.vault) row.push(vaultCell(r));
    if (flags.system) {
      row.push(r.active ? '*' : '', r.live ? '●' : '');
    }
    if (flags.usage) row.push(r.usage);
    return row;
  });
  return { headers, cells };
}
