import { describe, it, expect } from 'vitest';
import {
  isContainerPortFrontend,
  parseLsofPc,
  shouldKillHostGatewayListener,
} from './daemon.js';

describe('gateway port ownership helpers', () => {
  it('does not treat Docker Desktop published-port proxies as host gateways to kill', () => {
    expect(isContainerPortFrontend('com.docker.backend')).toBe(true);
    expect(shouldKillHostGatewayListener('com.docker.backend')).toBe(false);
    expect(shouldKillHostGatewayListener('docker-proxy')).toBe(false);
  });

  it('marks leftover host node gateway listeners for replacement', () => {
    expect(shouldKillHostGatewayListener('node')).toBe(true);
    expect(shouldKillHostGatewayListener('node dist/gateway/bin.js')).toBe(true);
    expect(shouldKillHostGatewayListener('node dist/asx-gateway.mjs')).toBe(true);
  });

  it('parses lsof -F pc listen table used to find host squatters', () => {
    const parsed = parseLsofPc('p80352\ncnode\np14918\nccom.docker.backend\n');
    expect(parsed).toEqual([
      { pid: 80352, command: 'node' },
      { pid: 14918, command: 'com.docker.backend' },
    ]);
    expect(shouldKillHostGatewayListener(parsed[0].command)).toBe(true);
    expect(shouldKillHostGatewayListener(parsed[1].command)).toBe(false);
  });
});
