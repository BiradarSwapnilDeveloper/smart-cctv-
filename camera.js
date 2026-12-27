(() => {
  'use strict';

  const {
    buildWsUrl,
    fetchServerInfo,
    formatTimestamp,
    formatDuration,
    captureVideoFrame,
    triggerDownload,
    pickSupportedMimeType,
    ChunkedDataMessenger,
    EvidenceVault,
    SirenSynth
  } = window.SmartCCTV;

  const QUALITY_PRESETS = {
    '480p': { width: { ideal: 854 }, height: { ideal: 480 }, frameRate: { ideal: 20 } },
    '720p': { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 24 } },
    '1080p': { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 24 } }
  };

  const MOTION_THRESHOLDS = {
    low: 14,
    medium: 7,
    high: 3.5
  };

  const el = {
    alert: document.getElementById('cameraAlert'),
    headerBadge: document.getElementById('headerStatusBadge'),
    setupSection: document.getElementById('setupSection'),
    liveSection: document.getElementById('liveSection'),
    cameraNameInput: document.getElementById('cameraNameInput'),
    facingSelect: document.getElementById('facingSelect'),
    roomIdInput: document.getElementById('roomIdInput'),
    pinInput: document.getElementById('pinInput'),
    qualitySelect: document.getElementById('qualitySelect'),
    motionSensitivitySelect: document.getElementById('motionSensitivitySelect'),
    enableAudioCheck: document.getElementById('enableAudioCheck'),
    autoRecordMotionCheck: document.getElementById('autoRecordMotionCheck'),
    startCameraBtn: document.getElementById('startCameraBtn'),
    localPreview: document.getElementById('localPreview'),
    cameraHudTitle: document.getElementById('cameraHudTitle'),
    cameraHudClock: document.getElementById('cameraHudClock'),
    wakeLockBadge: document.getElementById('wakeLockBadge'),
    sirenActiveBadge: document.getElementById('sirenActiveBadge'),
    oledSaverBtn: document.getElementById('oledSaverBtn'),
    oledOverlay: document.getElementById('oledOverlay'),
    oledRoomInfo: document.getElementById('oledRoomInfo'),
    motionLevelText: document.getElementById('motionLevelText'),
    motionMeterBar: document.getElementById('motionMeterBar'),
    toggleMotionBtn: document.getElementById('toggleMotionBtn'),
    manualSnapshotBtn: document.getElementById('manualSnapshotBtn'),
    manualRecordBtn: document.getElementById('manualRecordBtn'),
    switchLensBtn: document.getElementById('switchLensBtn'),
    torchBtn: document.getElementById('torchBtn'),
    stopSirenBtn: document.getElementById('stopSirenBtn'),
    stopCameraBtn: document.getElementById('stopCameraBtn'),
    viewerCountVal: document.getElementById('viewerCountVal'),
    batteryVal: document.getElementById('batteryVal'),
    wsStateVal: document.getElementById('wsStateVal'),
    motionCountVal: document.getElementById('motionCountVal'),
    displayRoomId: document.getElementById('displayRoomId'),
    displayPin: document.getElementById('displayPin'),
    togglePinBtn: document.getElementById('togglePinBtn'),
    roomQrImg: document.getElementById('roomQrImg'),
    copyJoinLinkBtn: document.getElementById('copyJoinLinkBtn'),
    copyRoomPinBtn: document.getElementById('copyRoomPinBtn'),
    cameraLogList: document.getElementById('cameraLogList'),
    cameraVaultList: document.getElementById('cameraVaultList'),
    clearCameraVaultBtn: document.getElementById('clearCameraVaultBtn'),
    talkbackAudio: document.getElementById('talkbackAudio')
  };

  const vault = new EvidenceVault('smart_cctv_camera_vault_v1', 35);
  const siren = new SirenSynth();

  const state = {
    running: false,
    roomId: '',
    pin: '',
    cameraSecret: '',
    cameraName: 'Spare Mobile Cam',
    facingMode: 'environment',
    quality: '720p',
    audioEnabled: true,
    autoRecordMotion: true,
    motionEnabled: true,
    motionSensitivity: 'medium',
    motionCount: 0,
    torchOn: false,
    pinVisible: false,
    blackMode: false,
    batteryInfo: null,
    iceServers: [],
    localStream: null,
    ws: null,
    reconnectTimer: null,
    wakeLock: null,
    peers: new Map(), // viewerId -> { pc, dc, messenger }
    motionTimer: null,
    prevGrayFrame: null,
    motionWarmupFrames: 0,
    lastMotionAt: 0,
    mediaRecorder: null,
    recordChunks: [],
    recordTimer: null,
    recordSeconds: 0,
    clockTimer: null,
    lastTapAt: 0,
    vaultObjectUrls: []
  };

  function showAlert(msg, kind = 'warn') {
    el.alert.className = `alert-banner alert-${kind}`;
    el.alert.textContent = msg;
    el.alert.classList.remove('hidden');
  }

  function hideAlert() {
    el.alert.classList.add('hidden');
  }

  function addLog(message) {
    const row = document.createElement('div');
    row.className = 'log-entry';
    row.textContent = `[${formatTimestamp().slice(11)}] ${message}`;
    el.cameraLogList.prepend(row);
    while (el.cameraLogList.children.length > 50) {
      el.cameraLogList.lastElementChild.remove();
    }
  }

  function wsSend(payload) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify(payload));
    }
  }

  function broadcastMeta() {
    const meta = {
      motionEnabled: state.motionEnabled,
      motionSensitivity: state.motionSensitivity,
      torchOn: state.torchOn,
      blackMode: state.blackMode,
      sirenActive: siren.active,
      facingMode: state.facingMode,
      audioEnabled: state.audioEnabled,
      battery: state.batteryInfo
    };
    wsSend({ type: 'camera-meta', meta });
    for (const peer of state.peers.values()) {
      peer.messenger.send(peer.dc, { type: 'meta-sync', meta });
    }
  }

  async function requestWakeLock() {
    if (!('wakeLock' in navigator)) {
      el.wakeLockBadge.textContent = 'Wake Lock: Unsupported';
      return;
    }
    try {
      state.wakeLock = await navigator.wakeLock.request('screen');
      el.wakeLockBadge.textContent = 'Screen Awake Locked';
      el.wakeLockBadge.className = 'badge badge-ok';
      state.wakeLock.addEventListener('release', () => {
        if (state.running) {
          el.wakeLockBadge.textContent = 'Wake Lock: Released';
          el.wakeLockBadge.className = 'badge badge-warn';
        }
      });
    } catch (_) {
      el.wakeLockBadge.textContent = 'Wake Lock: Denied';
      el.wakeLockBadge.className = 'badge badge-warn';
    }
  }

  async function releaseWakeLock() {
    if (state.wakeLock) {
      try { await state.wakeLock.release(); } catch (_) {}
      state.wakeLock = null;
    }
  }

  async function initBatteryMonitor() {
    if (typeof navigator.getBattery !== 'function') {
      el.batteryVal.textContent = 'N/A';
      return;
    }
    try {
      const bat = await navigator.getBattery();
      const updateBat = () => {
        const pct = Math.round(bat.level * 100);
        const charging = bat.charging;
        state.batteryInfo = { level: pct, charging };
        el.batteryVal.textContent = `${pct}%${charging ? ' ⚡' : ''}`;
        if (state.running) broadcastMeta();
      };
      updateBat();
      bat.addEventListener('levelchange', updateBat);
      bat.addEventListener('chargingchange', updateBat);
    } catch (_) {
      el.batteryVal.textContent = 'N/A';
    }
  }

  function renderPinDisplay() {
    el.displayPin.textContent = state.pinVisible ? state.pin : '••••••';
    el.togglePinBtn.textContent = state.pinVisible ? 'Hide' : 'Show';
  }

  async function refreshQrCode() {
    const joinUrl = `${window.location.origin}/viewer.html?room=${encodeURIComponent(state.roomId)}`;
    try {
      const res = await fetch(`/api/qr?text=${encodeURIComponent(joinUrl)}`);
      if (!res.ok) return;
      const data = await res.json();
      el.roomQrImg.src = data.dataUrl;
      el.roomQrImg.classList.remove('hidden');
    } catch (_) {}
  }

  async function renderVault() {
    for (const oldUrl of state.vaultObjectUrls) {
      try { URL.revokeObjectURL(oldUrl); } catch (_) {}
    }
    state.vaultObjectUrls = [];

    const items = await vault.list();
    el.cameraVaultList.textContent = '';
    if (items.length === 0) {
      const empty = document.createElement('p');
      empty.textContent = 'No snapshots or recorded clips yet.';
      empty.style.fontSize = '0.85rem';
      el.cameraVaultList.appendChild(empty);
      return;
    }

    for (const item of items) {
      const card = document.createElement('div');
      card.className = 'gallery-item';

      const meta = document.createElement('div');
      meta.className = 'gallery-meta';
      const left = document.createElement('span');
      left.textContent = `${item.label} • ${formatTimestamp(item.createdAt).slice(11)}`;
      meta.appendChild(left);

      const actions = document.createElement('div');
      actions.style.display = 'flex';
      actions.style.gap = '6px';

      let mediaUrl = item.dataUrl;
      if (!mediaUrl && item.blob) {
        mediaUrl = URL.createObjectURL(item.blob);
        state.vaultObjectUrls.push(mediaUrl);
      }

      if (item.kind === 'photo' && mediaUrl) {
        const img = document.createElement('img');
        img.src = mediaUrl;
        img.alt = item.label;
        card.appendChild(img);
      } else if (item.kind === 'video' && mediaUrl) {
        const vid = document.createElement('video');
        vid.src = mediaUrl;
        vid.controls = true;
        card.appendChild(vid);
      } else if (item.kind === 'audio' && mediaUrl) {
        const aud = document.createElement('audio');
        aud.src = mediaUrl;
        aud.controls = true;
        card.appendChild(aud);
      }

      const dlBtn = document.createElement('button');
      dlBtn.className = 'btn btn-sm';
      dlBtn.type = 'button';
      dlBtn.textContent = 'Download';
      dlBtn.addEventListener('click', () => {
        if (mediaUrl) triggerDownload(mediaUrl, item.filename);
      });

      const delBtn = document.createElement('button');
      delBtn.className = 'btn btn-sm btn-danger';
      delBtn.type = 'button';
      delBtn.textContent = 'Delete';
      delBtn.addEventListener('click', async () => {
        await vault.remove(item.id);
        renderVault();
      });

      actions.appendChild(dlBtn);
      actions.appendChild(delBtn);
      meta.appendChild(actions);
      card.appendChild(meta);
      el.cameraVaultList.appendChild(card);
    }
  }

  async function savePhotoSnapshot(label = 'Snapshot', broadcast = true) {
    if (!el.localPreview.videoWidth) return null;
    const dataUrl = captureVideoFrame(el.localPreview, `${state.cameraName} [${state.roomId}]`, 1280, 0.85);
    const ts = Date.now();
    await vault.save({
      kind: 'photo',
      label,
      createdAt: ts,
      filename: `cctv-${state.roomId}-${ts}.jpg`,
      dataUrl
    });
    renderVault();

    if (broadcast) {
      for (const peer of state.peers.values()) {
        peer.messenger.send(peer.dc, {
          type: 'remote-photo',
          label,
          timestamp: ts,
          dataUrl
        });
      }
    }
    return dataUrl;
  }

  function startClipRecording({ durationMs = 0, label = 'Manual Clip' } = {}) {
    if (!state.localStream || typeof MediaRecorder === 'undefined') {
      addLog('MediaRecorder unavailable on this browser.');
      return;
    }
    if (state.mediaRecorder && state.mediaRecorder.state === 'recording') {
      return;
    }

    const mimeType = pickSupportedMimeType(false);
    try {
      state.mediaRecorder = mimeType
        ? new MediaRecorder(state.localStream, { mimeType })
        : new MediaRecorder(state.localStream);
    } catch (_) {
      state.mediaRecorder = new MediaRecorder(state.localStream);
    }

    state.recordChunks = [];
    state.recordSeconds = 0;

    state.mediaRecorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) state.recordChunks.push(ev.data);
    };

    state.mediaRecorder.onstop = async () => {
      clearInterval(state.recordTimer);
      el.manualRecordBtn.textContent = 'Record Clip';
      el.manualRecordBtn.classList.remove('btn-danger', 'active');
      const blobType = state.mediaRecorder?.mimeType || 'video/webm';
      const blob = new Blob(state.recordChunks, { type: blobType });
      if (blob.size > 0) {
        const ts = Date.now();
        await vault.save({
          kind: 'video',
          label,
          createdAt: ts,
          filename: `cctv-clip-${state.roomId}-${ts}.webm`,
          blob
        });
        addLog(`Saved ${label} (${Math.round(blob.size / 1024)} KB)`);
        renderVault();
      }
    };

    state.mediaRecorder.start(1000);
    el.manualRecordBtn.classList.add('btn-danger', 'active');
    el.manualRecordBtn.textContent = 'Stop Rec (00:00)';
    state.recordTimer = setInterval(() => {
      state.recordSeconds += 1;
      el.manualRecordBtn.textContent = `Stop Rec (${formatDuration(state.recordSeconds)})`;
    }, 1000);

    addLog(`Recording started: ${label}`);
    if (durationMs > 0) {
      setTimeout(() => {
        if (state.mediaRecorder && state.mediaRecorder.state === 'recording') {
          state.mediaRecorder.stop();
        }
      }, durationMs);
    }
  }

  function stopClipRecording() {
    if (state.mediaRecorder && state.mediaRecorder.state === 'recording') {
      state.mediaRecorder.stop();
    }
  }

  function startMotionLoop() {
    const canvas = document.createElement('canvas');
    canvas.width = 160;
    canvas.height = 90;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    state.prevGrayFrame = null;
    state.motionWarmupFrames = 8;

    state.motionTimer = setInterval(async () => {
      if (!state.running || !el.localPreview.videoWidth) return;
      ctx.drawImage(el.localPreview, 0, 0, canvas.width, canvas.height);
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      const gray = new Uint8Array(canvas.width * canvas.height);
      for (let i = 0, p = 0; i < img.length; i += 4, p += 1) {
        gray[p] = (img[i] * 0.299 + img[i + 1] * 0.587 + img[i + 2] * 0.114) | 0;
      }

      if (state.motionWarmupFrames > 0 || !state.prevGrayFrame) {
        state.prevGrayFrame = gray;
        state.motionWarmupFrames = Math.max(0, state.motionWarmupFrames - 1);
        return;
      }

      let changedPixels = 0;
      for (let i = 0; i < gray.length; i += 1) {
        if (Math.abs(gray[i] - state.prevGrayFrame[i]) > 24) {
          changedPixels += 1;
        }
      }
      state.prevGrayFrame = gray;

      const pct = Math.min(100, Number(((changedPixels / gray.length) * 100).toFixed(1)));
      el.motionLevelText.textContent = `${pct}%`;
      el.motionMeterBar.style.width = `${Math.min(100, pct * 4)}%`;

      const threshold = MOTION_THRESHOLDS[state.motionSensitivity] || 7;
      const now = Date.now();
      if (state.motionEnabled && pct >= threshold && now - state.lastMotionAt > 6500) {
        state.lastMotionAt = now;
        state.motionCount += 1;
        el.motionCountVal.textContent = String(state.motionCount);
        addLog(`Motion detected (${pct}%)`);

        const dataUrl = await savePhotoSnapshot(`Motion (${pct}%)`, false);
        wsSend({ type: 'motion-alert', timestamp: now, score: pct });
        for (const peer of state.peers.values()) {
          peer.messenger.send(peer.dc, {
            type: 'motion-event',
            timestamp: now,
            score: pct,
            dataUrl
          });
        }

        if (state.autoRecordMotion) {
          startClipRecording({ durationMs: 8000, label: `Motion Clip (${pct}%)` });
        }
      }
    }, 250);
  }

  async function toggleTorch(forceValue) {
    const track = state.localStream?.getVideoTracks()[0];
    if (!track) return;
    const caps = typeof track.getCapabilities === 'function' ? track.getCapabilities() : {};
    if (!caps.torch) {
      addLog('Torch/Flashlight not supported by this browser/camera.');
      return;
    }
    const next = typeof forceValue === 'boolean' ? forceValue : !state.torchOn;
    try {
      await track.applyConstraints({ advanced: [{ torch: next }] });
      state.torchOn = next;
      el.torchBtn.textContent = `Torch: ${next ? 'ON' : 'OFF'}`;
      el.torchBtn.classList.toggle('btn-active', next);
      broadcastMeta();
      addLog(`Torch turned ${next ? 'ON' : 'OFF'}`);
    } catch (_) {
      addLog('Failed to toggle torch.');
    }
  }

  async function switchCameraLens() {
    if (!state.running) return;
    const nextFacing = state.facingMode === 'environment' ? 'user' : 'environment';
    const preset = QUALITY_PRESETS[state.quality] || QUALITY_PRESETS['720p'];
    try {
      const tempStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: nextFacing }, ...preset },
        audio: false
      });
      const newVideoTrack = tempStream.getVideoTracks()[0];
      const oldVideoTrack = state.localStream.getVideoTracks()[0];

      if (oldVideoTrack) {
        state.localStream.removeTrack(oldVideoTrack);
        oldVideoTrack.stop();
      }
      state.localStream.addTrack(newVideoTrack);
      el.localPreview.srcObject = state.localStream;

      for (const peer of state.peers.values()) {
        const sender = peer.pc.getSenders().find((s) => s.track && s.track.kind === 'video');
        if (sender) {
          await sender.replaceTrack(newVideoTrack);
        }
      }

      state.facingMode = nextFacing;
      state.torchOn = false;
      el.torchBtn.textContent = 'Torch: OFF';
      el.torchBtn.classList.remove('btn-active');
      state.motionWarmupFrames = 6;
      broadcastMeta();
      addLog(`Switched to ${nextFacing === 'environment' ? 'Back' : 'Front'} camera`);
    } catch (err) {
      addLog(`Camera switch failed: ${err.message}`);
    }
  }

  function setBlackMode(enabled) {
    state.blackMode = Boolean(enabled);
    el.oledOverlay.classList.toggle('hidden', !state.blackMode);
    el.oledRoomInfo.textContent = `Room: ${state.roomId}`;
    broadcastMeta();
  }

  function setSiren(active) {
    if (active) {
      siren.start();
      el.sirenActiveBadge.classList.remove('hidden');
      el.stopSirenBtn.classList.remove('hidden');
      addLog('Deterrent siren activated remotely!');
    } else {
      siren.stop();
      el.sirenActiveBadge.classList.add('hidden');
      el.stopSirenBtn.classList.add('hidden');
      addLog('Siren stopped.');
    }
    broadcastMeta();
  }

  async function handleRemoteCommand(cmd, value) {
    switch (cmd) {
      case 'switch-camera':
        await switchCameraLens();
        break;
      case 'toggle-torch':
        await toggleTorch(typeof value === 'boolean' ? value : undefined);
        break;
      case 'set-motion':
        state.motionEnabled = Boolean(value?.enabled ?? !state.motionEnabled);
        if (value?.sensitivity && MOTION_THRESHOLDS[value.sensitivity]) {
          state.motionSensitivity = value.sensitivity;
        }
        el.toggleMotionBtn.textContent = `Motion: ${state.motionEnabled ? 'ON' : 'OFF'}`;
        el.toggleMotionBtn.classList.toggle('btn-active', state.motionEnabled);
        broadcastMeta();
        addLog(`Motion detection ${state.motionEnabled ? 'ON' : 'OFF'} (${state.motionSensitivity})`);
        break;
      case 'capture-photo':
        await savePhotoSnapshot('Remote Viewer Snapshot', true);
        addLog('Captured remote photo for viewer.');
        break;
      case 'siren':
        setSiren(Boolean(value));
        break;
      case 'black-mode':
        setBlackMode(Boolean(value));
        break;
      default:
        break;
    }
  }

  function closePeer(viewerId) {
    const peer = state.peers.get(viewerId);
    if (!peer) return;
    try { peer.dc?.close(); } catch (_) {}
    try { peer.pc?.close(); } catch (_) {}
    state.peers.delete(viewerId);
  }

  async function createPeerForViewer(viewerId) {
    closePeer(viewerId);

    const pc = new RTCPeerConnection({ iceServers: state.iceServers });
    const dc = pc.createDataChannel('cctv-data', { ordered: true });
    const messenger = new ChunkedDataMessenger(async (msg) => {
      if (msg && msg.type === 'command') {
        await handleRemoteCommand(msg.command, msg.value);
      }
    });

    const peerRecord = { pc, dc, messenger };
    state.peers.set(viewerId, peerRecord);

    dc.onopen = () => {
      addLog(`DataChannel open with viewer ${viewerId}`);
      broadcastMeta();
    };
    dc.onmessage = (ev) => messenger.handleIncoming(ev.data);

    const videoTrack = state.localStream.getVideoTracks()[0];
    if (videoTrack) pc.addTrack(videoTrack, state.localStream);

    const audioTrack = state.localStream.getAudioTracks()[0];
    if (audioTrack) {
      pc.addTrack(audioTrack, state.localStream);
    } else {
      pc.addTransceiver('audio', { direction: 'recvonly' });
    }

    pc.ontrack = (ev) => {
      if (ev.track.kind === 'audio') {
        const incoming = ev.streams[0] || new MediaStream([ev.track]);
        el.talkbackAudio.srcObject = incoming;
        el.talkbackAudio.play().catch(() => {});
        addLog('2-Way Talkback audio connected.');
      }
    };

    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        wsSend({
          type: 'webrtc-ice',
          viewerId,
          candidate: ev.candidate
        });
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed') {
        addLog(`WebRTC failed for ${viewerId}, restarting ICE...`);
        pc.restartIce();
      }
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    wsSend({
      type: 'webrtc-offer',
      viewerId,
      sdp: pc.localDescription
    });
  }

  function connectSignaling() {
    if (state.ws) {
      try { state.ws.close(); } catch (_) {}
    }

    el.wsStateVal.textContent = 'Connecting';
    const ws = new WebSocket(buildWsUrl());
    state.ws = ws;

    ws.onopen = () => {
      el.wsStateVal.textContent = 'Online';
      wsSend({
        type: 'register-camera',
        roomId: state.roomId,
        pin: state.pin,
        cameraSecret: state.cameraSecret,
        cameraName: state.cameraName
      });
    };

    ws.onmessage = async (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch (_) {
        return;
      }

      if (msg.type === 'registered-camera') {
        state.cameraSecret = msg.cameraSecret;
        el.viewerCountVal.textContent = String(msg.viewerCount || 0);
        broadcastMeta();
        addLog(`Registered camera room ${msg.roomId}`);
        for (const v of msg.viewers || []) {
          await createPeerForViewer(v.viewerId);
        }
      } else if (msg.type === 'viewer-joined') {
        el.viewerCountVal.textContent = String(msg.viewerCount || state.peers.size + 1);
        addLog(`Viewer joined: ${msg.viewerName || msg.viewerId}`);
        await createPeerForViewer(msg.viewerId);
      } else if (msg.type === 'viewer-left') {
        closePeer(msg.viewerId);
        el.viewerCountVal.textContent = String(msg.viewerCount || state.peers.size);
        addLog(`Viewer disconnected: ${msg.viewerId}`);
      } else if (msg.type === 'room-status') {
        el.viewerCountVal.textContent = String(msg.viewerCount || 0);
      } else if (msg.type === 'webrtc-answer') {
        const peer = state.peers.get(msg.viewerId);
        if (peer && msg.sdp) {
          await peer.pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
        }
      } else if (msg.type === 'webrtc-ice') {
        const peer = state.peers.get(msg.viewerId);
        if (peer && msg.candidate) {
          await peer.pc.addIceCandidate(new RTCIceCandidate(msg.candidate)).catch(() => {});
        }
      } else if (msg.type === 'remote-command') {
        await handleRemoteCommand(msg.command, msg.value);
      } else if (msg.type === 'auth-error') {
        showAlert(msg.error || 'Camera authorization failed.', 'error');
      }
    };

    ws.onclose = () => {
      el.wsStateVal.textContent = 'Offline';
      if (state.running) {
        addLog('Signaling disconnected. Reconnecting in 3s...');
        state.reconnectTimer = setTimeout(connectSignaling, 3000);
      }
    };
  }

  async function startCamera() {
    hideAlert();
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      showAlert('Browser camera access requires HTTPS (or localhost). Start server with "npm run start:https" and open the HTTPS URL.', 'error');
      return;
    }

    el.startCameraBtn.disabled = true;
    el.startCameraBtn.textContent = 'Starting Camera...';

    try {
      const serverInfo = await fetchServerInfo();
      state.iceServers = serverInfo.iceServers || [];

      state.cameraName = el.cameraNameInput.value.trim() || 'Spare Mobile Cam';
      state.facingMode = el.facingSelect.value;
      state.quality = el.qualitySelect.value;
      state.audioEnabled = el.enableAudioCheck.checked;
      state.autoRecordMotion = el.autoRecordMotionCheck.checked;
      state.motionSensitivity = el.motionSensitivitySelect.value;

      const preset = QUALITY_PRESETS[state.quality] || QUALITY_PRESETS['720p'];
      state.localStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: state.facingMode }, ...preset },
        audio: state.audioEnabled ? { echoCancellation: true, noiseSuppression: true } : false
      });

      const roomRes = await fetch('/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roomId: el.roomIdInput.value.trim() || undefined,
          pin: el.pinInput.value.trim() || undefined,
          cameraName: state.cameraName
        })
      });

      const roomData = await roomRes.json();
      if (!roomRes.ok) {
        throw new Error(roomData.error || 'Could not create CCTV room.');
      }

      state.roomId = roomData.roomId;
      state.pin = roomData.pin;
      state.cameraSecret = roomData.cameraSecret;
      state.running = true;

      el.localPreview.srcObject = state.localStream;
      el.displayRoomId.textContent = state.roomId;
      el.cameraHudTitle.textContent = `${state.cameraName} [${state.roomId}]`;
      renderPinDisplay();

      el.setupSection.classList.add('hidden');
      el.liveSection.classList.remove('hidden');
      el.headerBadge.textContent = `LIVE • ${state.roomId}`;
      el.headerBadge.className = 'badge badge-live';

      state.clockTimer = setInterval(() => {
        el.cameraHudClock.textContent = formatTimestamp();
      }, 1000);
      el.cameraHudClock.textContent = formatTimestamp();

      await refreshQrCode();
      await requestWakeLock();
      await initBatteryMonitor();
      await renderVault();

      connectSignaling();
      startMotionLoop();
      addLog('Security Camera initialized and waiting for viewers.');
    } catch (err) {
      if (state.localStream) {
        state.localStream.getTracks().forEach((t) => t.stop());
        state.localStream = null;
      }
      showAlert(`Camera start failed: ${err.message}`, 'error');
    } finally {
      el.startCameraBtn.disabled = false;
      el.startCameraBtn.textContent = 'Start Security Camera';
    }
  }

  async function stopCamera() {
    state.running = false;
    clearTimeout(state.reconnectTimer);
    clearInterval(state.motionTimer);
    clearInterval(state.clockTimer);
    stopClipRecording();
    siren.stop();
    setBlackMode(false);
    await releaseWakeLock();

    for (const viewerId of Array.from(state.peers.keys())) {
      closePeer(viewerId);
    }
    if (state.ws) {
      try { state.ws.close(); } catch (_) {}
      state.ws = null;
    }
    if (state.localStream) {
      state.localStream.getTracks().forEach((t) => t.stop());
      state.localStream = null;
    }

    el.liveSection.classList.add('hidden');
    el.setupSection.classList.remove('hidden');
    el.headerBadge.textContent = 'Standby';
    el.headerBadge.className = 'badge';
  }

  el.startCameraBtn.addEventListener('click', startCamera);
  el.stopCameraBtn.addEventListener('click', stopCamera);
  el.togglePinBtn.addEventListener('click', () => {
    state.pinVisible = !state.pinVisible;
    renderPinDisplay();
  });

  el.toggleMotionBtn.addEventListener('click', () => {
    state.motionEnabled = !state.motionEnabled;
    el.toggleMotionBtn.textContent = `Motion: ${state.motionEnabled ? 'ON' : 'OFF'}`;
    el.toggleMotionBtn.classList.toggle('btn-active', state.motionEnabled);
    broadcastMeta();
  });

  el.manualSnapshotBtn.addEventListener('click', () => savePhotoSnapshot('Manual Photo', true));
  el.manualRecordBtn.addEventListener('click', () => {
    if (state.mediaRecorder && state.mediaRecorder.state === 'recording') {
      stopClipRecording();
    } else {
      startClipRecording({ label: 'Manual Clip' });
    }
  });
  el.switchLensBtn.addEventListener('click', switchCameraLens);
  el.torchBtn.addEventListener('click', () => toggleTorch());
  el.stopSirenBtn.addEventListener('click', () => setSiren(false));
  el.oledSaverBtn.addEventListener('click', () => setBlackMode(true));

  // Double-tap OLED overlay to safely reveal controls
  el.oledOverlay.addEventListener('click', () => {
    const now = Date.now();
    if (now - state.lastTapAt < 450) {
      setBlackMode(false);
    }
    state.lastTapAt = now;
  });

  el.copyJoinLinkBtn.addEventListener('click', async () => {
    const url = `${window.location.origin}/viewer.html?room=${encodeURIComponent(state.roomId)}`;
    await navigator.clipboard?.writeText(url).catch(() => {});
    addLog('Viewer URL copied to clipboard.');
  });

  el.copyRoomPinBtn.addEventListener('click', async () => {
    const text = `Room ID: ${state.roomId}\nPIN: ${state.pin}\nViewer URL: ${window.location.origin}/viewer.html?room=${encodeURIComponent(state.roomId)}`;
    await navigator.clipboard?.writeText(text).catch(() => {});
    addLog('Room ID & PIN copied to clipboard.');
  });

  el.clearCameraVaultBtn.addEventListener('click', async () => {
    await vault.clearAll();
    renderVault();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.running) {
      requestWakeLock();
    }
  });

  if (!window.isSecureContext) {
    showAlert('Warning: Page is not HTTPS. Chrome/Safari block camera access on non-localhost HTTP URLs. Run "npm run start:https" for mobile LAN testing.', 'warn');
  }
})();
