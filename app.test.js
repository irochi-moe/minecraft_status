const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const dns = require('node:dns');
const http = require('node:http');
const net = require('node:net');
const { once } = require('node:events');
const { after, before, mock, test } = require('node:test');
const handler = require('./api/index.js');
const { fetchStatus } = handler;

// Fake DNS for *.test names. 192.0.2.0/24 is public but unroutable, so connections there can only time out.
const A = {
  'v6-loopback.test': '::1',
  'v6-ula.test': 'fd00::1',
  'v6-link.test': 'fe80::1',
  'v4-mapped.test': '::ffff:127.0.0.1',
  'rebind.test': '192.0.2.1',
  'srv-target.test': '192.0.2.2',
  'srv-backup.test': '192.0.2.3',
  'srv-hang.test': '10.0.0.1',
};
const SRV = {
  '_minecraft._tcp.srv-only.test': [
    { name: 'srv-backup.test', port: 25598, priority: 10, weight: 0 },
    { name: 'srv-target.test', port: 25599, priority: 0, weight: 0 },
  ],
  '_minecraft._tcp.srv-private.test': [{ name: 'localhost', port: 25565, priority: 0, weight: 0 }],
  '_minecraft._tcp.srv-zero.test': [{ name: 'srv-target.test', port: 0, priority: 0, weight: 0 }],
};
const notFound = () => Object.assign(new Error('fake DNS'), { code: 'ENOTFOUND' });
const lookups = [];
const hiddenLookups = [];

let server;
before(async () => {
  const realLookup = dns.promises.lookup;
  mock.method(dns.promises, 'lookup', async (host, options) => {
    if (!host.endsWith('.test')) return realLookup(host, options);
    lookups.push(host);
    if (host === 'hang.test') return new Promise(() => {});
    if (!A[host]) throw notFound();
    return { address: A[host], family: net.isIP(A[host]) };
  });
  mock.method(dns.promises, 'resolveSrv', async (name) =>
    name.includes('srv-hang') ? new Promise(() => {}) : (SRV[name] ?? Promise.reject(notFound())),
  );
  // net and dgram resolve names via the callback API; aim it at 127.0.0.1 so an unchecked lookup hits the mocks
  const realCallbackLookup = dns.lookup;
  mock.method(dns, 'lookup', (host, options, callback) => {
    if (!host.endsWith('.test')) return realCallbackLookup(host, options, callback);
    hiddenLookups.push(host);
    const cb = typeof options === 'function' ? options : callback;
    process.nextTick(() => (options?.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4)));
  });
  server = http.createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
});
after(() => server.close());

const get = (path) =>
  new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port: server.address().port, path }, (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(body) }));
      })
      .on('error', reject);
  });

const varInt = (n) => {
  const bytes = [];
  do bytes.push((n & 0x7f) | (n > 0x7f ? 0x80 : 0));
  while ((n >>>= 7));
  return Buffer.from(bytes);
};
const frame = (body) => Buffer.concat([varInt(body.length), body]);
const statusPacket = (json) =>
  frame(Buffer.concat([Buffer.from([0]), varInt(Buffer.byteLength(json)), Buffer.from(json)]));
const STATUS = JSON.stringify({
  version: { name: '1.21', protocol: 767 },
  players: { max: 20, online: 1 },
  description: [{ text: 'Hello ', extra: ['§x§f§f§0§0§0§0Wor'] }, '§ald'],
});
const pong = (text) => {
  const head = Buffer.alloc(35);
  head[0] = 0x1c;
  head.writeUInt16BE(Buffer.byteLength(text), 33);
  return Buffer.concat([head, Buffer.from(text)]);
};
const PONG = 'MCPE;Bedrock §gServer;712;1.21.20;3;10;123456;Sub MOTD;Survival;1;19132;19133;';

async function javaServer(t, onConnection, port = 0) {
  const tcp = net.createServer((socket) => {
    socket.on('error', () => {});
    onConnection(socket);
  });
  tcp.listen(port, '127.0.0.1');
  await once(tcp, 'listening');
  t.after(() => tcp.close());
  return tcp.address().port;
}
// Vanilla servers echo the ping packet back as the pong
const answerStatus = (json) => (socket) =>
  socket.once('data', () => {
    socket.write(statusPacket(json));
    socket.once('data', (ping) => socket.write(ping));
  });

async function bedrockServer(t, reply) {
  const udp = dgram.createSocket('udp4');
  udp.on('message', (msg, peer) => reply && udp.send(reply, peer.port, peer.address));
  udp.bind(0, '127.0.0.1');
  await once(udp, 'listening');
  t.after(() => udp.close());
  return udp.address().port;
}

const at = (port) => ({ host: 'mock.test', port, address: '127.0.0.1', family: 4 });
const nowhere = { host: 'none.test', port: 1, code: 'ENOTFOUND' };
const deadline = (ms = 2000) => AbortSignal.timeout(ms);
const elapsed = async (promise) => {
  const start = Date.now();
  return [await promise, Date.now() - start];
};

