import { describe, it, expect, afterEach, beforeEach, vi, type MockInstance } from 'vitest';
import { SqliteJournalStore } from '../../src/stores/sqlite.js';
import { startDashboard, type DashboardServer } from '../../src/dashboard/index.js';
import { DurableError } from '../../src/errors.js';
import { canConnect, canListen, externalIPv4, getFreePort } from './net-helpers.js';

const hasIPv6Loopback = await canListen('::1');
const hasIPv6Any = await canListen('::');
const hasMappedLoopback = await canListen('::ffff:127.0.0.1');
const hasLoopbackRange = process.platform === 'linux' && (await canListen('127.0.0.2'));
const lanAddress = externalIPv4();

describe('dashboard bind address', () => {
  let store: SqliteJournalStore;
  let server: DashboardServer | undefined;
  let log: MockInstance<typeof console.log>;
  let warn: MockInstance<typeof console.warn>;

  beforeEach(() => {
    store = new SqliteJournalStore(':memory:');
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(async () => {
    if (server) {
      await server.close();
      server = undefined;
    }
    store.close();
    vi.restoreAllMocks();
  });

  function logged(): string {
    return log.mock.calls.map((args) => args.join(' ')).join('\n');
  }

  function warned(): string {
    return warn.mock.calls.map((args) => args.join(' ')).join('\n');
  }

  describe('default bind', () => {
    it('listens on 127.0.0.1 and logs the real address without a warning', async () => {
      const port = await getFreePort();
      server = await startDashboard({ store, port });

      expect(logged()).toContain(`durable-agents dashboard listening on http://127.0.0.1:${port}`);
      expect(warn).not.toHaveBeenCalled();
      const res = await fetch(`http://127.0.0.1:${port}/`);
      expect(res.status).toBe(200);
    });

    it.skipIf(!lanAddress)('is not reachable on a non-loopback interface', async () => {
      const port = await getFreePort();
      server = await startDashboard({ store, port });

      expect(await canConnect('127.0.0.1', port)).toBe(true);
      expect(await canConnect(lanAddress!, port)).toBe(false);
    });
  });

  describe('explicit loopback bind', () => {
    it('accepts 127.0.0.1 without a warning', async () => {
      const port = await getFreePort();
      server = await startDashboard({ store, port, hostname: '127.0.0.1' });

      expect(logged()).toContain(`http://127.0.0.1:${port}`);
      expect(warn).not.toHaveBeenCalled();
    });

    it('treats localhost as loopback based on the address it resolves to', async () => {
      const port = await getFreePort();
      server = await startDashboard({ store, port, hostname: 'localhost' });

      expect(logged()).toMatch(new RegExp(`http://(127\\.0\\.0\\.1|\\[::1\\]):${port}`));
      expect(warn).not.toHaveBeenCalled();
    });

    it.skipIf(!hasLoopbackRange)('treats any 127.0.0.0/8 address as loopback', async () => {
      const port = await getFreePort();
      server = await startDashboard({ store, port, hostname: '127.0.0.2' });

      expect(logged()).toContain(`http://127.0.0.2:${port}`);
      expect(warn).not.toHaveBeenCalled();
    });

    it.skipIf(!hasIPv6Loopback)('brackets the IPv6 loopback address in the logged URL', async () => {
      const port = await getFreePort();
      server = await startDashboard({ store, port, hostname: '::1' });

      expect(logged()).toContain(`durable-agents dashboard listening on http://[::1]:${port}`);
      expect(warn).not.toHaveBeenCalled();
    });

    it.skipIf(!hasMappedLoopback)('treats IPv4-mapped IPv6 loopback as loopback', async () => {
      const port = await getFreePort();
      server = await startDashboard({ store, port, hostname: '::ffff:127.0.0.1' });

      expect(logged()).toContain(`http://[::ffff:127.0.0.1]:${port}`);
      expect(warn).not.toHaveBeenCalled();
    });
  });

  describe('explicit non-loopback bind', () => {
    it('allows 0.0.0.0 but identifies it as all interfaces and warns about missing auth', async () => {
      const port = await getFreePort();
      server = await startDashboard({ store, port, hostname: '0.0.0.0' });

      expect(logged()).toContain(`http://0.0.0.0:${port} (all interfaces)`);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warned()).toContain('ALL network interfaces (0.0.0.0)');
      expect(warned()).toContain('NO authentication');
    });

    it.skipIf(!hasIPv6Any)('allows :: but identifies it as all interfaces with a bracketed URL', async () => {
      const port = await getFreePort();
      server = await startDashboard({ store, port, hostname: '::' });

      expect(logged()).toContain(`http://[::]:${port} (all interfaces)`);
      expect(warned()).toContain('ALL network interfaces (::)');
      expect(warned()).toContain('NO authentication');
    });

    it.skipIf(!lanAddress)('warns when bound to a specific non-loopback address', async () => {
      const port = await getFreePort();
      server = await startDashboard({ store, port, hostname: lanAddress });

      expect(logged()).toContain(`http://${lanAddress}:${port}`);
      expect(logged()).not.toContain('(all interfaces)');
      expect(warned()).toContain(`non-loopback address ${lanAddress}`);
      expect(warned()).toContain('NO authentication');
    });
  });

  describe('invalid hostname values', () => {
    const invalid: Array<[string, unknown]> = [
      ['an empty string', ''],
      ["the ambiguous '0'", '0'],
      ['leading whitespace', ' 127.0.0.1'],
      ['trailing whitespace', '127.0.0.1 '],
      ['inner whitespace', 'local host'],
      ['only a tab', '\t'],
      ['null', null],
      ['a number', 3100],
      ['an object', { host: '127.0.0.1' }],
    ];

    it.each(invalid)('rejects %s with INVALID_CONFIG before binding', async (_label, hostname) => {
      const port = await getFreePort();
      const attempt = startDashboard({ store, port, hostname: hostname as string });

      await expect(attempt).rejects.toBeInstanceOf(DurableError);
      await expect(attempt).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
      expect(log).not.toHaveBeenCalled();
      expect(await canConnect('127.0.0.1', port)).toBe(false);
    });
  });
});
