const http = require('http');
const dns = require('dns').promises;
const net = require('net');
const dgram = require('dgram');
const { once } = require('events');
const { setTimeout: sleep } = require('timers/promises');

const DEFAULT_MC_PORT = 25565;
const DEFAULT_BEDROCK_PORT = 19132;
const PROTOCOL_VERSION = 47;

const BEDROCK_PING_PACKET = Buffer.from([
  0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0x00, 0xfe, 0xfe, 0xfe, 0xfe, 0xfd, 0xfd,
  0xfd, 0xfd, 0x12, 0x34, 0x56, 0x78, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
]);

const STATUS_REQUEST_PACKET = Buffer.from([0x01, 0x00]);

// BlockList also matches IPv4-mapped IPv6 (::ffff:a.b.c.d) against the IPv4 rules, so they need no rule of their own
const PRIVATE_RANGES =
  '0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 192.168.0.0/16 ' +
  '198.18.0.0/15 224.0.0.0/3 ::/96 fc00::/7 fe80::/10 ff00::/8';
const PRIVATE = new net.BlockList();
for (const [address, prefix] of PRIVATE_RANGES.split(' ').map((cidr) => cidr.split('/')))
  PRIVATE.addSubnet(address, Number(prefix), `ipv${net.isIP(address)}`);

const stripColorCodes = (text) => text.replace(/§[0-9a-z]/gi, '');

function parseDescription(node) {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(parseDescription).join('');
  return node ? parseDescription(node.text) + parseDescription(node.extra) : '';
}

function encodeVarInt(value) {
  const bytes = [];
  do {
    let temp = value & 0x7f;
    value >>>= 7;
    if (value !== 0) temp |= 0x80;
    bytes.push(temp);
  } while (value !== 0);
  return Buffer.from(bytes);
}

function decodeVarInt(buffer, offset = 0) {
  let value = 0,
    shift = 0,
    cur = offset,
    byte;
  do {
    if (cur >= buffer.length || shift >= 35) return null;
    byte = buffer[cur++];
    value |= (byte & 0x7f) << shift;
    shift += 7;
  } while (byte & 0x80);
  return { value, bytesRead: cur - offset };
}

function sendHandshake(socket, host, port) {
  const hostBuf = Buffer.from(host, 'utf8');
  const payload = Buffer.concat([
    encodeVarInt(0x00),
    encodeVarInt(PROTOCOL_VERSION),
    encodeVarInt(hostBuf.length),
    hostBuf,
    Buffer.from([(port >> 8) & 0xff, port & 0xff]),
    encodeVarInt(1),
  ]);
  socket.write(Buffer.concat([encodeVarInt(payload.length), payload, STATUS_REQUEST_PACKET]));
}

function sendPing(socket, timestamp) {
  const buf = Buffer.alloc(8);
  buf.writeBigInt64BE(BigInt(timestamp), 0);
  const body = Buffer.concat([encodeVarInt(0x01), buf]);
  socket.write(Buffer.concat([encodeVarInt(body.length), body]));
}

const result = (bedrock, { host, port, srv = null }, data) => ({
  online: false,
  bedrock,
  host,
  port,
  srv,
  ping: null,
  version: null,
  players: null,
  motd: null,
  favicon: null,
  gamemode: null,
  serverId: null,
  code: null,
  ...data,
});

function fetchJavaStatus(target, signal) {
  if (!target.address) return result(false, target, { code: target.code });
  return new Promise((resolve) => {
    let pingStart, status;
    let buffer = Buffer.alloc(0);
    const socket = net.createConnection({ host: target.address, port: target.port, signal }, () =>
      sendHandshake(socket, target.host, target.port),
    );
    const finish = (data) => {
      socket.destroy();
      resolve(result(false, target, data));
    };
    // Once the status is in, a missing pong only leaves ping null; the server is still online
    socket.on('error', (err) => finish(status ?? { code: signal.aborted ? 'ETIMEDOUT' : err.code }));
    socket.on('close', () => finish(status ?? { code: 'NOSTATUS' }));
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const len = decodeVarInt(buffer);
      // No real server sends more (vanilla clients reject over 32767 chars); larger replies only burn transfer quota
      if (buffer.length > 128 * 1024 || len?.value < 0) return finish(status ?? { code: 'INVALID_RESPONSE' });
      if (!len || buffer.length < len.bytesRead + len.value) return;
      const packet = buffer.subarray(len.bytesRead, len.bytesRead + len.value);
      buffer = buffer.subarray(len.bytesRead + len.value);
      // Same ping the game client shows; timing the status itself would include the server building it
      if (status) return finish(packet[0] === 0x01 ? { ...status, ping: Date.now() - pingStart } : status);
      // Status response: packet id 0, then the JSON as a VarInt-length-prefixed string
      const strLen = decodeVarInt(packet, 1);
      if (packet[0] !== 0x00 || !strLen) return finish({ code: 'INVALID_RESPONSE' });
      try {
        const json = JSON.parse(packet.toString('utf8', 1 + strLen.bytesRead, 1 + strLen.bytesRead + strLen.value));
        status = {
          online: true,
          version: json.version || null,
          players: json.players || null,
          motd: stripColorCodes(parseDescription(json.description)),
          favicon: json.favicon || null,
        };
      } catch {
        return finish({ code: 'INVALID_RESPONSE' });
      }
      pingStart = Date.now();
      sendPing(socket, pingStart);
    });
  });
}

