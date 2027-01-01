'use strict';

// Loopback-only request sanitizer placed between Codex and CC Switch. It sees
// plaintext model requests before CC Switch forwards them to Pirten.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const {once} = require('node:events');
const zlib = require('node:zlib');
const {DatabaseSync} = require('node:sqlite');
const {sanitizeRequestBody} = require('../src/request-redaction');

const MAX_BODY = 256 * 1024 * 1024;
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade']);

function sendJson(res, status, message, type = 'pirten_gateway_error') {
  if (res.headersSent) return res.destroy();
  const body = Buffer.from(JSON.stringify({error: {message, type}}), 'utf8');
  res.writeHead(status, {'content-type': 'application/json; charset=utf-8', 'content-length': body.length});
  res.end(body);
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = error => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) {
        const error = new Error('request body too large');
        error.code = 'TOO_LARGE';
        fail(error);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, size));
    });
    req.on('aborted', () => fail(Object.assign(new Error('client aborted'), {code: 'ABORTED'})));
    req.on('error', fail);
  });
}

function decodeRequestBody(raw, encoding) {
  const value = String(encoding || '').trim().toLowerCase();
  if (!value || value === 'identity') return raw;
  const options = {maxOutputLength: MAX_BODY};
  if (value === 'gzip' || value === 'x-gzip') return zlib.gunzipSync(raw, options);
  if (value === 'deflate') {
    try { return zlib.inflateSync(raw, options); }
    catch { return zlib.inflateRawSync(raw, options); }
  }
  if (value === 'br') return zlib.brotliDecompressSync(raw, options);
  if (value === 'zstd' && typeof zlib.zstdDecompressSync === 'function') return zlib.zstdDecompressSync(raw, options);
  throw Error('unsupported content encoding');
}

function inspectable(req) {
  if (!['POST', 'PUT', 'PATCH'].includes(req.method)) return false;
  const type = String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
  return type === 'application/json' || type.endsWith('+json');
}

function upstreamHeaders(source, upstreamPort, length, dropEncoding) {
  const headers = {...source};
  for (const name of HOP_BY_HOP) delete headers[name];
  delete headers['expect'];
  headers.host = '127.0.0.1:' + upstreamPort;
  if (length != null) {
    headers['content-length'] = String(length);
    delete headers['transfer-encoding'];
  }
  if (dropEncoding) delete headers['content-encoding'];
  return headers;
}

function allowedHost(value, port) {
  const host = String(value || '').trim().toLowerCase();
  return host === '127.0.0.1:' + port || host === 'localhost:' + port || host === '[::1]:' + port;
}

