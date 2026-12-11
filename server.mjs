import http from "node:http";
import { readFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { gzipSync, brotliCompressSync, constants as zlibConstants } from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { handleBookingRequest } from "./lib/booking.mjs";

const PAGE_PATH = fileURLToPath(new URL("./public/index.html", import.meta.url));
const BODY_LIMIT = 4096;
const BODY_TIMEOUT_MS = 10000;
const RATE_WINDOW_MS = 60000;
const RATE_LIMIT = 120;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function configuredOrigin(env) {
  const value = env.PUBLIC_BASE_URL || env.RENDER_EXTERNAL_URL;
  if (!value) return null;
  let url;
  try { url = new URL(value); } catch { throw new Error("PUBLIC_BASE_URL or RENDER_EXTERNAL_URL must be an absolute HTTP(S) origin."); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
    throw new Error("PUBLIC_BASE_URL or RENDER_EXTERNAL_URL must contain only an HTTP(S) origin.");
  }
  return url.origin;
}

function bodyBuffer(request) {
  const length = request.headers["content-length"];
  if (length && (!/^\d+$/.test(length) || Number(length) > BODY_LIMIT)) {
    return Promise.reject(new HttpError(413, "Завеликий запит."));
  }
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    const cleanup = () => {
      clearTimeout(timer);
      request.off("data", onData); request.off("end", onEnd);
      request.off("aborted", onAborted); request.off("error", onError);
    };
    const fail = error => { cleanup(); request.pause(); reject(error); };
    const onData = chunk => {
      total += chunk.length;
      // Enforce the byte limit before storing a chunk or allocating a combined body.
      if (total > BODY_LIMIT) return fail(new HttpError(413, "Завеликий запит."));
      chunks.push(chunk);
    };
    const onEnd = () => { cleanup(); resolve(Buffer.concat(chunks, total)); };
    const onAborted = () => fail(new HttpError(400, "Запит перервано."));
    const onError = () => fail(new HttpError(400, "Не вдалося прочитати запит."));
    const timer = setTimeout(() => fail(new HttpError(408, "Час очікування запиту минув.")), BODY_TIMEOUT_MS);
    timer.unref();
    request.on("data", onData); request.on("end", onEnd);
    request.on("aborted", onAborted); request.on("error", onError);
  });
}

function sendJson(response, status, data, { close = false } = {}) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...(close ? { Connection: "close" } : {}),
  });
  response.end(JSON.stringify(data));
}


