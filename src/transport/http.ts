/**
 * HTTP Transport Setup
 * 
 * Configures and starts HTTP/Streamable HTTP transport for MCP server
 * Integrates Koa REST API for vCon ingestion when enabled
 */

import http from 'http';
import Koa from 'koa';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { randomUUID } from 'crypto';
import {
  createRestApi,
  getAuthConfig,
  getRestApiConfig,
  isRestApiPath,
  validateHttpRequestAuth,
  type RestApiContext,
} from '../api/index.js';
import { logWithContext } from '../observability/instrumentation.js';
import { setupHttpMiddleware } from './middleware.js';

export interface HttpTransportConfig {
  port?: number;
  host?: string;
  stateless?: boolean;
  jsonOnly?: boolean;
  allowedHosts?: string[];
  allowedOrigins?: string[];
  dnsProtection?: boolean;
  /** REST API context (required to enable REST endpoints) */
  restApiContext?: RestApiContext;
}

/**
 * Create and configure HTTP transport
 */
export function createHttpTransport(config: HttpTransportConfig = {}) {
  const sessionIdGenerator = config.stateless
    ? undefined
    : () => randomUUID();

  return new StreamableHTTPServerTransport({
    sessionIdGenerator,
    enableJsonResponse: config.jsonOnly || false,
    allowedHosts: config.allowedHosts,
    allowedOrigins: config.allowedOrigins,
    enableDnsRebindingProtection: config.dnsProtection || false,
    onsessioninitialized: (sessionId) => {
      logWithContext('info', `HTTP session initialized: ${sessionId}`);
    },
    onsessionclosed: (sessionId) => {
      logWithContext('info', `HTTP session closed: ${sessionId}`);
    },
  });
}

/**
 * Start HTTP server with MCP transport and Koa REST API
 */
export async function startHttpServer(
  server: Server,
  transport: StreamableHTTPServerTransport,
  config: HttpTransportConfig = {}
): Promise<http.Server> {
  const port = config.port || parseInt(process.env.MCP_HTTP_PORT || '3000');
  const host = config.host || process.env.MCP_HTTP_HOST || '127.0.0.1';

  await server.connect(transport);

  // Create Koa REST API if context provided
  let koaApp: Koa | null = null;
  let koaCallback: ReturnType<Koa['callback']> | null = null;
  const restConfig = getRestApiConfig();

  if (config.restApiContext && restConfig.enabled) {
    koaApp = createRestApi(config.restApiContext);
    koaCallback = koaApp.callback();
    
    logWithContext('info', 'REST API enabled (Koa)', {
      base_path: restConfig.basePath,
      auth_required: process.env.API_AUTH_REQUIRED !== 'false',
    });
  }

  // MCP endpoint auth (same config as REST: API_KEYS, API_KEY_HEADER, API_AUTH_REQUIRED)
  const mcpAuthConfig = getAuthConfig();
  logWithContext('info', 'MCP HTTP endpoint auth', {
    auth_required: mcpAuthConfig.required,
    header: mcpAuthConfig.headerName,
    bearer_supported: true,
  });

  // Create HTTP server that routes between REST API and MCP
  const httpServer = http.createServer((req, res) => {
    const path = req.url?.split('?')[0] || '';

    // Route to Koa REST API if path matches
    if (koaCallback && isRestApiPath(path, restConfig.basePath)) {
      koaCallback(req, res);
      return;
    }

    // MCP path: validate auth (Authorization: Bearer <token> or configured header)
    const authResult = validateHttpRequestAuth(req, mcpAuthConfig);
    if (authResult.ok === false) {
      const { statusCode, body, wwwAuth } = authResult;
      res.writeHead(statusCode, {
        'Content-Type': 'application/json',
        ...(wwwAuth ? { 'WWW-Authenticate': wwwAuth } : {}),
      });
      res.end(JSON.stringify(body));
      return;
    }

    // Fall through to MCP transport
    setupHttpMiddleware(req, res, transport);
  });

  applyKeepAliveTimeouts(httpServer);

  // Setup server event handlers
  httpServer.on('error', (error) => {
    logWithContext('error', 'HTTP server error', {
      error_message: error.message,
      error_stack: error.stack,
    });
  });

  // Start listening
  return new Promise((resolve, reject) => {
    httpServer.listen(port, host, () => {
      logWithContext('info', 'HTTP MCP server started', {
        host,
        port,
        transport: 'http',
        rest_api: koaApp ? 'enabled' : 'disabled',
      });
      resolve(httpServer);
    });

    httpServer.on('error', reject);
  });
}

/** Default idle keep-alive window; Node's own default is 5 s. */
export const DEFAULT_KEEPALIVE_TIMEOUT_MS = 65_000;

/**
 * Keep idle client connections open longer than Node's 5 s default.
 *
 * The conserver writes every vCon through a pooled keep-alive session
 * (requests/urllib3) that never expires idle sockets itself. With a 5 s server
 * timeout, a write that reuses a socket just as Node closes it fails with
 * ConnectionResetError / RemoteDisconnected and is dead-lettered (CON-1487).
 * headersTimeout must exceed keepAliveTimeout or Node can drop a reused socket
 * before the next request's headers arrive.
 */
export function applyKeepAliveTimeouts(
  server: http.Server,
  keepAliveTimeoutMs: number = keepAliveTimeoutFromEnv()
): void {
  server.keepAliveTimeout = keepAliveTimeoutMs;
  server.headersTimeout = keepAliveTimeoutMs + 1_000;
}

function keepAliveTimeoutFromEnv(): number {
  const raw = process.env.MCP_HTTP_KEEPALIVE_TIMEOUT_MS;
  const n = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_KEEPALIVE_TIMEOUT_MS;
}

/**
 * Get HTTP transport configuration from environment
 */
export function getHttpTransportConfig(): HttpTransportConfig {
  return {
    port: parseInt(process.env.MCP_HTTP_PORT || '3000'),
    host: process.env.MCP_HTTP_HOST || '127.0.0.1',
    stateless: process.env.MCP_HTTP_STATELESS === 'true',
    jsonOnly: process.env.MCP_HTTP_JSON_ONLY === 'true',
    allowedHosts: process.env.MCP_HTTP_ALLOWED_HOSTS?.split(','),
    allowedOrigins: process.env.MCP_HTTP_ALLOWED_ORIGINS?.split(','),
    dnsProtection: process.env.MCP_HTTP_DNS_PROTECTION === 'true',
  };
}
