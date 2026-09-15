#!/usr/bin/env node
/** Thin wrapper so `npm run build:gateway` stays a one-liner. Vite 8 uses Rolldown. */
import { build } from 'vite';

await build({ configFile: 'vite.config.ts', mode: 'gateway' });
