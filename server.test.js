const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { WebSocket } = require('ws');
const { createAppServer } = require('../server');

function waitForWsMessage(ws, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for WebSocket message'));
    }, timeoutMs);

    function onMessage(raw) {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch (_) {
        return;
      }
      if (predicate(msg)) {
        cleanup();
        resolve(msg);
      }
    }

    function onError(err) {
      cleanup();
      reject(err);
    }

    function cleanup() {
      clearTimeout(timer);
      ws.off('message', onMessage);
      ws.off('error', onError);
    }

    ws.on('message', onMessage);
    ws.on('error', onError);
  });
}

function connectWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

test('HTTP endpoints: health, server-info, QR generation, and room validation', async () => {
  const srv = await createAppServer({ port: 0 });
  const baseUrl = `http://127.0.0.1:${srv.port}`;

  try {
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.equal(
      healthRes.headers.get('permissions-policy'),
      'camera=(self), microphone=(self)'
    );
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.https, false);

    const infoRes = await fetch(`${baseUrl}/api/server-info`);
    assert.equal(infoRes.status, 200);
    const info = await infoRes.json();
    assert.ok(Array.isArray(info.iceServers) && info.iceServers.length >= 2);
    assert.equal(info.port, srv.port);

    const badQrRes = await fetch(`${baseUrl}/api/qr`);
    assert.equal(badQrRes.status, 400);

    const qrRes = await fetch(`${baseUrl}/api/qr?text=${encodeURIComponent(`${baseUrl}/viewer.html?room=TEST99`)}`);
    assert.equal(qrRes.status, 200);
    const qrBody = await qrRes.json();
    assert.ok(qrBody.dataUrl.startsWith('data:image/png;base64,'));

    const badPinRes = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: 'CAM1', pin: '12' })
    });
    assert.equal(badPinRes.status, 400);

    const roomRes = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: 'home-cam1', pin: '987654', cameraName: 'Hallway Phone' })
    });
    assert.equal(roomRes.status, 201);
    const roomBody = await roomRes.json();
    assert.equal(roomBody.roomId, 'HOME-CAM1');
    assert.equal(roomBody.pin, '987654');
    assert.equal(roomBody.cameraName, 'Hallway Phone');
    assert.ok(typeof roomBody.cameraSecret === 'string' && roomBody.cameraSecret.length === 32);

    // Static pages respond 200
    for (const page of ['/', '/camera.html', '/viewer.html', '/css/styles.css', '/js/common.js', '/js/camera.js', '/js/viewer.js']) {
      const pageRes = await fetch(`${baseUrl}${page}`);
      assert.equal(pageRes.status, 200, `Expected 200 for ${page}`);
    }
  } finally {
    await srv.close();
  }
});