test('Java-only server answers without waiting for the Bedrock timeout', async (t) => {
  let handshake;
  const port = await javaServer(t, (socket) =>
    socket.once('data', (data) => {
      handshake = data;
      socket.write(statusPacket(STATUS));
      socket.once('data', (ping) => socket.write(ping));
    }),
  );
  const silentUdp = await bedrockServer(t, null);
  const [result, ms] = await elapsed(fetchStatus(at(port), at(silentUdp), deadline(3000)));
  assert.ok(ms < 500, `took ${ms} ms`);
  assert.equal(result.online, true);
  assert.equal(result.bedrock, false);
  assert.equal(result.motd, 'Hello World');
  assert.deepEqual(result.players, { max: 20, online: 1 });
  assert.ok(handshake.includes('mock.test'), 'handshake carries the hostname, not the IP');
  await new Promise((resolve) => setTimeout(resolve, 50)); // dgram close() completes on a later loop turn
  const udpHandles = process.getActiveResourcesInfo().filter((name) => name === 'UDPWrap');
  assert.equal(udpHandles.length, 1, 'only the mock UDP server is left; the losing Bedrock probe was closed');
});

test('negative VarInt length fails instead of looping forever', async (t) => {
  const port = await javaServer(t, (socket) => socket.write(Buffer.from([0xfb, 0xff, 0xff, 0xff, 0x0f])));
  const result = await fetchStatus(at(port), nowhere, deadline());
  assert.equal(result.code, 'INVALID_RESPONSE');
});

test('oversized responses and unexpected packet ids are INVALID_RESPONSE', async (t) => {
  // Over the vanilla client's limit of 32767 chars (at most ~96 KB of UTF-8)
  const oversized = statusPacket(JSON.stringify({ favicon: 'x'.repeat(200 * 1024) }));
  for (const reply of [oversized, frame(Buffer.from([0x01, 0x00]))]) {
    const port = await javaServer(t, (socket) => socket.once('data', () => socket.write(reply)));
    const result = await fetchStatus(at(port), nowhere, deadline());
    assert.equal(result.code, 'INVALID_RESPONSE');
  }
});

test('the largest status the vanilla client accepts is still read', async (t) => {
  const port = await javaServer(t, answerStatus(JSON.stringify({ favicon: '한'.repeat(32700) })));
  const result = await fetchStatus(at(port), nowhere, deadline());
  assert.equal(result.online, true);
});

test('an offline host fails fast instead of waiting for the deadline', async () => {
  const udp = dgram.createSocket('udp4');
  udp.bind(0, '127.0.0.1');
  await once(udp, 'listening');
  const { port } = udp.address();
  udp.close();
  const [result, ms] = await elapsed(fetchStatus(at(port), at(port), deadline(3000)));
  assert.equal(result.online, false);
  assert.ok(ms < 500, `took ${ms} ms`);
});

test('server closing without a status resolves at once', async (t) => {
  const port = await javaServer(t, (socket) => socket.end());
  const [result, ms] = await elapsed(fetchStatus(at(port), nowhere, deadline()));
  assert.equal(result.online, false);
  assert.ok(ms < 500, `took ${ms} ms`);
});

test('status followed by close, without a pong, is online', async (t) => {
  const port = await javaServer(t, (socket) => socket.once('data', () => socket.end(statusPacket(STATUS))));
  const result = await fetchStatus(at(port), nowhere, deadline());
  assert.equal(result.online, true);
  assert.equal(result.ping, null);
});

test('ping is the ping/pong round trip, as in the game client, not the status download time', async (t) => {
  const port = await javaServer(t, (socket) =>
    socket.once('data', () => {
      setTimeout(() => socket.write(statusPacket(STATUS)), 300);
      socket.once('data', (ping) => setTimeout(() => socket.write(ping), 100));
    }),
  );
  const result = await fetchStatus(at(port), nowhere, deadline());
  assert.equal(result.online, true);
  assert.ok(result.ping >= 90 && result.ping < 250, `ping ${result.ping} ms`);
});

test('a server dripping bytes is cut off at the overall deadline', async (t) => {
  const port = await javaServer(t, (socket) => {
    socket.write(varInt(1000));
    const timer = setInterval(() => socket.write('x'), 50);
    socket.on('close', () => clearInterval(timer));
  });
  const [result, ms] = await elapsed(fetchStatus(at(port), nowhere, deadline(300)));
  assert.equal(result.code, 'ETIMEDOUT');
  assert.ok(ms < 600, `took ${ms} ms`);
});

test('deeply nested description does not crash the process', async (t) => {
  const depth = 50000;
  const port = await javaServer(
    t,
    answerStatus(`{"description":${'{"extra":['.repeat(depth)}"x"${']}'.repeat(depth)}}`),
  );
  const result = await fetchStatus(at(port), nowhere, deadline());
  assert.equal(result.code, 'INVALID_RESPONSE');
});

