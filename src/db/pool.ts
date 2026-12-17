import dns from 'dns';
import net from 'net';
import { Pool, QueryResult, QueryResultRow } from 'pg';
import { env } from '../config/env';

let pool: Pool | null = null;
let directPool: Pool | null = null;

const TRANSIENT_ERROR_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  '57P01',
]);

const dnsFallbackResolver = new dns.Resolver();
dnsFallbackResolver.setServers(['1.1.1.1', '8.8.8.8']);

const dnsCache = new Map<string, { address: string; family: number; expiresAt: number }>();

function normalizeDatabaseUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const sslMode = parsed.searchParams.get('sslmode');
    if (sslMode === 'prefer' || sslMode === 'require' || sslMode === 'verify-ca') {
      parsed.searchParams.set('sslmode', 'verify-full');
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

function resilientLookup(
  hostname: string,
  options: dns.LookupOneOptions | dns.LookupAllOptions,
  callback: (
    err: NodeJS.ErrnoException | null,
    address: string | dns.LookupAddress[],
    family?: number
  ) => void
) {
  const opts = typeof options === 'object' && options !== null ? options : {};
  const wantAll = Boolean((opts as dns.LookupAllOptions).all);

  dns.lookup(hostname, opts as dns.LookupOptions, (err, address, family) => {
    if (!err && address) {
      if (Array.isArray(address) && address[0]) {
        dnsCache.set(hostname, {
          address: address[0].address,
          family: address[0].family,
          expiresAt: Date.now() + 15 * 60 * 1000,
        });
      } else if (typeof address === 'string') {
        dnsCache.set(hostname, {
          address,
          family: family || 4,
          expiresAt: Date.now() + 15 * 60 * 1000,
        });
      }
      callback(null, address, family);
      return;
    }

    // Fallback to public DNS (1.1.1.1 / 8.8.8.8) if local OS/router DNS hiccups with ENOTFOUND/EAI_AGAIN
    dnsFallbackResolver.resolve4(hostname, (rErr, addresses) => {
      if (!rErr && addresses && addresses.length > 0) {
        const ip = addresses[0];
        dnsCache.set(hostname, {
          address: ip,
          family: 4,
          expiresAt: Date.now() + 15 * 60 * 1000,
        });
        if (wantAll) {
          callback(null, addresses.map((a) => ({ address: a, family: 4 })));
        } else {
          callback(null, ip, 4);
        }
        return;
      }

      const cached = dnsCache.get(hostname);
      if (cached && cached.expiresAt > Date.now()) {
        if (wantAll) {
          callback(null, [{ address: cached.address, family: cached.family }]);
        } else {
          callback(null, cached.address, cached.family);
        }
        return;
      }

      callback(err, '' as string, 4);
    });
  });
}

function createResilientStream(): net.Socket {
  const socket = new net.Socket();
  const origConnect = socket.connect.bind(socket);

  socket.connect = function patchedConnect(...args: unknown[]): net.Socket {
    if (typeof args[0] === 'number' && typeof args[1] === 'string') {
      const port = args[0];
      const host = args[1];
      const cb = typeof args[2] === 'function' ? (args[2] as () => void) : undefined;
      return origConnect(
        {
          port,
          host,
          family: 4,
          autoSelectFamily: false,
          lookup: resilientLookup as unknown as net.LookupFunction,
        } as net.TcpSocketConnectOpts,
        cb
      );
    }
    if (typeof args[0] === 'object' && args[0] !== null && !Array.isArray(args[0])) {
      const connectOpts: net.TcpSocketConnectOpts = {
        ...(args[0] as net.TcpSocketConnectOpts),
        family: 4,
        autoSelectFamily: false,
      };
      if (!connectOpts.lookup) {
        connectOpts.lookup = resilientLookup as unknown as net.LookupFunction;
      }
      const cb = typeof args[1] === 'function' ? (args[1] as () => void) : undefined;
      return origConnect(connectOpts, cb);
    }
    return (origConnect as (...a: unknown[]) => net.Socket)(...args);
  } as net.Socket['connect'];

  return socket;
}

function isTransientError(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  if (e?.code && TRANSIENT_ERROR_CODES.has(e.code)) return true;
  const msg = e?.message || '';
  return (
    msg.includes('Connection terminated') ||
    msg.includes('getaddrinfo ENOTFOUND') ||
    msg.includes('getaddrinfo EAI_AGAIN') ||
    msg.includes('timeout')
  );
}

/**
 * Pooled Neon connection (`DATABASE_URL`) for Express REST API request traffic.
 */
export function getPool(): Pool {
  if (!pool) {
    if (!env.databaseUrl) {
      throw new Error('DATABASE_URL is not configured.');
    }
    pool = new Pool({
      connectionString: normalizeDatabaseUrl(env.databaseUrl),
      max: 15,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 15000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10000,
      stream: createResilientStream,
    });

    pool.on('error', (err) => {
      console.error('Unexpected PostgreSQL pool error:', err.message);
    });
  }
  return pool;
}

/**
 * Direct/unpooled Neon connection (`DATABASE_URL_UNPOOLED`) for schema migrations
 * and session-level operations, falling back to `DATABASE_URL` when unset.
 */
export function getDirectPool(): Pool {
  if (!directPool) {
    const connStr = env.databaseUrlUnpooled || env.databaseUrl;
    if (!connStr) {
      throw new Error('DATABASE_URL_UNPOOLED or DATABASE_URL is not configured.');
    }
    directPool = new Pool({
      connectionString: normalizeDatabaseUrl(connStr),
      max: 5,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 15000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10000,
      stream: createResilientStream,
    });

    directPool.on('error', (err) => {
      console.error('Unexpected PostgreSQL direct pool error:', err.message);
    });
  }
  return directPool;
}

export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params: unknown[] = []
): Promise<QueryResult<T>> {
  const clientPool = getPool();
  const maxAttempts = 3;
  let lastErr: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await clientPool.query<T>(text, params);
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts && isTransientError(err)) {
        await new Promise((r) => setTimeout(r, attempt * 200));
        continue;
      }
      throw err;
    }
  }

  throw lastErr;
}

