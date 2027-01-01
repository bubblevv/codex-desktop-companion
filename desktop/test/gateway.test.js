'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const {DatabaseSync} = require('node:sqlite');
const {sanitizeRequestBody} = require('../../src/request-redaction');
const {RequestGateway, createSanitizingProxy, readProxyPort} = require('../gateway');

const fakePem = '-----' + 'BEGIN PRIVATE KEY-----\nFAKE_KEY_DATA_FOR_TEST_ONLY\n-----' + 'END PRIVATE KEY-----';
const fakeToken = 'sk-' + 'TESTONLY'.repeat(4);
const fakePassword = 'not-a-real-password-42';

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise(resolve => server.close(() => resolve()));
}

function request(port, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({hostname: '127.0.0.1', port, method: 'POST', path: '/responses?trace=1',
      headers: {'content-type': 'application/json', ...headers}}, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8')}));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('outbound request redaction removes private keys and secrets without breaking coding context', () => {
  const opaque = 'eyJ' + 'abc.def.ghi';
  const image = 'data:image/png;base64,AAAA';
  const request = {
    model: 'test-model',
    instructions: 'Use this token only in the test: ' + fakeToken,
    input: [
      {type: 'message', role: 'user', content: [
        {type: 'input_text', text: 'Keep C:\\workspace\\demo and user@example.com\n' + fakePem}
      ]},
      {type: 'function_call', call_id: 'call_1', name: 'write', arguments:
        JSON.stringify({password: fakePassword, api_key: fakeToken, path: 'C:\\workspace\\demo'})},
      {type: 'reasoning', encrypted_content: opaque},
      {type: 'message', role: 'user', content: [{type: 'input_image', image_url: image}]}
    ],
    messages: [{role: 'user', content: 'password=' + fakePassword + ' token=' + fakeToken}]
  };
  const result = sanitizeRequestBody(Buffer.from(JSON.stringify(request)));
  assert.equal(result.changed, true);
  assert.ok(result.redactions >= 4);
  const text = result.body.toString('utf8');
  assert.ok(!text.includes('FAKE_KEY_DATA_FOR_TEST_ONLY'));
  assert.ok(!text.includes('BEGIN PRIVATE KEY'));
  assert.ok(!text.includes(fakeToken));
  assert.ok(!text.includes(fakePassword));
  const parsed = JSON.parse(text);
  const visible = parsed.input[0].content[0].text;
  assert.ok(visible.includes('C:\\workspace\\demo'));
  assert.ok(visible.includes('user@example.com'));
  assert.ok(visible.includes('[redacted]'));
  const args = JSON.parse(parsed.input[1].arguments);
  assert.equal(args.password, '[redacted]');
  assert.equal(args.api_key, '[redacted]');
  assert.equal(args.path, 'C:\\workspace\\demo');
  assert.equal(parsed.input[2].encrypted_content, opaque);
  assert.equal(parsed.input[3].content[0].image_url, image);
  assert.ok(!parsed.instructions.includes(fakeToken));
});

test('requests without high-confidence secrets stay byte-for-byte unchanged', () => {
  const raw = Buffer.from(JSON.stringify({input: [{type: 'message', role: 'user',
    content: [{type: 'input_text', text: 'Read C:\\workspace\\demo and keep user@example.com'}]}]}));
  const result = sanitizeRequestBody(raw);
  assert.equal(result.changed, false);
  assert.equal(result.body, raw);
});

