import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import { setupPage } from './setup-page.mjs';

const MAX_BODY = 8192;
const MAX_OUTPUT = 4000;
const home = readFileSync(new URL('./index.html', import.meta.url));
const readme = setupPage();

/** Bound bytes before parsing, including chunked requests without Content-Length. */
async function readBounded(stream, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      stream.resume();
      throw new Error('body_limit');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const matches = (actual, expected) => {
  const left = Buffer.from(actual ?? '');
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
};

/**
 * A single-turn, tool-free assistant. Provider destinations are fixed or
 * restricted to Azure OpenAI resource origins, never caller-controlled URLs.
 * Tests substitute only the fetch boundary; runtime has no mock-success mode.
 */
export function createApp({ env = process.env, fetchImpl = fetch, timeoutMs = 10_000, credential } = {}) {
  const token = env.APP_API_TOKEN ?? '';
  const azure = env.MODEL_SERVICE === 'azure-openai';
  const key = (azure ? env.AZURE_OPENAI_API_KEY : env.OPENAI_API_KEY) ?? '';
  const authMode = env.AZURE_OPENAI_AUTH_MODE ?? 'managed-identity';
  const managedIdentity = azure && authMode === 'managed-identity';
  const invalidAuth = azure && (!['managed-identity', 'api-key'].includes(authMode) || (managedIdentity && !!key.trim()));
  const model = (azure ? env.AZURE_OPENAI_DEPLOYMENT : env.OPENAI_MODEL) ?? '';
  let modelUrl = azure ? null : 'https://api.openai.com/v1/responses';
  let invalidEndpoint = false;
  if (azure && env.AZURE_OPENAI_ENDPOINT) {
    try {
      const endpoint = new URL(env.AZURE_OPENAI_ENDPOINT);
      if (endpoint.protocol !== 'https:' || endpoint.port || endpoint.username || endpoint.password
        || !['/', '/openai/v1/'].includes(endpoint.pathname) || endpoint.search || endpoint.hash
        || !/^[a-z0-9][a-z0-9-]*\.openai\.azure\.com$/.test(endpoint.hostname)) {
        throw new Error('invalid_endpoint');
      }
      modelUrl = `${endpoint.origin}/openai/v1/responses`;
    } catch {
      invalidEndpoint = true;
    }
  }
  const origin = env.PUBLIC_ORIGIN ? new URL(env.PUBLIC_ORIGIN) : null;
  if (origin && (origin.protocol !== 'https:' || origin.origin !== env.PUBLIC_ORIGIN)) {
    throw new Error('PUBLIC_ORIGIN must be an exact HTTPS origin');
  }
  const origins = new Set(['http://localhost:8080', 'http://127.0.0.1:8080', ...(origin ? [origin.origin] : [])]);
  let active = 0;
  let outcome = 'not_checked';
  let checkedAt = 0;
  const setup = () => {
    const code = token.length < 32 ? 'app_auth_not_configured'
      : invalidEndpoint || invalidAuth ? 'model_configuration_invalid'
      : !['openai', 'azure-openai'].includes(env.MODEL_SERVICE) || !modelUrl || (!managedIdentity && !key.trim()) || !model.trim()
        ? 'model_not_configured'
        : Date.now() - checkedAt > 300_000 ? 'not_checked' : outcome;
    return { code, setupUrl: './README.md#setup', lastCheckedAt: checkedAt || null };
  };
  const send = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const server = createServer(async (req, res) => {
    if (req.headers.origin !== undefined && !origins.has(req.headers.origin)) {
      return send(res, 403, { error: 'untrusted_origin' });
    }
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end('OK\n');
    }
    if (req.method === 'GET' && req.url === '/README.md') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'" });
      return res.end(readme);
    }
    if (req.method === 'GET' && (req.url === '/api/setup' || req.url === '/ready')) {
      const state = setup();
      return send(res, req.url === '/ready' && state.code !== 'response_verified' ? 503 : 200, state);
    }
    if (req.method === 'GET' && req.url.split('?')[0] === '/') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      });
      return res.end(home);
    }
    if (req.url !== '/agent') return send(res, 404, { error: 'not_found' });
    if (req.method !== 'POST') return send(res, 405, { error: 'method_not_allowed' });
    if (token.length < 32) return send(res, 503, { error: 'app_auth_not_configured' });
    if (!matches(req.headers.authorization, `Bearer ${token}`)) {
      return send(res, 401, { error: 'unauthorized' });
    }
    if (invalidAuth || !['openai', 'azure-openai'].includes(env.MODEL_SERVICE) || !modelUrl || (!managedIdentity && !key.trim()) || !model.trim()) {
      return send(res, 503, { error: 'model_not_configured' });
    }
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
      return send(res, 415, { error: 'expected_json' });
    }
    if (active >= 4) return send(res, 429, { error: 'busy' });
    active++;
    const controller = new AbortController();
    let timer;
    let failure = 'model_response_failed';
    let accessToken = '';
    const disconnected = () => { if (!res.writableEnded) controller.abort(); };
    res.on('close', disconnected);
    try {
      let input;
      try {
        input = JSON.parse(await readBounded(req, MAX_BODY));
      } catch {
        return send(res, 400, { error: 'invalid_or_oversized_json' });
      }
      if (!input || Object.keys(input).length !== 1 || typeof input.message !== 'string'
        || !input.message.trim() || input.message.length > 2000) {
        return send(res, 400, { error: 'message_must_be_1_to_2000_characters' });
      }
      timer = setTimeout(() => controller.abort(), timeoutMs);
      if (managedIdentity) {
        failure = 'model_access_denied';
        if (!credential) {
          const { ManagedIdentityCredential } = await import('@azure/identity');
          credential = new ManagedIdentityCredential(env.AZURE_CLIENT_ID ? { clientId: env.AZURE_CLIENT_ID } : {});
        }
        const acquired = await credential.getToken('https://cognitiveservices.azure.com/.default', { abortSignal: controller.signal });
        if (!acquired?.token) throw new Error('identity_token_unavailable');
        accessToken = acquired.token;
        failure = 'model_response_failed';
      }
      const response = await fetchImpl(modelUrl, {
        method: 'POST',
        headers: { ...(azure && !managedIdentity ? { 'api-key': key } : { Authorization: `Bearer ${managedIdentity ? accessToken : key}` }), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model, input: input.message,
          instructions: 'You are a concise development assistant. Answer in plain text. Do not request secrets.',
          ...(azure ? { reasoning: { effort: 'none' } } : {}),
          max_output_tokens: 1024, store: false, stream: false, tools: [],
        }),
        signal: controller.signal, redirect: 'error',
      });
      if (!response.ok) {
        failure = response.status === 404 ? 'model_missing'
          : [401, 403].includes(response.status) ? 'model_access_denied'
            : response.status === 429 ? 'provider_limit' : 'provider_unavailable';
        throw new Error('upstream_failed');
      }
      // Node Readable.fromWeb permits the same byte cap for the provider response.
      const { Readable } = await import('node:stream');
      const result = JSON.parse(await readBounded(Readable.fromWeb(response.body), 65_536));
      if (result.status !== 'completed' || !Array.isArray(result.output)) throw new Error('incomplete');
      const parts = result.output.filter((item) => item.type === 'message' && item.role === 'assistant')
        .flatMap((item) => item.content ?? []).filter((item) => item.type === 'output_text');
      if (parts.some((item) => typeof item.text !== 'string')) throw new Error('invalid_output');
      const text = parts.map((item) => item.text).join('\n');
      if (!text.trim() || text.length > MAX_OUTPUT || (key && text.includes(key)) ||
        (accessToken && text.includes(accessToken)) || text.includes(token)) {
        throw new Error('invalid_output');
      }
      outcome = 'response_verified';
      checkedAt = Date.now();
      send(res, 200, { reply: text });
    } catch {
      outcome = controller.signal.aborted ? 'request_timeout' : failure;
      checkedAt = Date.now();
      if (!res.destroyed) send(res, controller.signal.aborted ? 504 : 502, {
        error: controller.signal.aborted ? 'request_timeout' : 'model_response_failed',
      });
    } finally {
      clearTimeout(timer);
      res.off('close', disconnected);
      active--;
    }
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createApp();
  server.listen(8080, '0.0.0.0');
  process.once('SIGTERM', () => server.close());
  process.once('SIGINT', () => server.close());
}
