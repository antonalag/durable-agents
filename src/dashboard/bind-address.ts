import { BlockList, isIP } from 'node:net';
import { DurableError } from '../errors.js';

export const DEFAULT_DASHBOARD_HOSTNAME = '127.0.0.1';

// BlockList matches IPv4-mapped IPv6 addresses (e.g. ::ffff:127.0.0.1) against
// IPv4 rules and accepts every textual IPv6 form, so no string parsing is needed.
const loopback = new BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addAddress('::1', 'ipv6');

const unspecified = new BlockList();
unspecified.addAddress('0.0.0.0', 'ipv4');
unspecified.addAddress('::', 'ipv6');

function check(list: BlockList, address: string): boolean {
  const version = isIP(address);
  if (version === 0) return false;
  return list.check(address, version === 6 ? 'ipv6' : 'ipv4');
}

/**
 * Validates the configured dashboard hostname. Values that Node would silently
 * turn into an all-interfaces bind without them looking like one ('' and '0')
 * are rejected, so any remote exposure has to be spelled out explicitly.
 */
export function resolveDashboardHostname(value: unknown): string {
  if (value === undefined) return DEFAULT_DASHBOARD_HOSTNAME;
  if (typeof value !== 'string') {
    throw new DurableError('INVALID_CONFIG', `Dashboard hostname must be a string, got ${value === null ? 'null' : typeof value}`);
  }
  if (value.length === 0) {
    throw new DurableError('INVALID_CONFIG', 'Dashboard hostname must not be empty');
  }
  if (/\s/.test(value)) {
    throw new DurableError('INVALID_CONFIG', 'Dashboard hostname must not contain whitespace');
  }
  if (value === '0') {
    throw new DurableError(
      'INVALID_CONFIG',
      "Dashboard hostname '0' is ambiguous (it binds all interfaces); use '0.0.0.0' or '::' explicitly",
    );
  }
  return value;
}

/** True for 127.0.0.0/8, ::1, and IPv4-mapped loopback such as ::ffff:127.0.0.1. */
export function isLoopbackAddress(address: string): boolean {
  return check(loopback, address);
}

/** True for the wildcard addresses 0.0.0.0 and ::, which listen on all interfaces. */
export function isUnspecifiedAddress(address: string): boolean {
  return check(unspecified, address);
}

/** Builds an http URL for a bound address, bracketing IPv6 literals. */
export function formatListenUrl(address: string, port: number): string {
  const host = isIP(address) === 6 ? `[${address}]` : address;
  return `http://${host}:${port}`;
}

/**
 * Describes a bound address for the startup log. Returns a warning whenever the
 * address is not loopback, because the dashboard has no authentication.
 */
export function describeListenAddress(
  address: string,
  port: number,
): { message: string; warning?: string } {
  const url = formatListenUrl(address, port);
  if (isLoopbackAddress(address)) {
    return { message: `durable-agents dashboard listening on ${url}` };
  }
  const allInterfaces = isUnspecifiedAddress(address);
  const scope = allInterfaces
    ? `on ALL network interfaces (${address})`
    : `on non-loopback address ${address}`;
  return {
    message: `durable-agents dashboard listening on ${url}${allInterfaces ? ' (all interfaces)' : ''}`,
    warning:
      `WARNING: the durable-agents dashboard is listening ${scope} and has NO authentication. ` +
      'Anyone who can reach this port can read run data and the live event stream. ' +
      'Bind to 127.0.0.1 (the default), or restrict access with a firewall or an authenticating reverse proxy.',
  };
}