test('WebSocket authentication, rate limiting, WebRTC signaling, and reconnects', async () => {
  const srv = await createAppServer({ port: 0 });
  const baseUrl = `http://127.0.0.1:${srv.port}`;
  const wsUrl = `ws://127.0.0.1:${srv.port}/ws`;
  const sockets = [];

  try {
    const createRes = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '432109', cameraName: 'Porch Cam' })
    });
    const room = await createRes.json();

    // 1. Camera registers with valid secret
    const camWs = await connectWs(wsUrl);
    sockets.push(camWs);
    const camRegPromise = waitForWsMessage(camWs, (m) => m.type === 'registered-camera');
    camWs.send(JSON.stringify({
      type: 'register-camera',
      roomId: room.roomId,
      cameraSecret: room.cameraSecret,
      cameraName: 'Porch Cam'
    }));
    const camReg = await camRegPromise;
    assert.equal(camReg.roomId, room.roomId);
    assert.equal(camReg.viewerCount, 0);

    // 2. Unauthorized camera cannot hijack existing room
    const rogueCamWs = await connectWs(wsUrl);
    sockets.push(rogueCamWs);
    const hijackPromise = waitForWsMessage(rogueCamWs, (m) => m.type === 'auth-error');
    rogueCamWs.send(JSON.stringify({
      type: 'register-camera',
      roomId: room.roomId,
      cameraSecret: '00000000000000000000000000000000'
    }));
    const hijackErr = await hijackPromise;
    assert.equal(hijackErr.status, 403);

    // 3. Viewer wrong PIN rejection + rate limit after 5 attempts
    for (let i = 0; i < 5; i += 1) {
      const badViewer = await connectWs(wsUrl);
      sockets.push(badViewer);
      const errPromise = waitForWsMessage(badViewer, (m) => m.type === 'auth-error');
      badViewer.send(JSON.stringify({
        type: 'join-viewer',
        roomId: room.roomId,
        pin: '000000'
      }));
      const errMsg = await errPromise;
      assert.equal(errMsg.status, 401);
      badViewer.close();
    }

    const lockedViewer = await connectWs(wsUrl);
    sockets.push(lockedViewer);
    const lockPromise = waitForWsMessage(lockedViewer, (m) => m.type === 'auth-error');
    lockedViewer.send(JSON.stringify({
      type: 'join-viewer',
      roomId: room.roomId,
      pin: room.pin
    }));
    const lockMsg = await lockPromise;
    assert.equal(lockMsg.status, 429);

    // 4. Separate valid room for full WebRTC signaling + telemetry test
    const createRes2 = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: 'GARAGE1', pin: '246810', cameraName: 'Garage Cam' })
    });
    const room2 = await createRes2.json();

    const cam2 = await connectWs(wsUrl);
    sockets.push(cam2);
    const cam2Reg = waitForWsMessage(cam2, (m) => m.type === 'registered-camera');
    cam2.send(JSON.stringify({
      type: 'register-camera',
      roomId: room2.roomId,
      cameraSecret: room2.cameraSecret,
      cameraName: 'Garage Cam'
    }));
    await cam2Reg;

    const viewer = await connectWs(wsUrl);
    sockets.push(viewer);
    const viewerRegPromise = waitForWsMessage(viewer, (m) => m.type === 'registered-viewer');
    const camViewerJoinedPromise = waitForWsMessage(cam2, (m) => m.type === 'viewer-joined');

    viewer.send(JSON.stringify({
      type: 'join-viewer',
      roomId: room2.roomId,
      pin: room2.pin,
      viewerName: 'Laptop Monitor'
    }));

    const [viewerReg, camNotified] = await Promise.all([viewerRegPromise, camViewerJoinedPromise]);
    assert.equal(viewerReg.cameraOnline, true);
    assert.equal(camNotified.viewerId, viewerReg.viewerId);

    // Offer / Answer / ICE relay
    const offerWait = waitForWsMessage(viewer, (m) => m.type === 'webrtc-offer');
    cam2.send(JSON.stringify({
      type: 'webrtc-offer',
      viewerId: viewerReg.viewerId,
      sdp: { type: 'offer', sdp: 'v=0\r\ntest-offer' }
    }));
    const offer = await offerWait;
    assert.equal(offer.sdp.sdp, 'v=0\r\ntest-offer');

    const answerWait = waitForWsMessage(cam2, (m) => m.type === 'webrtc-answer');
    viewer.send(JSON.stringify({
      type: 'webrtc-answer',
      sdp: { type: 'answer', sdp: 'v=0\r\ntest-answer' }
    }));
    const answer = await answerWait;
    assert.equal(answer.viewerId, viewerReg.viewerId);
    assert.equal(answer.sdp.sdp, 'v=0\r\ntest-answer');

    // Remote command relay
    const cmdWait = waitForWsMessage(cam2, (m) => m.type === 'remote-command');
    viewer.send(JSON.stringify({
      type: 'remote-command',
      command: 'siren',
      value: true
    }));
    const cmd = await cmdWait;
    assert.equal(cmd.command, 'siren');
    assert.equal(cmd.value, true);

    // Camera disconnect -> viewer notified -> camera reconnects -> viewer notified
    const offlineWait = waitForWsMessage(viewer, (m) => m.type === 'camera-offline');
    cam2.close();
    await offlineWait;

    const onlineWait = waitForWsMessage(viewer, (m) => m.type === 'camera-online');
    const cam2Reconnected = await connectWs(wsUrl);
    sockets.push(cam2Reconnected);
    cam2Reconnected.send(JSON.stringify({
      type: 'register-camera',
      roomId: room2.roomId,
      cameraSecret: room2.cameraSecret,
      cameraName: 'Garage Cam'
    }));
    await onlineWait;
  } finally {
    for (const s of sockets) {
      try { s.terminate(); } catch (_) {}
    }
    await srv.close();
  }
});

test('HTTPS self-signed mode boots cleanly and serves /api/health', async () => {
  const tmpCertDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smart-cctv-certs-'));
  const srv = await createAppServer({ httpsMode: true, port: 0, certDir: tmpCertDir });

  try {
    const body = await new Promise((resolve, reject) => {
      const req = https.get(
        `https://127.0.0.1:${srv.port}/api/health`,
        { rejectUnauthorized: false },
        (res) => {
          assert.equal(res.statusCode, 200);
          let raw = '';
          res.on('data', (chunk) => { raw += chunk; });
          res.on('end', () => resolve(JSON.parse(raw)));
        }
      );
      req.on('error', reject);
    });

    assert.equal(body.ok, true);
    assert.equal(body.https, true);
    assert.ok(fs.existsSync(path.join(tmpCertDir, 'dev-cert.pem')));
    assert.ok(fs.existsSync(path.join(tmpCertDir, 'dev-key.pem')));
  } finally {
    await srv.close();
    fs.rmSync(tmpCertDir, { recursive: true, force: true });
  }
});
