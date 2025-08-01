const http = require('http');
const dns = require('dns');
const net = require('net');

// Config
const HTTP_PORT = 3000;
const DEFAULT_MC_PORT = 25565;
const DEFAULT_PROTOCOL_VERSION = 47;

// Utility: Remove Minecraft color codes
function removeMinecraftColorCodes(text) {
  return text.replace(/§[0-9A-FK-OR]/gi, '');
}

// Utility: Parse MOTD (handles plain strings or JSON with "text"/"extra")
function parseDescription(desc) {
  if (!desc) return '';
  let result = '';

  function walk(node) {
    if (typeof node === 'string') {
      result += node;
    } else if (node && typeof node === 'object') {
      if (typeof node.text === 'string') result += node.text;
      if (Array.isArray(node.extra)) node.extra.forEach(walk);
    }
  }

  walk(desc);
  return result;
}

// Encode varint (MC protocol)
function encodeVarInt(value) {
  const bytes = [];
  let temp = value & 0x7F, remaining = value >>> 7;
  while (remaining !== 0) {
    bytes.push(temp | 0x80);
    temp = remaining & 0x7F;
    remaining >>>= 7;
  }
  bytes.push(temp);
  return Buffer.from(bytes);
}

// Send handshake + status request
function sendHandshakeAndRequest(socket, host, port) {
  const hostBuf = Buffer.from(host, 'utf8');
  const handshake = Buffer.concat([
    encodeVarInt(0x00),
    encodeVarInt(DEFAULT_PROTOCOL_VERSION),
    encodeVarInt(hostBuf.length),
    hostBuf,
    Buffer.from([(port >> 8) & 0xff, port & 0xff]),
    encodeVarInt(1),
  ]);
  const handshakePacket = Buffer.concat([
    encodeVarInt(handshake.length),
    handshake,
  ]);

  const requestBody = encodeVarInt(0x00);
  const requestPacket = Buffer.concat([
    encodeVarInt(requestBody.length),
    requestBody,
  ]);

  socket.write(handshakePacket);
  socket.write(requestPacket);
}

// Send ping (for latency)
function sendPing(socket, payload) {
  const buf = Buffer.alloc(8);
  buf.writeBigInt64BE(BigInt(payload), 0);
  const pingBody = Buffer.concat([encodeVarInt(0x01), buf]);
  const pingPacket = Buffer.concat([encodeVarInt(pingBody.length), pingBody]);
  socket.write(pingPacket);
}

// Read one length-prefixed packet
function readNextPacket(buffer) {
  if (buffer.length < 1) return null;
  let offset = 0, length = 0, shift = 0, byte;
  do {
    byte = buffer[offset++];
    if (offset > buffer.length) return null;
    length |= (byte & 0x7f) << shift;
    shift += 7;
  } while (byte & 0x80);

  if (buffer.length - offset < length) return null;
  return {
    packetData: buffer.slice(offset, offset + length),
    remainder: buffer.slice(offset + length),
  };
}

// Build error object
function buildErrorResult(host, port, err = {}) {
  return {
    online: false,
    errno: err.errno ?? null,
    code: err.code ?? null,
    syscall: err.syscall ?? null,
    host,
    port,
  };
}

// Fetch MC status via modern ping
function fetchStatus(host, port, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const socket = net.createConnection(port, host);
    socket.setNoDelay(true);
    socket.setTimeout(timeoutMs);

    let buffer = Buffer.alloc(0);
    let pingStartTime = 0;
    let tempStatus = null;

    socket.on('connect', () => {
      try {
        sendHandshakeAndRequest(socket, host, port);
      } catch (err) {
        socket.end();
        return resolve(buildErrorResult(host, port, err));
      }
    });

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (true) {
        const packet = readNextPacket(buffer);
        if (!packet) break;
        buffer = packet.remainder;

        let offset = 0, packetId = 0, shift = 0, b;
        do {
          b = packet.packetData[offset++];
          packetId |= (b & 0x7f) << shift;
          shift += 7;
        } while (b & 0x80);

        // Status Response
        if (packetId === 0x00) {
          let strLen = 0, strShift = 0;
          do {
            b = packet.packetData[offset++];
            strLen |= (b & 0x7f) << strShift;
            strShift += 7;
          } while (b & 0x80);

          const jsonString = packet.packetData
            .slice(offset, offset + strLen)
            .toString('utf8');
          offset += strLen;

          try {
            tempStatus = JSON.parse(jsonString);
          } catch (err) {
            socket.end();
            return resolve(buildErrorResult(host, port, err));
          }

          pingStartTime = Date.now();
          sendPing(socket, pingStartTime);

          // Pong
        } else if (packetId === 0x01) {
          const roundTrip = Date.now() - pingStartTime;
          socket.end();
          if (!tempStatus) {
            return resolve({
              online: false,
              errno: null,
              code: 'NOSTATUS',
              syscall: 'socket',
              host,
              port,
            });
          }

          const rawMOTD = parseDescription(tempStatus.description);
          return resolve({
            online: true,
            srv: null,
            ping: roundTrip,
            version: tempStatus.version || null,
            players: tempStatus.players || null,
            motd: removeMinecraftColorCodes(rawMOTD),
            favicon: tempStatus.favicon || null,
          });
        }
      }
    });

    socket.on('timeout', () => {
      socket.end();
      return resolve({
        online: false,
        errno: null,
        code: 'ETIMEDOUT',
        syscall: 'connect',
        host,
        port,
      });
    });

    socket.on('error', (err) => {
      socket.end();
      return resolve(buildErrorResult(host, port, err));
    });
  });
}

// Try SRV record if no port specified
function resolveMinecraftSRV(host) {
  return new Promise((resolve) => {
    dns.resolveSrv(`_minecraft._tcp.${host}`, (err, records) => {
      if (err || !records || !records.length) return resolve(null);
      resolve({ name: records[0].name, port: records[0].port });
    });
  });
}

// HTTP server
const server = http.createServer(async (req, res) => {
  const path = req.url.replace(/^\/+|\/+$/g, '');
  if (!path) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      error: 'Please specify a hostname or hostname:port.',
      usage: {
        examples: [
          'http://localhost:3000/hypixel.net',
          'http://localhost:3000/play.mineplex.com',
          'http://localhost:3000/localhost:25565',
          'http://localhost:3000/192.168.1.100:25566'
        ],
        notes: [
          'If no port is specified, the API will try to resolve SRV records first',
          'If no SRV record is found, default port 25565 will be used'
        ]
      }
    }));
  }

  let [hostParam, portParam] = path.split(':');
  let port = parseInt(portParam, 10);
  let srvUsed = null;

  if (Number.isNaN(port) || port <= 0) {
    const srv = await resolveMinecraftSRV(hostParam);
    if (srv) {
      srvUsed = srv;
      hostParam = srv.name;
      port = srv.port;
    } else port = DEFAULT_MC_PORT;
  }

  const result = await fetchStatus(hostParam, port);
  if (srvUsed && result.online) {
    result.srv = { host: srvUsed.name, port: srvUsed.port };
  }

  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(result));
});

// Start server
server.listen(HTTP_PORT, () => {
  console.log(`Server running at http://localhost:${HTTP_PORT}`);
});
