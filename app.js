const http = require('http');
const dns = require('dns').promises;
const net = require('net');
const dgram = require('dgram');

// Configuration
const HTTP_PORT = 3000;
const DEFAULT_MC_PORT = 25565;
const DEFAULT_BEDROCK_PORT = 19132;
const DEFAULT_PROTOCOL_VERSION = 47;
const DEFAULT_TIMEOUT = 1000;

// Utility: Remove Minecraft color codes
const removeMinecraftColorCodes = (text) => text.replace(/§[0-9A-FK-OR]/gi, '');

// Utility: Parse MOTD (handles plain strings or JSON with "text"/"extra")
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

// Encode varint (Minecraft protocol)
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

// Decode varint from buffer
function decodeVarInt(buffer, offset = 0) {
  let value = 0;
  let shift = 0;
  let currentOffset = offset;
  let byte;

  do {
    if (currentOffset >= buffer.length) return null;
    byte = buffer[currentOffset++];
    value |= (byte & 0x7F) << shift;
    shift += 7;
  } while (byte & 0x80);

  return { value, bytesRead: currentOffset - offset };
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

  const handshakePacket = Buffer.concat([encodeVarInt(handshake.length), handshake]);
  const requestPacket = Buffer.concat([encodeVarInt(1), encodeVarInt(0x00)]);

  socket.write(handshakePacket);
  socket.write(requestPacket);
}

// Send ping (for latency)
function sendPing(socket, payload) {
  const buf = Buffer.alloc(8);
  buf.writeBigInt64BE(BigInt(payload), 0);
  const pingBody = Buffer.concat([encodeVarInt(0x01), buf]);
  socket.write(Buffer.concat([encodeVarInt(pingBody.length), pingBody]));
}

// Read one length-prefixed packet
function readNextPacket(buffer) {
  const lengthResult = decodeVarInt(buffer, 0);
  if (!lengthResult) return null;

  const { value: length, bytesRead } = lengthResult;
  if (buffer.length - bytesRead < length) return null;

  return {
    packetData: buffer.slice(bytesRead, bytesRead + length),
    remainder: buffer.slice(bytesRead + length),
  };
}

// Build error object
const buildErrorResult = (host, port, bedrock = false, err = {}) => ({
  online: false,
  bedrock,
  errno: err.errno ?? null,
  code: err.code ?? null,
  syscall: err.syscall ?? null,
  host,
  port,
});

// Fetch Java Edition status
function fetchJavaStatus(host, port, timeoutMs = DEFAULT_TIMEOUT) {
  return new Promise((resolve) => {
    const socket = net.createConnection(port, host);
    socket.setNoDelay(true);
    socket.setTimeout(timeoutMs);

    let buffer = Buffer.alloc(0);
    let pingStartTime = 0;
    let statusReceived = null;

    const cleanup = () => {
      socket.removeAllListeners();
      socket.destroy();
    };

    socket.on('connect', () => {
      try {
        sendHandshakeAndRequest(socket, host, port);
      } catch (err) {
        cleanup();
        resolve(buildErrorResult(host, port, false, err));
      }
    });

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);

      while (buffer.length > 0) {
        const packet = readNextPacket(buffer);
        if (!packet) break;
        buffer = packet.remainder;

        const packetIdResult = decodeVarInt(packet.packetData, 0);
        if (!packetIdResult) continue;

        const { value: packetId, bytesRead: idBytes } = packetIdResult;

        if (packetId === 0x00) {
          // Status response
          const stringLengthResult = decodeVarInt(packet.packetData, idBytes);
          if (!stringLengthResult) continue;

          const { value: strLen, bytesRead: lenBytes } = stringLengthResult;
          const offset = idBytes + lenBytes;
          const jsonString = packet.packetData.slice(offset, offset + strLen).toString('utf8');

          try {
            statusReceived = JSON.parse(jsonString);
            pingStartTime = Date.now();
            sendPing(socket, pingStartTime);
          } catch (err) {
            cleanup();
            resolve(buildErrorResult(host, port, false, err));
          }
        } else if (packetId === 0x01) {
          // Pong response
          cleanup();
          if (!statusReceived) {
            return resolve(buildErrorResult(host, port, false, { code: 'NOSTATUS' }));
          }

          const rawMOTD = parseDescription(statusReceived.description);
          resolve({
            online: true,
            bedrock: false,
            srv: null,
            ping: Date.now() - pingStartTime,
            version: statusReceived.version || null,
            players: statusReceived.players || null,
            motd: removeMinecraftColorCodes(rawMOTD),
            favicon: statusReceived.favicon || null,
          });
        }
      }
    });

    socket.on('timeout', () => {
      cleanup();
      resolve(buildErrorResult(host, port, false, { code: 'ETIMEDOUT', syscall: 'connect' }));
    });

    socket.on('error', (err) => {
      cleanup();
      resolve(buildErrorResult(host, port, false, err));
    });
  });
}

