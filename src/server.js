'use strict';

const http = require('node:http');
const path = require('node:path');
const { Store, AppError } = require('./store');

const DEFAULT_MAX_CHUNK_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

function envInt(name, fallback) {
  const parsed = Number.parseInt(process.env[name] || '', 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function createServer(
  store,
  {
    logger = console,
    maxChunkBytes = envInt('MAX_CHUNK_BYTES', DEFAULT_MAX_CHUNK_BYTES),
    maxBodyBytes = envInt('MAX_BODY_BYTES', DEFAULT_MAX_BODY_BYTES),
  } = {}
) {
  const routes = [
    ['GET', /^\/healthz$/, health],
    ['POST', /^\/rounds$/, createRound],
    ['GET', /^\/rounds\/([^/]+)$/, getRound],
    ['POST', /^\/rounds\/([^/]+)\/chunks$/, ingestChunk],
    ['POST', /^\/rounds\/([^/]+)\/complete$/, completeRound],
    ['POST', /^\/rounds\/([^/]+)\/abort$/, abortRound],
    ['GET', /^\/images\/(.+)$/, getImage],
    ['POST', /^\/images\/(.+)\/suggestions\/([^/]+)\/adopt$/, adoptFromPath],
    ['POST', /^\/images\/(.+)\/adopt$/, adoptFromBody],
  ];

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const pathname = safeDecode(url.pathname);
      if (pathname === null) throw new AppError(400, 'bad_request', 'malformed URL path');

      let match = null;
      let handler = null;
      let pathMatched = false;
      for (const [method, pattern, fn] of routes) {
        const m = pattern.exec(pathname);
        if (!m) continue;
        pathMatched = true;
        if (method === req.method) {
          match = m;
          handler = fn;
          break;
        }
      }
      if (!handler) {
        throw pathMatched
          ? new AppError(405, 'method_not_allowed', `${req.method} is not allowed here`)
          : new AppError(404, 'not_found', 'no such endpoint');
      }

      const { status = 200, body } = await handler(
        store,
        req,
        match.slice(1),
        url.searchParams,
        { maxChunkBytes, maxBodyBytes }
      );
      sendJson(res, status, body);
    } catch (err) {
      const appErr = toHttpError(err);
      if (appErr.status >= 500) logger.error(err);
      // Never leave a connection dangling when a body was not fully read.
      if (!req.complete) req.resume();
      sendJson(res, appErr.status, {
        error: { code: appErr.code, message: appErr.message },
      });
    }
  });
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch (_) {
    return null;
  }
}

function sendJson(res, status, body) {
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': payload.length,
    connection: 'keep-alive',
  });
  res.end(payload);
}

function toHttpError(err) {
  if (err instanceof AppError) return err;
  if (err && err.code === 'ERR_BODY_TOO_LARGE') {
    return new AppError(413, 'chunk_too_large', err.message);
  }
  return new AppError(500, 'internal_error', 'internal server error');
}

function health() {
  return { body: { status: 'ok' } };
}

function createRound(store) {
  const round = store.startRound();
  return {
    status: 201,
    body: { round_id: round.id, status: round.status, received: round.received },
  };
}

function getRound(store, req, [rawId]) {
  const round = store.getRound(parseRoundId(rawId));
  if (!round) throw new AppError(404, 'round_not_found', `round ${rawId} does not exist`);
  return { body: { round_id: round.id, status: round.status, received: round.received } };
}

async function ingestChunk(store, req, [rawId], query, options) {
  const roundId = parseRoundId(rawId);
  const bytes = await readBody(req, options.maxChunkBytes);
  return { body: store.ingestChunk(roundId, bytes) };
}

async function completeRound(store, req, [rawId]) {
  const roundId = parseRoundId(rawId);
  return { body: store.completeRound(roundId) };
}

async function abortRound(store, req, [rawId]) {
  const roundId = parseRoundId(rawId);
  return { body: store.abortRound(roundId) };
}

async function getImage(store, req, [rawId], query) {
  const imageId = query.get('image_id') || rawId;
  if (!imageId) throw new AppError(400, 'bad_request', 'image_id is required');
  return { body: store.getImage(imageId) };
}

async function adoptFromPath(store, req, [imageId, rawIndex]) {
  return { body: store.adoptSuggestion(imageId, parseIndex(rawIndex)) };
}

async function adoptFromBody(store, req, [imageId], query, options) {
  const body = await readJsonBody(req, options.maxBodyBytes);
  const rawIndex = body && (body.index !== undefined ? body.index : body.suggestion_index);
  return { body: store.adoptSuggestion(imageId, parseIndex(rawIndex)) };
}

function parseRoundId(raw) {
  const id = /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(id) || id < 1) {
    throw new AppError(404, 'round_not_found', `round ${raw} does not exist`);
  }
  return id;
}

function parseIndex(raw) {
  const index = typeof raw === 'number' ? raw : /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new AppError(400, 'bad_request', 'suggestion index must be a non-negative integer');
  }
  return index;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    let failed = false;
    req.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > limit) {
        failed = true;
        const err = new Error(`request body exceeds ${limit} bytes`);
        err.code = 'ERR_BODY_TOO_LARGE';
        reject(err);
        return;
      }
      parts.push(chunk);
    });
    req.on('end', () => {
      if (!failed) resolve(Buffer.concat(parts, size));
    });
    req.on('error', (err) => {
      if (!failed) reject(err);
    });
  });
}

async function readJsonBody(req, limit) {
  const bytes = await readBody(req, limit);
  if (bytes.length === 0) return null;
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (_) {
    throw new AppError(400, 'invalid_utf8', 'request body is not valid UTF-8');
  }
  try {
    return JSON.parse(text);
  } catch (_) {
    throw new AppError(400, 'invalid_json', 'request body is not valid JSON');
  }
}

function main() {
  const port = Number.parseInt(process.env.PORT || '', 10) || 8080;
  const host = process.env.HOST || '0.0.0.0';
  const dbPath = process.env.DB_PATH || path.join(process.cwd(), 'data', 'prelabel.sqlite');

  const store = new Store(dbPath, {
    maxItemBytes: envInt('MAX_ITEM_BYTES', 1024 * 1024),
  });
  const server = createServer(store);
  server.listen(port, host, () => {
    console.log(`prelabel service listening on http://${host}:${port}`);
  });

  const shutdown = () => {
    server.close(() => {
      try {
        store.close();
      } finally {
        process.exit(0);
      }
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  return server;
}

if (require.main === module) main();

module.exports = { createServer };
