const http = require('http');
const https = require('https');
const path = require('path');
const express = require('express');
const QRCode = require('qrcode');
const { WebSocketServer, WebSocket } = require('ws');
const { RoomStore } = require('./lib/roomStore');
const { getLanIps, ensureHttpsCredentials } = require('./lib/tlsCert');

function buildIceServers() {
  const servers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' }
  ];
  const turnUrl = String(process.env.TURN_URL || '').trim();
  if (turnUrl) {
    const turnEntry = { urls: turnUrl };
    if (process.env.TURN_USERNAME) turnEntry.username = process.env.TURN_USERNAME;
    if (process.env.TURN_CREDENTIAL) turnEntry.credential = process.env.TURN_CREDENTIAL;
    servers.push(turnEntry);
  }
  return servers;
}

function safeJsonSend(ws, payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch (_) {
    return false;
  }
}

function getClientIp(req) {
  if (process.env.TRUST_PROXY === 'true') {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (forwarded) return forwarded;
  }
  return req.socket?.remoteAddress || 'unknown';
}

async function createAppServer(options = {}) {
  const httpsMode = Boolean(options.httpsMode);
  const port = options.port !== undefined
    ? Number(options.port)
    : Number(process.env.PORT || (httpsMode ? 3443 : 3000));
  const certDir = options.certDir || path.join(__dirname, '.certs');

  const app = express();
  const roomStore = new RoomStore({
    maxViewersPerRoom: options.maxViewersPerRoom || 5,
    roomTtlMs: options.roomTtlMs || 30 * 60 * 1000
  });

  app.disable('x-powered-by');
  app.use(express.json({ limit: '512kb' }));

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self)');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    if (httpsMode) {
      res.setHeader('Strict-Transport-Security', 'max-age=86400');
    }
    next();
  });

  const publicDir = path.join(__dirname, 'public');

  app.get('/camera', (_req, res) => {
    res.sendFile(path.join(publicDir, 'camera.html'));
  });

  app.get('/viewer', (_req, res) => {
    res.sendFile(path.join(publicDir, 'viewer.html'));
  });

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'smart-cctv-website',
      https: httpsMode,
      uptimeSec: Math.round(process.uptime()),
      stats: roomStore.getStats()
    });
  });

  app.get('/api/server-info', (req, res) => {
    const actualPort = server.address()?.port || port;
    const scheme = httpsMode ? 'https' : 'http';
    const lanIps = getLanIps();
    const lanUrls = lanIps.map((ip) => `${scheme}://${ip}:${actualPort}`);
    res.json({
      isHttps: httpsMode,
      port: actualPort,
      requestHost: req.headers.host || '',
      lanUrls,
      iceServers: buildIceServers()
    });
  });

  app.get('/api/qr', async (req, res) => {
    const text = String(req.query.text || '').trim();
    if (!text || text.length > 512) {
      return res.status(400).json({ error: 'Valid text parameter (1-512 chars) is required.' });
    }
    try {
      const dataUrl = await QRCode.toDataURL(text, {
        width: 240,
        margin: 2,
        color: {
          dark: '#0f172a',
          light: '#ffffff'
        }
      });
      res.json({ dataUrl });
    } catch (err) {
      res.status(500).json({ error: 'Failed to generate QR code.' });
    }
  });

  app.post('/api/rooms', (req, res) => {
    const { roomId, pin, cameraName } = req.body || {};
    const result = roomStore.createRoom({ roomId, pin, cameraName });
    if (!result.ok) {
      return res.status(result.status || 400).json({ error: result.error });
    }
    res.status(201).json({
      roomId: result.roomId,
      pin: result.pin,
      cameraSecret: result.cameraSecret,
      cameraName: result.cameraName
    });
  });

  app.use(express.static(publicDir, {
    setHeaders: (res) => {
      res.setHeader('Cache-Control', 'no-cache');
    }
  }));

  let server;
  if (httpsMode) {
    const creds = await ensureHttpsCredentials(certDir);
    server = https.createServer({ key: creds.key, cert: creds.cert }, app);
  } else {
    server = http.createServer(app);
  }

  const wss = new WebSocketServer({
    server,
    path: '/ws',
    maxPayload: 256 * 1024
  });

  function broadcastViewerCount(room) {
    const viewerCount = room.viewers.size;
    safeJsonSend(room.cameraWs, {
      type: 'room-status',
      roomId: room.roomId,
      viewerCount
    });
    for (const viewer of room.viewers.values()) {
      safeJsonSend(viewer.ws, {
        type: 'room-status',
        roomId: room.roomId,
        viewerCount,
        cameraOnline: room.cameraOnline,
        cameraName: room.cameraName,
        cameraMeta: room.cameraMeta
      });
    }
  }

  wss.on('connection', (ws, req) => {
    ws.isAlive = true;
    ws.clientIp = getClientIp(req);
    ws.sessionRole = null;
    ws.roomId = null;
    ws.viewerId = null;

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch (_) {
        safeJsonSend(ws, { type: 'error', error: 'Invalid JSON signaling payload.' });
        return;
      }

      if (!msg || typeof msg.type !== 'string') {
        safeJsonSend(ws, { type: 'error', error: 'Missing message type.' });
        return;
      }

      if (msg.type === 'ping') {
        safeJsonSend(ws, { type: 'pong', ts: Date.now() });
        return;
      }

      if (msg.type === 'register-camera') {
        const reg = roomStore.registerCamera({
          roomId: msg.roomId,
          pin: msg.pin,
          cameraSecret: msg.cameraSecret,
          cameraName: msg.cameraName,
          ws
        });

        if (!reg.ok) {
          safeJsonSend(ws, { type: 'auth-error', status: reg.status, error: reg.error });
          return;
        }

        const { room, cameraSecret } = reg;
        ws.sessionRole = 'camera';
        ws.roomId = room.roomId;

        const activeViewers = Array.from(room.viewers.values()).map((v) => ({
          viewerId: v.viewerId,
          viewerName: v.viewerName
        }));

        safeJsonSend(ws, {
          type: 'registered-camera',
          roomId: room.roomId,
          cameraName: room.cameraName,
          cameraSecret,
          viewerCount: room.viewers.size,
          viewers: activeViewers
        });

        for (const viewer of room.viewers.values()) {
          safeJsonSend(viewer.ws, {
            type: 'camera-online',
            roomId: room.roomId,
            cameraName: room.cameraName,
            cameraMeta: room.cameraMeta
          });
        }
        return;
      }

      if (msg.type === 'join-viewer') {
        const auth = roomStore.authenticateViewer({
          roomId: msg.roomId,
          pin: msg.pin,
          clientIp: ws.clientIp,
          viewerName: msg.viewerName,
          ws
        });

        if (!auth.ok) {
          safeJsonSend(ws, {
            type: 'auth-error',
            status: auth.status,
            retryAfterSec: auth.retryAfterSec,
            error: auth.error
          });
          return;
        }

        const { room, viewerId, viewerName } = auth;
        ws.sessionRole = 'viewer';
        ws.roomId = room.roomId;
        ws.viewerId = viewerId;

        safeJsonSend(ws, {
          type: 'registered-viewer',
          roomId: room.roomId,
          viewerId,
          viewerName,
          cameraOnline: room.cameraOnline,
          cameraName: room.cameraName,
          cameraMeta: room.cameraMeta,
          viewerCount: room.viewers.size
        });

        if (room.cameraOnline && room.cameraWs) {
          safeJsonSend(room.cameraWs, {
            type: 'viewer-joined',
            viewerId,
            viewerName,
            viewerCount: room.viewers.size
          });
        }
        broadcastViewerCount(room);
        return;
      }

      // Authenticated signaling & telemetry below
      if (!ws.sessionRole || !ws.roomId) {
        safeJsonSend(ws, { type: 'auth-error', status: 401, error: 'Authenticate first.' });
        return;
      }

      const room = roomStore.getRoom(ws.roomId);
      if (!room) {
        safeJsonSend(ws, { type: 'error', error: 'Room session closed.' });
        return;
      }

      room.lastActivityAt = Date.now();

      if (ws.sessionRole === 'camera') {
        if (msg.type === 'camera-meta') {
          room.cameraMeta = msg.meta && typeof msg.meta === 'object' ? msg.meta : {};
          for (const viewer of room.viewers.values()) {
            safeJsonSend(viewer.ws, {
              type: 'camera-meta',
              meta: room.cameraMeta
            });
          }
          return;
        }

        if (msg.type === 'webrtc-offer' || msg.type === 'webrtc-ice') {
          const targetViewer = room.viewers.get(String(msg.viewerId || ''));
          if (targetViewer) {
            safeJsonSend(targetViewer.ws, {
              type: msg.type,
              sdp: msg.sdp,
              candidate: msg.candidate
            });
          }
          return;
        }

        if (msg.type === 'motion-alert') {
          for (const viewer of room.viewers.values()) {
            safeJsonSend(viewer.ws, {
              type: 'motion-alert',
              timestamp: msg.timestamp || Date.now(),
              score: Number(msg.score || 0)
            });
          }
        }
        return;
      }

      if (ws.sessionRole === 'viewer') {
        if (!room.cameraOnline || !room.cameraWs) {
          safeJsonSend(ws, { type: 'camera-offline', roomId: room.roomId });
          return;
        }

        if (msg.type === 'webrtc-answer' || msg.type === 'webrtc-ice') {
          safeJsonSend(room.cameraWs, {
            type: msg.type,
            viewerId: ws.viewerId,
            sdp: msg.sdp,
            candidate: msg.candidate
          });
          return;
        }

        if (msg.type === 'viewer-ready') {
          safeJsonSend(room.cameraWs, {
            type: 'viewer-joined',
            viewerId: ws.viewerId,
            viewerName: room.viewers.get(ws.viewerId)?.viewerName || 'Viewer',
            viewerCount: room.viewers.size
          });
          return;
        }

        if (msg.type === 'remote-command') {
          safeJsonSend(room.cameraWs, {
            type: 'remote-command',
            viewerId: ws.viewerId,
            command: String(msg.command || '').slice(0, 64),
            value: msg.value
          });
        }
      }
    });

    ws.on('close', () => {
      const removed = roomStore.removeSocket(ws);
      if (!removed) return;
      const { role, room, viewerId } = removed;
      if (role === 'camera') {
        for (const viewer of room.viewers.values()) {
          safeJsonSend(viewer.ws, {
            type: 'camera-offline',
            roomId: room.roomId
          });
        }
      } else if (role === 'viewer') {
        if (room.cameraOnline && room.cameraWs) {
          safeJsonSend(room.cameraWs, {
            type: 'viewer-left',
            viewerId,
            viewerCount: room.viewers.size
          });
        }
        broadcastViewerCount(room);
      }
    });
  });

  const heartbeatTimer = setInterval(() => {
    for (const client of wss.clients) {
      if (client.isAlive === false) {
        client.terminate();
        continue;
      }
      client.isAlive = false;
      try {
        client.ping();
      } catch (_) {}
    }
  }, 25000);

  const cleanupTimer = setInterval(() => {
    roomStore.cleanupExpiredRooms();
  }, 5 * 60 * 1000);

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', resolve);
  });

  const boundPort = server.address()?.port || port;

  async function close() {
    clearInterval(heartbeatTimer);
    clearInterval(cleanupTimer);
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch (_) {}
    }
    await new Promise((resolve) => wss.close(resolve));
    await new Promise((resolve) => server.close(resolve));
  }

  return {
    app,
    server,
    wss,
    roomStore,
    port: boundPort,
    httpsMode,
    close
  };
}

if (require.main === module) {
  const httpsMode = process.argv.includes('--https') || process.env.HTTPS === 'true';
  createAppServer({ httpsMode })
    .then(({ port, httpsMode: isHttps }) => {
      const scheme = isHttps ? 'https' : 'http';
      const lanIps = getLanIps();
      console.log('');
      console.log('=== Smart CCTV Website Server Started ===');
      console.log(`Local URL : ${scheme}://localhost:${port}`);
      if (lanIps.length > 0) {
        for (const ip of lanIps) {
          console.log(`LAN URL   : ${scheme}://${ip}:${port}`);
        }
      }
      if (!isHttps) {
        console.log('Note: Mobile browsers require HTTPS for camera/mic on LAN IPs.');
        console.log('      Run "npm run start:https" for local HTTPS mode.');
      } else {
        console.log('HTTPS Mode: Enabled (accept the self-signed certificate warning on mobile once).');
      }
      console.log('=========================================');
      console.log('');
    })
    .catch((err) => {
      console.error('Failed to start Smart CCTV server:', err);
      process.exit(1);
    });
}

module.exports = {
  createAppServer
};