// Fetch Bedrock Edition status
function fetchBedrockStatus(host, port, timeoutMs = DEFAULT_TIMEOUT) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    const startTime = Date.now();

    const pingPacket = Buffer.from([
      0x01,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      0x00, 0xff, 0xff, 0x00, 0xfe, 0xfe, 0xfe, 0xfe,
      0xfd, 0xfd, 0xfd, 0xfd, 0x12, 0x34, 0x56, 0x78,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00
    ]);

    const cleanup = (timer) => {
      clearTimeout(timer);
      socket.close();
    };

    const timeout = setTimeout(() => {
      cleanup(timeout);
      resolve(buildErrorResult(host, port, true, { code: 'ETIMEDOUT', syscall: 'connect' }));
    }, timeoutMs);

    socket.on('message', (msg) => {
      cleanup(timeout);

      if (msg.length < 35) {
        return resolve(buildErrorResult(host, port, true, { code: 'INVALID_RESPONSE' }));
      }

      try {
        const stringLength = msg.readUInt16BE(33);
        const infoString = msg.slice(35, 35 + stringLength).toString('utf8');
        const parts = infoString.split(';');

        if (parts.length < 6) {
          return resolve(buildErrorResult(host, port, true, { code: 'INVALID_FORMAT' }));
        }

        resolve({
          online: true,
          bedrock: true,
          srv: null,
          ping: Date.now() - startTime,
          version: {
            name: parts[3] || 'Unknown',
            protocol: parseInt(parts[2], 10) || 0
          },
          players: {
            online: parseInt(parts[4], 10) || 0,
            max: parseInt(parts[5], 10) || 0
          },
          motd: removeMinecraftColorCodes((parts[1] || '') + (parts[7] ? ` ${parts[7]}` : '')),
          gamemode: parts[8] || null,
          serverId: parts[6] || null
        });
      } catch (err) {
        resolve(buildErrorResult(host, port, true, err));
      }
    });

    socket.on('error', (err) => {
      cleanup(timeout);
      resolve(buildErrorResult(host, port, true, err));
    });

    socket.send(pingPacket, port, host);
  });
}

// Fetch status (try both editions)
async function fetchStatus(host, port) {
  const isBedrockPort = port === DEFAULT_BEDROCK_PORT;

  if (isBedrockPort) {
    const bedrockResult = await fetchBedrockStatus(host, port);
    if (bedrockResult.online) return bedrockResult;

    const javaResult = await fetchJavaStatus(host, port);
    return javaResult.online ? javaResult : bedrockResult;
  }

  const javaResult = await fetchJavaStatus(host, port);
  if (javaResult.online) return javaResult;

  const bedrockPort = port === DEFAULT_MC_PORT ? DEFAULT_BEDROCK_PORT : port;
  const bedrockResult = await fetchBedrockStatus(host, bedrockPort);
  return bedrockResult.online ? bedrockResult : javaResult;
}

// Resolve SRV record
async function resolveMinecraftSRV(host) {
  try {
    const records = await dns.resolveSrv(`_minecraft._tcp.${host}`);
    return records.length > 0 ? { name: records[0].name, port: records[0].port } : null;
  } catch {
    return null;
  }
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
          `http://localhost:${HTTP_PORT}/hypixel.net`,
          `http://localhost:${HTTP_PORT}/play.mineplex.com`,
          `http://localhost:${HTTP_PORT}/localhost:25565`,
          `http://localhost:${HTTP_PORT}/bedrock.server.com:19132`
        ],
        notes: [
          'Automatically tries both Java and Bedrock editions',
          'If no port is specified, tries SRV records first, then defaults to 25565',
          'Returns bedrock: true/false to indicate which edition responded'
        ]
      }
    }));
  }

  let [hostParam, portParam] = path.split(':');
  let port = parseInt(portParam, 10);
  let srvUsed = null;

  if (!Number.isFinite(port) || port <= 0) {
    const srv = await resolveMinecraftSRV(hostParam);
    if (srv) {
      srvUsed = srv;
      hostParam = srv.name;
      port = srv.port;
    } else {
      port = DEFAULT_MC_PORT;
    }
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
