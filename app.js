const http = require('http');
const dns = require('dns').promises;
const net = require('net');
const dgram = require('dgram');

const HTTP_PORT = 3000;
const DEFAULT_MC_PORT = 25565;
const DEFAULT_BEDROCK_PORT = 19132;
const PROTOCOL_VERSION = 47;
const TIMEOUT = 3000;
const MAX_BUFFER_SIZE = 1024 * 1024;

const BEDROCK_PING_PACKET = Buffer.from([
  0x01,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0xff, 0xff, 0x00, 0xfe, 0xfe, 0xfe, 0xfe,
  0xfd, 0xfd, 0xfd, 0xfd, 0x12, 0x34, 0x56, 0x78,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
]);

const STATUS_REQUEST_PACKET = Buffer.from([0x01, 0x00]);

const PRIVATE_IP_RE = [
  /^127\./, /^10\./, /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.168\./, /^169\.254\./, /^0\./,
];

function isPrivateHost(host) {
  if (/^localhost$/i.test(host)) return true;
  return PRIVATE_IP_RE.some((re) => re.test(host));
}

async function validateHost(host) {
  if (isPrivateHost(host)) return false;
  if (net.isIP(host)) return true;
  try {
    const { address } = await dns.lookup(host);
    return !isPrivateHost(address);
  } catch {
    return true;
  }
}

const VALID_HOST_RE = /^[a-zA-Z0-9.-]+$/;

const stripColorCodes = (text) => text.replace(/§[0-9A-FK-OR]/gi, '');

function parseDescription(desc) {
  if (!desc) return '';
  let result = '';
  const walk = (node) => {
    if (typeof node === 'string') {
      result += node;
    } else if (node && typeof node === 'object') {
      if (typeof node.text === 'string') result += node.text;
      if (Array.isArray(node.extra)) node.extra.forEach(walk);
    }
  };
  walk(desc);
  return result;
}

function encodeVarInt(value) {
  const bytes = [];
  do {
    let temp = value & 0x7F;
    value >>>= 7;
    if (value !== 0) temp |= 0x80;
    bytes.push(temp);
  } while (value !== 0);
  return Buffer.from(bytes);
}

function decodeVarInt(buffer, offset = 0) {
  let value = 0, shift = 0, cur = offset, byte;
  do {
    if (cur >= buffer.length || shift >= 35) return null;
    byte = buffer[cur++];
    value |= (byte & 0x7F) << shift;
    shift += 7;
  } while (byte & 0x80);
  return { value, bytesRead: cur - offset };
}

function readNextPacket(buffer) {
  const len = decodeVarInt(buffer, 0);
  if (!len || buffer.length - len.bytesRead < len.value) return null;
  return {
    packetData: buffer.subarray(len.bytesRead, len.bytesRead + len.value),
    remainder: buffer.subarray(len.bytesRead + len.value),
  };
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
  socket.write(Buffer.concat([encodeVarInt(payload.length), payload]));
  socket.write(STATUS_REQUEST_PACKET);
}

function sendPing(socket, timestamp) {
  const buf = Buffer.alloc(8);
  buf.writeBigInt64BE(BigInt(timestamp), 0);
  const body = Buffer.concat([encodeVarInt(0x01), buf]);
  socket.write(Buffer.concat([encodeVarInt(body.length), body]));
}

const errorResult = (host, port, bedrock, err = {}) => ({
  online: false, bedrock,
  errno: err.errno ?? null, code: err.code ?? null, syscall: err.syscall ?? null,
  host, port,
});

function fetchJavaStatus(host, port) {
  return new Promise((resolve) => {
    const socket = net.createConnection(port, host);
    socket.setNoDelay(true);
    socket.setTimeout(TIMEOUT);

    const chunks = [];
    let totalLen = 0, buffer = Buffer.alloc(0);
    let pingStart = 0, status = null, done = false;

    const finish = (result) => {
      if (done) return;
      done = true;
      socket.off('connect', onConnect);
      socket.off('data', onData);
      socket.off('timeout', onTimeout);
      socket.off('error', onError);
      socket.destroy();
      resolve(result);
    };

    const onConnect = () => {
      try { sendHandshake(socket, host, port); }
      catch (err) { finish(errorResult(host, port, false, err)); }
    };

    const onData = (chunk) => {
      totalLen += chunk.length;
      if (totalLen > MAX_BUFFER_SIZE) return finish(errorResult(host, port, false, { code: 'RESPONSE_TOO_LARGE' }));

      chunks.push(chunk);
      buffer = Buffer.concat(chunks, totalLen);

      while (buffer.length > 0) {
        const packet = readNextPacket(buffer);
        if (!packet) break;
        buffer = packet.remainder;
        chunks.length = 0;
        chunks.push(buffer);
        totalLen = buffer.length;

        const id = decodeVarInt(packet.packetData, 0);
        if (!id) continue;

        if (id.value === 0x00) {
          const strLen = decodeVarInt(packet.packetData, id.bytesRead);
          if (!strLen) continue;
          const off = id.bytesRead + strLen.bytesRead;
          try {
            status = JSON.parse(packet.packetData.subarray(off, off + strLen.value).toString('utf8'));
            pingStart = Date.now();
            sendPing(socket, pingStart);
          } catch (err) { finish(errorResult(host, port, false, err)); }
        } else if (id.value === 0x01) {
          if (!status) return finish(errorResult(host, port, false, { code: 'NOSTATUS' }));
          finish({
            online: true, bedrock: false, srv: null,
            ping: Date.now() - pingStart,
            version: status.version || null,
            players: status.players || null,
            motd: stripColorCodes(parseDescription(status.description)),
            favicon: status.favicon || null,
          });
        }
      }
    };

    const onTimeout = () => finish(errorResult(host, port, false, { code: 'ETIMEDOUT', syscall: 'connect' }));
    const onError = (err) => finish(errorResult(host, port, false, err));

    socket.on('connect', onConnect);
    socket.on('data', onData);
    socket.on('timeout', onTimeout);
    socket.on('error', onError);
  });
}