function fetchBedrockStatus(target, signal) {
  if (!target.address) return result(true, target, { code: target.code });
  return new Promise((resolve) => {
    const startTime = Date.now();
    const socket = dgram.createSocket({ type: `udp${target.family}`, signal });
    const finish = (data) => {
      resolve(result(true, target, data));
      socket.close();
    };
    socket.on('close', () => resolve(result(true, target, { code: 'ETIMEDOUT' })));
    socket.on('error', (err) => finish({ code: err.code }));
    socket.on('message', (msg) => {
      const end = msg.length < 35 ? Infinity : 35 + msg.readUInt16BE(33);
      const parts = end > msg.length ? [] : msg.toString('utf8', 35, end).split(';');
      if (parts.length < 6) return finish({ code: 'INVALID_RESPONSE' });
      finish({
        online: true,
        ping: Date.now() - startTime,
        version: { name: parts[3] || 'Unknown', protocol: parseInt(parts[2], 10) || 0 },
        players: { online: parseInt(parts[4], 10) || 0, max: parseInt(parts[5], 10) || 0 },
        motd: stripColorCodes(parts[1] + (parts[7] ? ` ${parts[7]}` : '')),
        gamemode: parts[8] || null,
        serverId: parts[6] || null,
      });
    });
    // Connected, so the kernel drops datagrams from other senders and reports ICMP port-unreachable as an error
    socket.connect(target.port, target.address, (err) =>
      err ? finish({ code: err.code }) : socket.send(BEDROCK_PING_PACKET),
    );
  });
}

async function fetchStatus(java, bedrock, deadline) {
  const cancel = new AbortController();
  const signal = AbortSignal.any([deadline, cancel.signal]);
  const pending = [fetchJavaStatus(java, signal), fetchBedrockStatus(bedrock, signal)];
  if (java.port === DEFAULT_BEDROCK_PORT) pending.reverse();
  const preferred = await pending[0];
  const status = preferred.online ? preferred : await pending[1];
  cancel.abort();
  return status.online ? status : preferred;
}

const lookup = (host) => dns.lookup(host, { order: 'ipv4first' }).catch((err) => ({ code: err.code }));

// Resolves each host once; the sockets connect to these checked addresses, never to the name again.
async function resolveTargets(host, port) {
  const hostAddress = lookup(host);
  // A stalled SRV query must not use up the whole deadline: after 1 s, fall back to the A record
  const records = port
    ? []
    : await Promise.race([dns.resolveSrv(`_minecraft._tcp.${host}`), sleep(1000, [], { ref: false })]).catch(() => []);
  const [srv] = records
    .sort((a, b) => a.priority - b.priority)
    .map((record) => ({ host: record.name, port: record.port }));
  const java = { host, port: port || DEFAULT_MC_PORT, ...srv, srv };
  // Bedrock clients do not use SRV records
  const bedrock = { host, port: port && port !== DEFAULT_MC_PORT ? port : DEFAULT_BEDROCK_PORT };
  return [
    { ...java, ...(await (srv ? lookup(srv.host) : hostAddress)) },
    { ...bedrock, ...(await hostAddress) },
  ];
}

function sendJSON(res, code, data) {
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    ...(code === 200 && { 'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=30' }),
  });
  res.end(JSON.stringify(data));
}

async function handler(req, res) {
  const path = req.url.split('?')[0].replace(/^\/+|\/+$/g, '');

  if (!path) {
    return sendJSON(res, 400, {
      error: 'Please specify a hostname or hostname:port.',
      usage: ['/hypixel.net', '/play.mineplex.com', '/bedrock.server.com:19132'],
    });
  }

  const [, host, portText] = /^([a-zA-Z0-9.-]{1,253})(?::(\d{1,5}))?$/.exec(path) ?? [];
  const port = portText && Number(portText);
  if (!host || port === 0 || port > 65535) return sendJSON(res, 400, { error: 'Invalid hostname or port.' });

  const deadline = AbortSignal.timeout(3000);
  const targets = await Promise.race([resolveTargets(host, port), once(deadline, 'abort').then(() => null)]);
  if (!targets)
    return sendJSON(res, 200, result(false, { host, port: port || DEFAULT_MC_PORT }, { code: 'ETIMEDOUT' }));
  if (targets.some(({ address, family }) => address && PRIVATE.check(address, `ipv${family}`)))
    return sendJSON(res, 403, { error: 'Private addresses are not allowed.' });

  sendJSON(res, 200, await fetchStatus(...targets, deadline));
}

module.exports = handler;
module.exports.fetchStatus = fetchStatus;

if (require.main === module) http.createServer(handler).listen(process.env.PORT || 3000);