test('loopback proxy replaces secrets before the upstream sees them and streams SSE back', async t => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      seen.push({url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8')});
      res.writeHead(200, {'content-type': 'text/event-stream', 'cache-control': 'no-cache'});
      res.write('data: first\n\n');
      setTimeout(() => res.end('data: second\n\n'), 15);
    });
  });
  const upstreamPort = await listen(upstream);
  const stats = {};
  const proxy = createSanitizingProxy({upstreamPort, stats});
  const proxyPort = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });

  const requestBody = {input: [{type: 'message', role: 'user', content: [
    {type: 'input_text', text: fakePem + '\n' + fakeToken}
  ]}]};
  const response = await request(proxyPort, JSON.stringify(requestBody), {'x-test': 'keep'});
  assert.equal(response.status, 200);
  assert.match(response.headers['content-type'], /text\/event-stream/);
  assert.equal(response.body, 'data: first\n\ndata: second\n\n');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, '/responses?trace=1');
  assert.equal(seen[0].headers['x-test'], 'keep');
  assert.ok(!seen[0].body.includes('BEGIN PRIVATE KEY'));
  assert.ok(!seen[0].body.includes(fakeToken));
  assert.equal(stats.sanitized, 1);

  const zipped = zlib.gzipSync(Buffer.from(JSON.stringify({messages: [{role: 'user', content: 'token ' + fakeToken}]})));
  const compressed = await request(proxyPort, zipped, {'content-encoding': 'gzip'});
  assert.equal(compressed.status, 200);
  assert.equal(seen.length, 2);
  assert.equal(seen[1].headers['content-encoding'], undefined);
  assert.ok(!seen[1].body.includes(fakeToken));
  assert.ok(seen[1].body.includes('[redacted]'));
  assert.equal(stats.sanitized, 2);

  const rejected = await request(proxyPort, JSON.stringify(requestBody), {host: 'attacker.example'});
  assert.equal(rejected.status, 403);
  assert.equal(seen.length, 2);
});

test('unreadable JSON model requests never reach CC Switch uninspected', async t => {
  let forwarded = 0;
  const upstream = http.createServer((req, res) => { forwarded++; res.end('ok'); });
  const upstreamPort = await listen(upstream);
  t.after(() => close(upstream));
  const proxy = createSanitizingProxy({upstreamPort});
  const port = await listen(proxy);
  t.after(() => close(proxy));
  const compressed = await request(port, 'invalid compressed body', {'content-encoding': 'gzip'});
  const malformed = await request(port, '{"input":');
  assert.equal(forwarded, 0);
  assert.equal(compressed.status, 415);
  assert.equal(malformed.status, 400);
  assert.equal((await request(port, '{"input":"hello"}')).status, 200);
  assert.equal(forwarded, 1);
});

test('switching redaction off restores the route without cutting off a streaming reply', async t => {
  let finish;
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, {'content-type': 'text/event-stream'});
    res.write('data: first\n\n');
    finish = () => res.end('data: last\n\n');
  });
  const upstreamPort = await listen(upstream);
  t.after(() => { upstream.closeAllConnections(); return close(upstream); });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-stream-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const configFile = path.join(dir, 'config.toml');
  const original = 'openai_base_url = "http://127.0.0.1:' + upstreamPort + '/v1"\n';
  fs.writeFileSync(configFile, original);
  const gateway = new RequestGateway({configFile, port: 0, upstreamPort});
  t.after(() => gateway.stop());
  const status = await gateway.setEnabled(true);
  assert.equal(status.applied, true);
  const reply = await fetch('http://127.0.0.1:' + status.port + '/v1/responses', {
    method: 'POST', body: '{}', headers: {'content-type': 'application/json'}, signal: AbortSignal.timeout(5000)
  });
  assert.equal(reply.status, 200);
  await gateway.setEnabled(false);
  assert.equal(fs.readFileSync(configFile, 'utf8'), original);
  finish();
  assert.equal(await reply.text(), 'data: first\n\ndata: last\n\n');
});

test('disabling a starting gateway cannot leave a late listener or change the route', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-toggle-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const configFile = path.join(dir, 'config.toml');
  const original = 'openai_base_url = "http://127.0.0.1:15721/v1"\n';
  fs.writeFileSync(configFile, original);
  const gateway = new RequestGateway({configFile, port: 0, upstreamPort: 15721});
  t.after(() => gateway.stop());
  await Promise.all([gateway.setEnabled(true), gateway.setEnabled(false)]);
  assert.equal(gateway.status().running, false);
  assert.equal(fs.readFileSync(configFile, 'utf8'), original);
  assert.equal((await gateway.setEnabled(true)).applied, true);
  await gateway.setEnabled(false);
  assert.equal(fs.readFileSync(configFile, 'utf8'), original);
});