test('malformed status JSON is INVALID_RESPONSE', async (t) => {
  for (const json of ['not json', 'null']) {
    const port = await javaServer(t, answerStatus(json));
    const result = await fetchStatus(at(port), nowhere, deadline());
    assert.equal(result.code, 'INVALID_RESPONSE', json);
  }
});

test('Bedrock server is reported when Java is refused', async (t) => {
  const port = await bedrockServer(t, pong(PONG));
  const result = await fetchStatus(at(port), at(port), deadline());
  assert.equal(result.online, true);
  assert.equal(result.bedrock, true);
  assert.deepEqual(result.version, { name: '1.21.20', protocol: 712 });
  assert.deepEqual(result.players, { online: 3, max: 10 });
  assert.equal(result.motd, 'Bedrock Server Sub MOTD');
  assert.equal(result.gamemode, 'Survival');
  assert.equal(result.serverId, '123456');
});

test('port 19132 prefers Bedrock when both answer', async (t) => {
  const bedrockPort = await bedrockServer(t, pong(PONG));
  const javaPort = await javaServer(t, answerStatus(STATUS), 19132).catch(() => null);
  if (!javaPort) return t.skip('TCP 19132 is busy');
  const result = await fetchStatus(at(javaPort), at(bedrockPort), deadline());
  assert.equal(result.bedrock, true);
});

test('every result has the same fields', async (t) => {
  const javaPort = await javaServer(t, answerStatus(STATUS));
  const bedrockPort = await bedrockServer(t, pong(PONG));
  const java = await fetchStatus(at(javaPort), nowhere, deadline());
  const bedrock = await fetchStatus(nowhere, at(bedrockPort), deadline());
  const error = await fetchStatus(nowhere, nowhere, deadline());
  assert.equal(java.online && bedrock.online && !error.online, true);
  assert.deepEqual(Object.keys(bedrock).sort(), Object.keys(java).sort());
  assert.deepEqual(Object.keys(error).sort(), Object.keys(java).sort());
});

test('GET // answers 400 and the server keeps running', async () => {
  assert.equal((await get('//')).status, 400);
  assert.equal((await get('/')).status, 400);
});

test('invalid ports are rejected', async () => {
  for (const port of ['abc', '99999', '25565abc', '0', '', '+25565', '-5', '25565:1'])
    assert.equal((await get(`/example.test:${port}`)).status, 400, port);
});

test('private and special addresses are refused', async () => {
  const hosts = ['localhost', '127.0.0.1', '0.0.0.0', '10.0.0.1', '100.64.0.1', '169.254.169.254'];
  hosts.push('224.0.0.1', '255.255.255.255', 'v6-loopback.test', 'v6-ula.test', 'v6-link.test', 'v4-mapped.test');
  hosts.push('srv-private.test');
  for (const host of hosts) assert.equal((await get(`/${host}`)).status, 403, host);
});

test('a failed DNS lookup is not retried at connect time', async (t) => {
  let connections = 0;
  const port = await javaServer(t, () => connections++);
  const { body } = await get(`/nxdomain.test:${port}`);
  assert.equal(body.online, false);
  assert.equal(body.code, 'ENOTFOUND');
  assert.equal(connections, 0);
});

test('connects to the checked address with one lookup per host', async (t) => {
  let connections = 0;
  const port = await javaServer(t, () => connections++);
  const { body } = await get(`/rebind.test:${port}`);
  assert.equal(body.online, false);
  assert.equal(connections, 0);
  assert.deepEqual(
    lookups.filter((host) => host === 'rebind.test'),
    ['rebind.test'],
  );
  assert.deepEqual(hiddenLookups, []);
});

test('SRV-only domain uses the lowest-priority SRV target', async () => {
  const { status, body } = await get('/srv-only.test');
  assert.equal(status, 200);
  assert.equal(body.host, 'srv-target.test');
  assert.equal(body.port, 25599);
  assert.deepEqual(body.srv, { host: 'srv-target.test', port: 25599 });
});

test('a DNS lookup that never answers still gets a response at the deadline', async () => {
  const [{ status, body }, ms] = await elapsed(get('/hang.test:25565'));
  assert.equal(status, 200);
  assert.equal(body.code, 'ETIMEDOUT');
  assert.ok(ms < 3500, `took ${ms} ms`);
});

test('a stalled SRV query falls back to the A record instead of using up the deadline', async () => {
  const [{ status }, ms] = await elapsed(get('/srv-hang.test'));
  assert.equal(status, 403, 'the A record (10.0.0.1) was reached and checked');
  assert.ok(ms < 2000, `took ${ms} ms`);
});

test('SRV record with port 0 does not crash the process', async () => {
  const { status, body } = await get('/srv-zero.test');
  assert.equal(status, 200);
  assert.equal(body.online, false);
});

test('200 responses are CDN-cacheable, 4xx are not', async () => {
  assert.equal(
    (await get('/nxdomain.test')).headers['cache-control'],
    'public, s-maxage=30, stale-while-revalidate=30',
  );
  assert.equal((await get('/')).headers['cache-control'], undefined);
});