function fetchBedrockStatus(host, port) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    const startTime = Date.now();
    let done = false;

    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket.close(); } catch {}
      resolve(result);
    };

    const timer = setTimeout(
      () => finish(errorResult(host, port, true, { code: 'ETIMEDOUT', syscall: 'connect' })),
      TIMEOUT,
    );

    socket.on('message', (msg) => {
      if (msg.length < 35) return finish(errorResult(host, port, true, { code: 'INVALID_RESPONSE' }));

      try {
        const strLen = msg.readUInt16BE(33);
        if (35 + strLen > msg.length) return finish(errorResult(host, port, true, { code: 'INVALID_RESPONSE' }));

        const parts = msg.subarray(35, 35 + strLen).toString('utf8').split(';');
        if (parts.length < 6) return finish(errorResult(host, port, true, { code: 'INVALID_FORMAT' }));

        finish({
          online: true, bedrock: true, srv: null,
          ping: Date.now() - startTime,
          version: { name: parts[3] || 'Unknown', protocol: parseInt(parts[2], 10) || 0 },
          players: { online: parseInt(parts[4], 10) || 0, max: parseInt(parts[5], 10) || 0 },
          motd: stripColorCodes((parts[1] || '') + (parts[7] ? ` ${parts[7]}` : '')),
          gamemode: parts[8] || null,
          serverId: parts[6] || null,
        });
      } catch (err) { finish(errorResult(host, port, true, err)); }
    });

    socket.on('error', (err) => finish(errorResult(host, port, true, err)));
    socket.send(BEDROCK_PING_PACKET, port, host);
  });
}

async function fetchStatus(host, port) {
  const bedrockPort = port === DEFAULT_MC_PORT ? DEFAULT_BEDROCK_PORT : port;
  const [java, bedrock] = await Promise.all([
    fetchJavaStatus(host, port),
    fetchBedrockStatus(host, bedrockPort),
  ]);

  if (port === DEFAULT_BEDROCK_PORT) {
    return bedrock.online ? bedrock : java.online ? java : bedrock;
  }
  return java.online ? java : bedrock.online ? bedrock : java;
}

async function resolveSRV(host) {
  try {
    const records = await dns.resolveSrv(`_minecraft._tcp.${host}`);
    return records.length > 0 ? { name: records[0].name, port: records[0].port } : null;
  } catch { return null; }
}

function sendJSON(res, code, data) {
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  const path = new URL(req.url, 'http://n').pathname.replace(/^\/+|\/+$/g, '');

  if (!path) {
    return sendJSON(res, 400, {
      error: 'Please specify a hostname or hostname:port.',
      usage: [
        `http://localhost:${HTTP_PORT}/hypixel.net`,
        `http://localhost:${HTTP_PORT}/play.mineplex.com`,
        `http://localhost:${HTTP_PORT}/localhost:25565`,
        `http://localhost:${HTTP_PORT}/bedrock.server.com:19132`,
      ],
    });
  }

  const colonIdx = path.indexOf(':');
  let host = colonIdx === -1 ? path : path.slice(0, colonIdx);
  let port = colonIdx === -1 ? NaN : parseInt(path.slice(colonIdx + 1), 10);
  let srvUsed = null;

  if (!host || host.length > 253 || !VALID_HOST_RE.test(host)) {
    return sendJSON(res, 400, { error: 'Invalid hostname.' });
  }

  if (!await validateHost(host)) {
    return sendJSON(res, 403, { error: 'Private addresses are not allowed.' });
  }

  if (!Number.isFinite(port) || port <= 0 || port > 65535) {
    const srv = await resolveSRV(host);
    if (srv) {
      if (!await validateHost(srv.name)) {
        return sendJSON(res, 403, { error: 'Private addresses are not allowed.' });
      }
      srvUsed = srv;
      host = srv.name;
      port = srv.port;
    } else {
      port = DEFAULT_MC_PORT;
    }
  }

  const result = await fetchStatus(host, port);
  if (srvUsed && result.online) result.srv = { host: srvUsed.name, port: srvUsed.port };

  sendJSON(res, 200, result);
});

server.requestTimeout = 15000;
server.headersTimeout = 15000;

server.on('error', (err) => {
  console.error(err.code === 'EADDRINUSE' ? `Port ${HTTP_PORT} is already in use.` : `Server error: ${err}`);
  process.exit(1);
});

server.listen(HTTP_PORT, () => console.log(`Server running at http://localhost:${HTTP_PORT}`));

function shutdown() {
  console.log('\nShutting down...');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