// Only content-hashed files in public/assets are eligible for public delivery.
// Request paths are matched against this fixed inventory, never resolved on disk.
function createStaticResponder() {
  const assetsPath = path.join(path.dirname(PAGE_PATH), 'assets');
  let inventory;
  const cache = new Map();
  const types = { '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.woff2': 'font/woff2' };
  async function assetFiles() {
    inventory ||= readdir(assetsPath, { withFileTypes: true }).then(entries => new Set(
      entries.filter(entry => entry.isFile() && /^(font|image)\.[a-f0-9]{12}\.(woff2|jpg|svg)$/.test(entry.name)).map(entry => entry.name)
    )).catch(error => { inventory = undefined; if (error.code === 'ENOENT') return new Set(); throw error; });
    return inventory;
  }
  function load(file) {
    if (!cache.has(file)) cache.set(file, readFile(file).then(bytes => {
      const representations = { identity: bytes };
      if (/\.(html|svg)$/.test(file)) {
        representations.br = brotliCompressSync(bytes, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } });
        representations.gzip = gzipSync(bytes, { level: 6 });
      }
      return Object.fromEntries(Object.entries(representations).map(([encoding, body]) => [encoding, {
        body, etag: '"' + createHash('sha256').update(body).digest('hex') + '"'
      }]));
    }).catch(error => { cache.delete(file); throw error; }));
    return cache.get(file);
  }
  return async (request, response, route, method) => {
    let file;
    const isPage = route === '/' || route === '/index.html';
    if (isPage) file = PAGE_PATH;
    else if (route.startsWith('/assets/')) {
      const name = route.slice('/assets/'.length);
      if ((await assetFiles()).has(name)) file = path.join(assetsPath, name);
    }
    if (!file) return false;
    if (method !== 'GET' && method !== 'HEAD') {
      response.setHeader('Allow', 'GET, HEAD');
      sendJson(response, 405, { ok: false }, { close: true });
      return true;
    }
    const variants = await load(file);
    const accepted = new Map();
    for (const part of String(request.headers['accept-encoding'] || '').split(',')) {
      const [name, ...parameters] = part.trim().toLowerCase().split(';');
      const parameter = parameters.map(item => item.trim()).find(item => item.startsWith('q='));
      const quality = parameter === undefined ? 1 : Number(parameter.slice(2));
      if (name) accepted.set(name, Number.isFinite(quality) && quality >= 0 && quality <= 1 ? quality : 0);
    }
    const quality = name => accepted.get(name) ?? (name === 'identity' ? (accepted.get('*') === 0 ? 0 : 1) : accepted.get('*') ?? 0);
    const encoding = ['br', 'gzip', 'identity'].filter(name => variants[name] && quality(name) > 0).sort((a, b) => quality(b) - quality(a))[0];
    if (!encoding) { sendJson(response, 406, { ok: false }); return true; }
    const { body, etag } = variants[encoding];
    const headers = {
      'Content-Type': types[path.extname(file)],
      'Cache-Control': isPage ? 'no-cache' : 'public, max-age=31536000, immutable',
      'Vary': 'Accept-Encoding',
      'ETag': etag,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      ...(encoding === 'identity' ? {} : { 'Content-Encoding': encoding }),
    };
    const validators = String(request.headers['if-none-match'] || '').split(',').map(value => value.trim().replace(/^W\//, ''));
    if (validators.includes('*') || validators.includes(etag)) {
      response.writeHead(304, headers);
      response.end();
    } else {
      response.writeHead(200, { ...headers, 'Content-Length': body.length });
      response.end(method === 'HEAD' ? undefined : body);
    }
    return true;
  };
}

export function createAppServer({ env = process.env, send = fetch } = {}) {
  const trustedOrigin = configuredOrigin(env);
  const production = env.NODE_ENV === "production" || env.RENDER === "true" || Boolean(env.RENDER_EXTERNAL_URL);
  const serveStatic = createStaticResponder();
  let requestWindow = { started: 0, count: 0 };
  const server = http.createServer({ maxHeaderSize: 16384 }, async (request, response) => {
    // Match a fixed allowlist against the raw path. Never resolve caller paths on disk.
    const rawTarget = request.url || "";
    const route = rawTarget.split("?")[0];
    const method = request.method || "GET";
    try {
      if (route === "/healthz") {
        if (method !== "GET" && method !== "HEAD") return sendJson(response, 405, { ok: false });
        response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
        return response.end(method === "HEAD" ? undefined : "ok\n");
      }
      if (await serveStatic(request, response, route, method)) return;
      if (route !== "/api/booking" && route !== "/api/booking/status") return sendJson(response, 404, { ok: false }, { close: true });

      let origin = trustedOrigin;
      if (!origin && !production) {
        const port = server.address()?.port;
        const localOrigins = [`http://localhost:${port}`, `http://127.0.0.1:${port}`, `http://[::1]:${port}`];
        origin = localOrigins.includes(request.headers.origin) ? request.headers.origin : localOrigins[0];
      }
      if (!origin) return sendJson(response, 503, { ok: false, ready: false, message: "Налаштуйте адресу сайту на сервері." }, { close: true });

      const headers = new Headers();
      // Host and proxy headers are intentionally excluded. No caller-controlled
      // CF-Connecting-IP or X-Forwarded-For is trusted as an end-user identity.
      for (const name of ["origin", "content-type"]) {
        if (typeof request.headers[name] === "string") headers.set(name, request.headers[name]);
      }
      let body;
      if (route === "/api/booking" && method === "POST" && headers.get("origin") === origin && headers.get("content-type")?.startsWith("application/json") && env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
        // A process-local global ceiling is safer than guessing trusted proxy hops.
        // It is not a distributed per-visitor IP limiter.
        const now = Date.now();
        if (now - requestWindow.started >= RATE_WINDOW_MS) requestWindow = { started: now, count: 0 };
        if (requestWindow.count >= RATE_LIMIT) {
          response.setHeader("Retry-After", "60");
          return sendJson(response, 429, { ok: false, message: "Забагато заявок. Спробуйте через хвилину." }, { close: true });
        }
        requestWindow.count++;
        body = await bodyBuffer(request);
      }
      const webRequest = new Request(origin + route, { method, headers, ...(body ? { body } : {}) });
      const result = await handleBookingRequest(webRequest, env, send);
      const responseHeaders = Object.fromEntries(result.headers);
      if (!request.complete) responseHeaders.Connection = "close";
      response.writeHead(result.status, responseHeaders);
      response.end(Buffer.from(await result.arrayBuffer()));
    } catch (error) {
      if (response.headersSent || response.destroyed) return response.destroy();
      // Do not log request bodies, Telegram credentials, or transport error URLs.
      const status = error instanceof HttpError ? error.status : 500;
      sendJson(response, status, { ok: false, message: error instanceof HttpError ? error.message : "Не вдалося обробити запит." }, { close: true });
    }
  });
  server.headersTimeout = 8000;
  server.requestTimeout = BODY_TIMEOUT_MS;
  server.keepAliveTimeout = 5000;
  server.maxRequestsPerSocket = 100;
  // Idle clients cannot hold a socket indefinitely, including incomplete bodies.
  server.setTimeout(60000, socket => socket.destroy());
  return server;
}

const directlyInvoked = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (directlyInvoked) {
  const port = Number(process.env.PORT || 10000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be an integer from 1 to 65535.");
  const server = createAppServer();
  server.listen(port, "0.0.0.0", () => console.log(`VeroMed server listening on port ${port}`));
}
