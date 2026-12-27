import { describe, it, expect } from 'vitest';
import {
  describeListenAddress,
  formatListenUrl,
  isLoopbackAddress,
  isUnspecifiedAddress,
} from '../../src/dashboard/bind-address.js';

describe('bound address classification', () => {
  it.each([
    '127.0.0.1',
    '127.0.0.2',
    '127.255.255.254',
    '::1',
    '0:0:0:0:0:0:0:1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
  ])('recognizes %s as loopback', (address) => {
    expect(isLoopbackAddress(address)).toBe(true);
  });

  it.each([
    '0.0.0.0',
    '::',
    '128.0.0.1',
    '126.255.255.255',
    '10.0.0.1',
    '192.168.1.10',
    '::ffff:10.0.0.1',
    'fe80::1',
    '2001:db8::1',
    'localhost',
    '',
  ])('does not treat %s as loopback', (address) => {
    expect(isLoopbackAddress(address)).toBe(false);
  });

  it.each(['0.0.0.0', '::', '0:0:0:0:0:0:0:0'])('recognizes %s as all interfaces', (address) => {
    expect(isUnspecifiedAddress(address)).toBe(true);
  });

  it.each(['127.0.0.1', '::1', '10.0.0.1', '2001:db8::1'])('does not treat %s as all interfaces', (address) => {
    expect(isUnspecifiedAddress(address)).toBe(false);
  });
});

describe('listen URL formatting', () => {
  it.each([
    ['127.0.0.1', 'http://127.0.0.1:3100'],
    ['0.0.0.0', 'http://0.0.0.0:3100'],
    ['::1', 'http://[::1]:3100'],
    ['::', 'http://[::]:3100'],
    ['::ffff:127.0.0.1', 'http://[::ffff:127.0.0.1]:3100'],
    ['2001:db8::1', 'http://[2001:db8::1]:3100'],
  ])('formats %s as %s', (address, url) => {
    expect(formatListenUrl(address, 3100)).toBe(url);
    expect(() => new URL(url)).not.toThrow();
  });

  it('logs loopback without a warning', () => {
    expect(describeListenAddress('::1', 3100)).toEqual({
      message: 'durable-agents dashboard listening on http://[::1]:3100',
    });
  });

  it('marks wildcard binds as all interfaces and warns about missing authentication', () => {
    const { message, warning } = describeListenAddress('::', 3100);
    expect(message).toBe('durable-agents dashboard listening on http://[::]:3100 (all interfaces)');
    expect(warning).toContain('ALL network interfaces (::)');
    expect(warning).toContain('NO authentication');
  });

  it('warns for a specific non-loopback IPv6 address', () => {
    const { message, warning } = describeListenAddress('2001:db8::1', 3100);
    expect(message).toBe('durable-agents dashboard listening on http://[2001:db8::1]:3100');
    expect(warning).toContain('non-loopback address 2001:db8::1');
    expect(warning).toContain('NO authentication');
  });
});