test('an occupied gateway port never redirects a different local API to CC Switch', async t => {
  const other = http.createServer();
  const port = await listen(other);
  t.after(() => close(other));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-other-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const configFile = path.join(dir, 'config.toml');
  const original = 'openai_base_url = "http://127.0.0.1:' + port + '/other"\n';
  fs.writeFileSync(configFile, original);
  const gateway = new RequestGateway({configFile, port, upstreamPort: 15721});
  t.after(() => gateway.stop());
  const status = await gateway.setEnabled(true);
  assert.equal(status.running, false);
  assert.equal(status.applied, false);
  assert.equal(fs.readFileSync(configFile, 'utf8'), original);
});

test('after a provider change disabling restores just the routes the gateway managed', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-providers-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const configFile = path.join(dir, 'config.toml');
  const original = 'model_provider="first"\n[model_providers.first]\nbase_url="http://127.0.0.1:15721/v1"\n' +
    '[model_providers.second]\nbase_url="http://127.0.0.1:15721/v2"\n';
  fs.writeFileSync(configFile, original);
  const gateway = new RequestGateway({configFile, port: 0, upstreamPort: 15721});
  t.after(() => gateway.stop());
  const {port} = await gateway.setEnabled(true);
  const unrelated = '[model_providers.other]\nbase_url="http://127.0.0.1:' + port + '/other"\n';
  const switchTo = name => fs.writeFileSync(configFile,
    fs.readFileSync(configFile, 'utf8').replace(/^model_provider=".+"[^\n]*/, 'model_provider="' + name + '"'));
  fs.appendFileSync(configFile, unrelated);
  switchTo('second');
  assert.equal(gateway.reconcile(), true);
  assert.ok(fs.readFileSync(configFile, 'utf8').includes(':' + port + '/v2'));
  switchTo('other');
  gateway.reconcile();
  await gateway.setEnabled(false);
  assert.equal(fs.readFileSync(configFile, 'utf8'), original.replace('"first"', '"other"') + unrelated);
});

test('gateway rewrites only the active CC Switch route, repairs overwrite and restores on exit', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pirten-gateway-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true, maxRetries: 4}));
  const configFile = path.join(root, 'config.toml'), stateFile = path.join(root, 'gateway.json');
  const original = ['# keep this comment', 'model_provider = "custom"', 'model = "gpt-test"', '',
    '[model_providers.custom]', 'name = "custom"', 'base_url = "http://127.0.0.1:15721/v1" # route',
    'wire_api = "responses"', '', '[features]', 'goals = true', ''].join('\r\n');
  fs.writeFileSync(configFile, original);
  const dbFile = path.join(root, 'cc-switch.db');
  const db = new DatabaseSync(dbFile);
  db.exec('CREATE TABLE proxy_config(app_type TEXT, listen_port INTEGER)');
  db.prepare("INSERT INTO proxy_config VALUES('codex',?)").run(15721);
  db.close();
  assert.equal(readProxyPort(dbFile), 15721);

  const gateway = new RequestGateway({configFile, stateFile, port: 0, upstreamPort: 15721});
  t.after(() => gateway.stop());
  await gateway.setEnabled(true);
  const status = gateway.status();
  assert.equal(status.running, true);
  assert.equal(status.applied, true);
  assert.ok(status.port > 0);
  const routed = fs.readFileSync(configFile, 'utf8');
  assert.ok(routed.includes('http://127.0.0.1:' + status.port + '/v1'));
  assert.ok(routed.includes('# keep this comment'));
  assert.ok(routed.includes('goals = true'));

  fs.writeFileSync(configFile, original);
  assert.equal(gateway.reconcile(), true);
  assert.ok(fs.readFileSync(configFile, 'utf8').includes('127.0.0.1:' + status.port + '/v1'));

  const direct = original.replace('http://127.0.0.1:15721/v1', 'https://relay.example/v1');
  fs.writeFileSync(configFile, direct);
  assert.equal(gateway.reconcile(), false);
  assert.equal(fs.readFileSync(configFile, 'utf8'), direct);

  fs.writeFileSync(configFile, original);
  gateway.stop();
  assert.equal(fs.readFileSync(configFile, 'utf8'), original);
});