function classifyDatabaseHost(rawUrl: string): 'empty' | 'localhost' | 'neon' | 'invalid' | 'external' {
  if (!rawUrl) return 'empty';
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return 'localhost';
    if (host.endsWith('.neon.tech') || host.includes('neon.tech')) return 'neon';
    return 'external';
  } catch {
    return 'invalid';
  }
}

function formatSafeDbError(err: unknown): { code: string; reason: string } {
  const e = err as { code?: string; message?: string };
  const code = e?.code || 'UNKNOWN';
  const msg = e?.message || '';

  if (code === 'ECONNREFUSED') {
    return {
      code,
      reason: 'Connection refused by database port (check whether DATABASE_URL still points to localhost instead of Neon).',
    };
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return { code, reason: 'DNS lookup failed for database hostname.' };
  }
  if (code === 'ETIMEDOUT' || msg.includes('timeout') || msg.includes('Connection terminated')) {
    return { code, reason: 'TCP/SSL connection to PostgreSQL timed out.' };
  }
  if (code === '28P01' || msg.includes('password authentication failed')) {
    return { code, reason: 'PostgreSQL authentication failed (verify user/password in DATABASE_URL).' };
  }
  if (code === '3D000') {
    return { code, reason: 'Target PostgreSQL database name does not exist.' };
  }
  if (code === '42P01') {
    return { code, reason: 'Database connected, but required tables have not been migrated yet.' };
  }
  if (
    code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    msg.toLowerCase().includes('certificate')
  ) {
    return { code, reason: 'TLS/SSL certificate verification failed.' };
  }
  return { code, reason: `Database connection failed (${code}).` };
}

export async function checkDatabaseConnection(): Promise<{
  connected: boolean;
  error?: string;
  errorCode?: string;
  dbHostKind: string;
  reason?: string;
}> {
  const dbHostKind = classifyDatabaseHost(env.databaseUrl);
  if (!env.databaseUrl) {
    return {
      connected: false,
      error: 'DATABASE_URL is not set',
      errorCode: 'MISSING_ENV',
      dbHostKind,
      reason: 'DATABASE_URL environment variable is not configured on the server.',
    };
  }
  try {
    await query('SELECT 1 AS ok');
    return { connected: true, dbHostKind };
  } catch (err) {
    const safe = formatSafeDbError(err);
    return {
      connected: false,
      error: err instanceof Error ? err.message : 'Database connection failed',
      errorCode: safe.code,
      dbHostKind,
      reason: safe.reason,
    };
  }
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
  if (directPool) {
    await directPool.end();
    directPool = null;
  }
}