function createSanitizingProxy(options = {}) {
  const upstreamPort = () => typeof options.upstreamPort === 'function' ? options.upstreamPort() : options.upstreamPort;
  const stats = options.stats || {};
  stats.requests ??= 0;
  stats.sanitized ??= 0;
  stats.redactions ??= 0;
  stats.rejected ??= 0;
  stats.upstreamErrors ??= 0;
  stats.decodeErrors ??= 0;
  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => sendJson(res, 500, '本机请求脱敏代理发生内部错误。'));
  });
  server.on('clientError', (_, socket) => socket.destroy());
  server.stats = stats;

  function fail(req, res, error) {
    stats.upstreamErrors++;
    options.onError?.('未能连接 CC Switch 本地代理，请确认 CC Switch 正在运行。');
    if (res.headersSent) return res.destroy();
    if (error?.code === 'ECONNRESET' && req?.aborted) return;
    sendJson(res, 502, '未能连接 CC Switch 本地代理，请确认 CC Switch 正在运行。');
  }

  function relayResponse(upstream, res) {
    upstream.on('response', incoming => {
      if (res.destroyed) return incoming.destroy();
      res.writeHead(incoming.statusCode || 502, incoming.statusMessage || '', incoming.headers);
      res.flushHeaders();
      incoming.pipe(res);
      incoming.on('error', () => res.destroy());
    });
    upstream.on('error', error => fail(null, res, error));
  }

  function forwardBuffer(req, res, body, headers) {
    const upstream = http.request({
      hostname: '127.0.0.1', port: upstreamPort(), method: req.method, path: req.url, headers
    });
    relayResponse(upstream, res);
    upstream.end(body);
  }

  function forwardStream(req, res) {
    const port = upstreamPort();
    if (!port) return sendJson(res, 503, 'CC Switch 本地代理端口尚不可用。');
    const upstream = http.request({
      hostname: '127.0.0.1', port, method: req.method, path: req.url,
      headers: upstreamHeaders(req.headers, port)
    });
    relayResponse(upstream, res);
    req.on('aborted', () => upstream.destroy());
    req.pipe(upstream);
  }

  async function handle(req, res) {
    const localPort = server.address()?.port;
    if (!allowedHost(req.headers.host, localPort) || req.headers.origin || req.headers['sec-fetch-site']) {
      stats.rejected++;
      return sendJson(res, 403, '只接受来自本机 Codex 的请求。');
    }
    if (typeof req.url !== 'string' || !req.url.startsWith('/')) {
      stats.rejected++;
      return sendJson(res, 400, '请求路径无效。');
    }
    stats.requests++;
    const port = upstreamPort();
    if (!port) return sendJson(res, 503, 'CC Switch 本地代理端口尚不可用。');
    if (!inspectable(req)) return forwardStream(req, res);

    let raw;
    try {
      raw = await readBody(req);
    } catch (error) {
      if (error.code === 'TOO_LARGE') return sendJson(res, 413, '请求体超过本机脱敏代理的处理上限。');
      if (error.code === 'ABORTED') return res.destroy();
      return sendJson(res, 400, '无法读取模型请求。');
    }

    const encoding = req.headers['content-encoding'];
    let decoded;
    try {
      decoded = decodeRequestBody(raw, encoding);
    } catch (error) {
      stats.decodeErrors++;
      stats.rejected++;
      if (error.code === 'ERR_BUFFER_TOO_LARGE') return sendJson(res, 413, '模型请求解压后超过本机脱敏代理的处理上限。');
      return sendJson(res, 415, '本机脱敏代理无法解压模型请求，已停止转发。');
    }

    const result = sanitizeRequestBody(decoded);
    if (result.invalid) {
      stats.rejected++;
      return sendJson(res, 400, '本机脱敏代理无法解析模型请求的 JSON，已停止转发。');
    }
    if (result.changed) {
      stats.sanitized++;
      stats.redactions += result.redactions;
      stats.lastRedactionAt = Date.now();
      options.onSanitized?.({redactions: result.redactions, total: stats.redactions});
      return forwardBuffer(req, res, result.body,
        upstreamHeaders(req.headers, port, result.body.length, true));
    }
    return forwardBuffer(req, res, raw, upstreamHeaders(req.headers, port, raw.length, false));
  }

  return server;
}

