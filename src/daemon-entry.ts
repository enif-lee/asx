#!/usr/bin/env bun
import fs from 'node:fs';
import { AutomationScheduler } from './daemon/automation-scheduler.js';
import { UsagePoller } from './daemon/poller.js';
import { startDaemonServer } from './daemon/server.js';
import { TranscriptIndexer } from './daemon/transcript-indexer.js';
import { atomicWriteText } from './store/fsutil.js';
import { getDaemonPidPath } from './store/paths.js';
import { loadSettings } from './store/settings.js';
import { StatsDb } from './store/sqlite.js';

const settings = loadSettings();
const db = new StatsDb();
const poller = new UsagePoller(db);
const indexer = new TranscriptIndexer(db);
const automations = new AutomationScheduler(db, poller);
poller.setOnQuotasUpdated(() => automations.scheduleCalendarSync());

const server = startDaemonServer({
  port: settings.daemonPort,
  scheduleCalendarSync: () => automations.scheduleCalendarSync(),
  db,
  poller,
  indexer,
});

atomicWriteText(getDaemonPidPath(), `${process.pid}\n`, 0o600);
poller.start();
indexer.start();
automations.start();

console.log(`[asx-daemon] listening on http://127.0.0.1:${server.port} (pid=${process.pid})`);

function shutdown(signal: string): void {
  console.log(`[asx-daemon] received ${signal}, shutting down...`);
  automations.stop();
  poller.stop();
  indexer.stop();
  server.stop(true);
  db.close();
  try {
    if (fs.readFileSync(getDaemonPidPath(), 'utf8').trim() === String(process.pid)) {
      fs.unlinkSync(getDaemonPidPath());
    }
  } catch {
    // ignore
  }
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
