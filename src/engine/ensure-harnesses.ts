#!/usr/bin/env node
import { ensureOAuthHarnesses } from './harness-install.js';

ensureOAuthHarnesses()
  .then((results) => {
    for (const r of results) {
      const status = r.skipped
        ? `skipped (${r.reason})`
        : r.path
          ? `${r.installed ? 'installed' : 'present'} ${r.path}`
          : r.reason || 'done';
      console.log(`[asx-harness] ${r.id}: ${status}`);
    }
  })
  .catch((err) => {
    console.error('[asx-harness] ensure failed:', err);
    process.exit(1);
  });