function readProxyPort(file) {
  if (!file || !fs.existsSync(file)) return null;
  let db;
  try {
    db = new DatabaseSync(file, {readOnly: true, allowExtension: false});
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=100');
    const row = db.prepare("SELECT listen_port FROM proxy_config WHERE app_type='codex' LIMIT 1").get();
    const port = Number(row?.listen_port);
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

function linesOf(text) {
  return text.match(/[^\n]*\n|[^\n]+$/g) || [];
}

function headerName(line) {
  const match = /^\s*\[([^\[\]]+)\]\s*(?:#.*)?$/.exec(line.replace(/^\uFEFF/, ''));
  return match ? match[1].trim() : null;
}

function providerOf(header) {
  const match = /^model_providers\s*\.\s*(.+)$/i.exec(header);
  if (!match) return null;
  let name = match[1].trim();
  if ((name.startsWith('"') && name.endsWith('"')) || (name.startsWith("'") && name.endsWith("'"))) {
    name = name.slice(1, -1);
  }
  return name;
}

function findBaseUrl(text, targetProvider) {
  const lines = linesOf(text);
  let provider = '';
  let topLevelUrl = null;
  let firstHeader = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/^\uFEFF/, '');
    const header = headerName(line);
    if (header !== null) { firstHeader = i; break; }
    const name = /^\s*model_provider\s*=\s*["']([^"']+)["']/.exec(line);
    if (name) provider = name[1];
    const top = /^\s*(?:openai_base_url|base_url)\s*=\s*["']([^"']+)["']/.exec(line);
    if (top) topLevelUrl = {url: top[1], line: i, provider: ''};
  }
  if (targetProvider === '') return topLevelUrl;
  if (targetProvider !== undefined) provider = targetProvider;
  else if ((!provider || provider === 'openai') && topLevelUrl) return topLevelUrl;
  if (!provider) return null;
  for (let i = firstHeader; i < lines.length; i++) {
    const header = headerName(lines[i]);
    if (header === null || providerOf(header) !== provider) continue;
    for (let j = i + 1; j < lines.length; j++) {
      if (headerName(lines[j]) !== null) break;
      const match = /^\s*base_url\s*=\s*(["'])([^"']+)\1/.exec(lines[j].replace(/^\uFEFF/, ''));
      if (match) return {url: match[2], line: j, provider};
    }
  }
  return null;
}

function replaceBaseUrl(text, found, nextUrl) {
  const lines = linesOf(text);
  if (!found || found.line < 0 || found.line >= lines.length) return null;
  const next = lines[found.line].replace(found.url, nextUrl);
  if (next === lines[found.line]) return null;
  lines[found.line] = next;
  return lines.join('');
}

function loopbackPort(url) {
  const match = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)(?:[/?#]|$)/i.exec(url);
  return match ? Number(match[1]) : null;
}

function withPort(url, port) {
  return url.replace(/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+/i, 'http://127.0.0.1:' + port);
}

function atomicReplace(file, expected, next) {
  const tmp = path.join(path.dirname(file), '.' + path.basename(file) + '.pirten-' + process.pid + '-' + Date.now() + '.tmp');
  try {
    if (fs.readFileSync(file, 'utf8') !== expected) return false;
    fs.writeFileSync(tmp, next, {encoding: 'utf8', flag: 'wx'});
    if (fs.readFileSync(file, 'utf8') !== expected) {
      fs.unlinkSync(tmp);
      return false;
    }
    fs.renameSync(tmp, file);
    return true;
  } catch {
    try { fs.unlinkSync(tmp); } catch {}
    return false;
  }
}

class RequestGateway {
  constructor(options = {}) {
    this.configFile = options.configFile;
    this.dbFile = options.dbFile;
    this.stateFile = options.stateFile;
    this.requestedPort = options.port;
    this.knownUpstreamPort = options.upstreamPort || null;
    this.onSanitized = options.onSanitized;
    this.onError = options.onError;
    this.server = null;
    this.timer = null;
    this.upstreamPort = null;
    this.port = null;
    this.enabled = false;
    this.applied = false;
    this.routes = new Map();
    this.lastError = '';
    this.stats = {requests: 0, sanitized: 0, redactions: 0, rejected: 0, upstreamErrors: 0, decodeErrors: 0};
  }

  status() {
    return {
      running: !!this.server,
      applied: this.applied,
      port: this.port,
      upstreamPort: this.upstreamPort,
      error: this.lastError,
      requests: this.stats.requests,
      sanitized: this.stats.sanitized,
      redactions: this.stats.redactions
    };
  }

  reportError(message) {
    if (message === this.lastError) return;
    this.lastError = message;
    this.onError?.(message);
  }

  readState() {
    if (!this.stateFile) return null;
    try {
      const saved = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      const port = Number(saved?.upstreamPort);
      return Number.isInteger(port) && port > 0 && port < 65536
        ? {upstreamPort: port, proxyPort: saved.proxyPort} : null;
    } catch {
      return null;
    }
  }

  writeState(proxyPort) {
    if (!this.stateFile) return;
    const tmp = this.stateFile + '.' + process.pid + '.tmp';
    try {
      fs.mkdirSync(path.dirname(this.stateFile), {recursive: true});
      fs.writeFileSync(tmp, JSON.stringify({version: 1, proxyPort, upstreamPort: this.upstreamPort}),
        {encoding: 'utf8', flag: 'wx'});
      fs.renameSync(tmp, this.stateFile);
    } catch {
      try { fs.unlinkSync(tmp); } catch {}
    }
  }

  async setEnabled(enabled) {
    this.enabled = !!enabled;
    if (this.enabled) {
      this.starting ??= this.start().finally(() => { this.starting = null; });
    } else this.stop();
    if (this.starting) await this.starting;
    return this.status();
  }

  async start() {
    if (this.server) {
      this.reconcile();
      return this.status();
    }
    if (!this.configFile) return this.reportError('未找到 Codex 路由配置。');
    const saved = this.readState();
    const upstreamPort = this.knownUpstreamPort || readProxyPort(this.dbFile) || saved?.upstreamPort;
    if (!upstreamPort) return this.reportError('未检测到 CC Switch 的 Codex 本地代理端口，模型请求未切换。');
    this.upstreamPort = upstreamPort;
    let port = this.requestedPort;
    if (port == null) port = Number(process.env.PIRTEN_GATEWAY_PORT) || 15722;
    if (port && port === upstreamPort) port = upstreamPort + 1;
    this.port = port;
    const listener = createSanitizingProxy({
      upstreamPort,
      stats: this.stats,
      onSanitized: info => this.onSanitized?.(info),
      onError: message => this.reportError(message)
    });
    try {
      listener.listen(port, '127.0.0.1');
      await once(listener, 'listening');
    } catch (error) {
      if (!this.enabled) return this.status();
      this.reportError(error.code === 'EADDRINUSE'
        ? '本机脱敏端口 ' + port + ' 已被占用，模型请求未切换。'
        : '本机脱敏代理启动失败，模型请求未切换。');
      return this.status();
    }
    // An off click or process shutdown may have arrived while binding.
    if (!this.enabled) {
      listener.close();
      return this.status();
    }
    this.server = listener;
    this.lastError = '';
    this.port = listener.address().port;
    this.reconcile(saved?.proxyPort === this.port && saved.upstreamPort === upstreamPort);
    this.writeState(this.port);
    this.timer = setInterval(() => this.reconcile(), 1000);
    this.timer.unref?.();
    return this.status();
  }

  reconcile(recover = false) {
    this.applied = false;
    if (!this.server || !this.port || !this.upstreamPort) return false;
    try {
      const text = fs.readFileSync(this.configFile, 'utf8');
      const found = findBaseUrl(text);
      if (!found) return false;
      const currentPort = loopbackPort(found.url);
      if (currentPort === this.port) {
        // A previous instance may have exited without restoring its active route.
        if (recover) this.routes.set(found.provider, {
          proxy: found.url, original: withPort(found.url, this.upstreamPort)
        });
        this.applied = true;
        if (this.lastError.startsWith('无法')) this.lastError = '';
        return true;
      }
      if (currentPort !== this.upstreamPort) return false;
      const proxy = withPort(found.url, this.port);
      const next = replaceBaseUrl(text, found, proxy);
      if (!next || !atomicReplace(this.configFile, text, next)) {
        this.reportError('无法更新 Codex 路由配置，模型请求暂未进入本机脱敏。');
        return false;
      }
      this.routes.set(found.provider, {proxy, original: found.url});
      this.applied = true;
      if (this.lastError.startsWith('无法')) this.lastError = '';
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') { this.applied = false; return false; }
      this.reportError('无法更新 Codex 路由配置，模型请求暂未进入本机脱敏。');
      return false;
    }
  }

  restoreConfig() {
    if (!this.routes.size) return true;
    try {
      const text = fs.readFileSync(this.configFile, 'utf8');
      let next = text;
      // The active provider may have changed. Preserve edits made by the user.
      for (const [provider, route] of this.routes) {
        const found = findBaseUrl(next, provider);
        if (found?.url !== route.proxy) continue;
        next = replaceBaseUrl(next, found, route.original);
        if (!next) return false;
      }
      if (next !== text && !atomicReplace(this.configFile, text, next)) return false;
      this.routes.clear();
      return true;
    } catch {
      return false;
    }
  }

  stop() {
    this.enabled = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.server) {
      if (this.restoreConfig()) this.writeState(null);
      else this.reportError('无法恢复 Codex 本地路由，请检查配置后再发送请求。');
    }
    const server = this.server;
    this.server = null;
    this.applied = false;
    // Stop accepting new requests, but let an in-flight model reply finish.
    if (server) server.close(() => {});
  }
}

module.exports = {RequestGateway, createSanitizingProxy, readProxyPort,
  findBaseUrl, replaceBaseUrl, loopbackPort, withPort};
