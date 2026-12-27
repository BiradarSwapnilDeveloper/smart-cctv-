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
    EvidenceVault
  } = window.SmartCCTV;

  const el = {
    alert: document.getElementById('viewerAlert'),
    badge: document.getElementById('viewerStatusBadge'),
    connectSection: document.getElementById('connectSection'),
    monitorSection: document.getElementById('monitorSection'),
    joinRoomInput: document.getElementById('joinRoomInput'),
    joinPinInput: document.getElementById('joinPinInput'),
    viewerNameInput: document.getElementById('viewerNameInput'),
    joinBtn: document.getElementById('joinBtn'),
    feedLiveBadge: document.getElementById('feedLiveBadge'),
    viewerRoomPill: document.getElementById('viewerRoomPill'),
    enableAlertNotifBtn: document.getElementById('enableAlertNotifBtn'),
    disconnectBtn: document.getElementById('disconnectBtn'),
    remoteVideo: document.getElementById('remoteVideo'),
    viewerHudTitle: document.getElementById('viewerHudTitle'),
    viewerHudClock: document.getElementById('viewerHudClock'),
    offlineOverlay: document.getElementById('offlineOverlay'),
    offlineOverlayMsg: document.getElementById('offlineOverlayMsg'),
    audioMeterLabel: document.getElementById('audioMeterLabel'),
    audioMeterBar: document.getElementById('audioMeterBar'),
    muteAudioBtn: document.getElementById('muteAudioBtn'),
    talkbackBtn: document.getElementById('talkbackBtn'),
    viewerSnapshotBtn: document.getElementById('viewerSnapshotBtn'),
    remotePhotoBtn: document.getElementById('remotePhotoBtn'),
    recordVideoBtn: document.getElementById('recordVideoBtn'),
    recordVoiceBtn: document.getElementById('recordVoiceBtn'),
    zoomRange: document.getElementById('zoomRange'),
    zoomValLabel: document.getElementById('zoomValLabel'),
    nightBoostBtn: document.getElementById('nightBoostBtn'),
    camOnlineStat: document.getElementById('camOnlineStat'),
    camBatteryStat: document.getElementById('camBatteryStat'),
    rtcStateStat: document.getElementById('rtcStateStat'),
    roomViewersStat: document.getElementById('roomViewersStat'),
    cmdSwitchCamBtn: document.getElementById('cmdSwitchCamBtn'),
    cmdTorchBtn: document.getElementById('cmdTorchBtn'),
    cmdMotionBtn: document.getElementById('cmdMotionBtn'),
    cmdSensitivitySelect: document.getElementById('cmdSensitivitySelect'),
    cmdBlackModeBtn: document.getElementById('cmdBlackModeBtn'),
    cmdSirenBtn: document.getElementById('cmdSirenBtn'),
    viewerLogList: document.getElementById('viewerLogList'),
    viewerGalleryList: document.getElementById('viewerGalleryList'),
    clearViewerVaultBtn: document.getElementById('clearViewerVaultBtn')
  };

  const vault = new EvidenceVault('smart_cctv_viewer_vault_v1', 40);

  const state = {
    connected: false,
    roomId: '',
    pin: '',
    viewerName: 'Main Control Monitor',
    cameraName: 'Spare Mobile Cam',
    cameraMeta: {},
    iceServers: [],
    ws: null,
    pc: null,
    dc: null,
    messenger: null,
    remoteStream: null,
    talkbackStream: null,
    talkbackActive: false,
    audioMuted: false,
    nightBoost: false,
    alertsEnabled: false,
    videoRecorder: null,
    voiceRecorder: null,
    videoRecTimer: null,
    voiceRecTimer: null,
    audioCtx: null,
    meterRaf: null,
    clockTimer: null,
    reconnectTimer: null,
    manualDisconnect: false,
    galleryObjectUrls: []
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
    el.viewerLogList.prepend(row);
    while (el.viewerLogList.children.length > 60) {
      el.viewerLogList.lastElementChild.remove();
    }
  }

  function playAlertChime() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 880;
      gain.gain.value = 0.14;
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      setTimeout(() => {
        try { osc.stop(); } catch (_) {}
        try { ctx.close(); } catch (_) {}
      }, 220);
    } catch (_) {}
  }

  function sendCommand(command, value) {
    if (state.messenger && state.dc && state.dc.readyState === 'open') {
      state.messenger.send(state.dc, { type: 'command', command, value });
      return;
    }
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify({ type: 'remote-command', command, value }));
    }
  }

  function applyCameraMeta(meta) {
    if (!meta || typeof meta !== 'object') return;
    state.cameraMeta = meta;

    if (meta.battery && typeof meta.battery.level === 'number') {
      el.camBatteryStat.textContent = `${meta.battery.level}%${meta.battery.charging ? ' ⚡' : ''}`;
    }

    if (typeof meta.torchOn === 'boolean') {
      el.cmdTorchBtn.textContent = `Torch: ${meta.torchOn ? 'ON' : 'OFF'}`;
      el.cmdTorchBtn.classList.toggle('btn-active', meta.torchOn);
    }

    if (typeof meta.motionEnabled === 'boolean') {
      el.cmdMotionBtn.textContent = `Motion: ${meta.motionEnabled ? 'ON' : 'OFF'}`;
      el.cmdMotionBtn.classList.toggle('btn-active', meta.motionEnabled);
    }

    if (meta.motionSensitivity) {
      el.cmdSensitivitySelect.value = meta.motionSensitivity;
    }

    if (typeof meta.blackMode === 'boolean') {
      el.cmdBlackModeBtn.textContent = `Black Saver: ${meta.blackMode ? 'ON' : 'OFF'}`;
      el.cmdBlackModeBtn.classList.toggle('btn-active', meta.blackMode);
    }

    if (typeof meta.sirenActive === 'boolean') {
      el.cmdSirenBtn.textContent = meta.sirenActive ? 'Stop Alarm Siren' : 'Trigger Alarm Siren';
      el.cmdSirenBtn.classList.toggle('active', meta.sirenActive);
    }
  }

  async function renderGallery() {
    for (const oldUrl of state.galleryObjectUrls) {
      try { URL.revokeObjectURL(oldUrl); } catch (_) {}
    }
    state.galleryObjectUrls = [];

    const items = await vault.list();
    el.viewerGalleryList.textContent = '';
    if (items.length === 0) {
      const empty = document.createElement('p');
      empty.textContent = 'Captured photos aur recordings yahan dikhengi.';
      empty.style.fontSize = '0.85rem';
      el.viewerGalleryList.appendChild(empty);
      return;
    }

    for (const item of items) {
      const card = document.createElement('div');
      card.className = 'gallery-item';

      let mediaUrl = item.dataUrl;
      if (!mediaUrl && item.blob) {
        mediaUrl = URL.createObjectURL(item.blob);
        state.galleryObjectUrls.push(mediaUrl);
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

      const meta = document.createElement('div');
      meta.className = 'gallery-meta';
      const labelSpan = document.createElement('span');
      labelSpan.textContent = `${item.label} • ${formatTimestamp(item.createdAt).slice(11)}`;
      meta.appendChild(labelSpan);

      const actions = document.createElement('div');
      actions.style.display = 'flex';
      actions.style.gap = '6px';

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
        renderGallery();
      });

      actions.appendChild(dlBtn);
      actions.appendChild(delBtn);
      meta.appendChild(actions);
      card.appendChild(meta);
      el.viewerGalleryList.appendChild(card);
    }
  }

  function startAudioMeter(stream) {
    stopAudioMeter();
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx || !stream || stream.getAudioTracks().length === 0) {
      el.audioMeterLabel.textContent = 'No Camera Mic';
      return;
    }
    try {
      state.audioCtx = new AudioCtx();
      const source = state.audioCtx.createMediaStreamSource(stream);
      const analyser = state.audioCtx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      const buf = new Uint8Array(analyser.frequencyBinCount);

      const tick = () => {
        analyser.getByteFrequencyData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i += 1) sum += buf[i];
        const avg = sum / buf.length;
        const pct = Math.min(100, Math.round((avg / 128) * 100));
        el.audioMeterBar.style.width = `${pct}%`;
        el.audioMeterLabel.textContent = state.audioMuted ? `Muted (${pct}%)` : `Live (${pct}%)`;
        state.meterRaf = requestAnimationFrame(tick);
      };
      tick();
    } catch (_) {}
  }

  function stopAudioMeter() {
    if (state.meterRaf) {
      cancelAnimationFrame(state.meterRaf);
      state.meterRaf = null;
    }
    if (state.audioCtx) {
      try { state.audioCtx.close(); } catch (_) {}
      state.audioCtx = null;
    }
    el.audioMeterBar.style.width = '0%';
  }

  function closePeerConnection() {
    stopAudioMeter();
    if (state.dc) {
      try { state.dc.close(); } catch (_) {}
      state.dc = null;
    }
    if (state.pc) {
      try { state.pc.close(); } catch (_) {}
      state.pc = null;
    }
    state.remoteStream = null;
    el.remoteVideo.srcObject = null;
  }

  function setupPeerConnection() {
    closePeerConnection();

    const pc = new RTCPeerConnection({ iceServers: state.iceServers });
    state.pc = pc;
    state.remoteStream = new MediaStream();
    el.remoteVideo.srcObject = state.remoteStream;
    el.remoteVideo.muted = state.audioMuted;

    state.messenger = new ChunkedDataMessenger(async (msg) => {
      if (!msg || typeof msg.type !== 'string') return;
      if (msg.type === 'meta-sync') {
        applyCameraMeta(msg.meta);
      } else if (msg.type === 'remote-photo' && msg.dataUrl) {
        await vault.save({
          kind: 'photo',
          label: msg.label || 'Remote HD Snapshot',
          createdAt: msg.timestamp || Date.now(),
          filename: `cctv-remote-${state.roomId}-${Date.now()}.jpg`,
          dataUrl: msg.dataUrl
        });
        addLog('Received high-res photo from spare mobile.');
        renderGallery();
      } else if (msg.type === 'motion-event') {
        addLog(`Motion Alert (${msg.score}%)`);
        if (state.alertsEnabled) {
          playAlertChime();
          if (typeof Notification === 'function' && Notification.permission === 'granted') {
            new Notification(`Motion Detected [${state.roomId}]`, {
              body: `${state.cameraName}: ${msg.score}% movement detected`
            });
          }
        }
        if (msg.dataUrl) {
          await vault.save({
            kind: 'photo',
            label: `Motion (${msg.score}%)`,
            createdAt: msg.timestamp || Date.now(),
            filename: `cctv-motion-${state.roomId}-${Date.now()}.jpg`,
            dataUrl: msg.dataUrl
          });
          renderGallery();
        }
      }
    });

    pc.ondatachannel = (ev) => {
      const dc = ev.channel;
      state.dc = dc;
      dc.onmessage = (msgEv) => state.messenger.handleIncoming(msgEv.data);
      dc.onopen = () => addLog('Control DataChannel connected.');
    };

    pc.ontrack = (ev) => {
      state.remoteStream.addTrack(ev.track);
      el.remoteVideo.srcObject = state.remoteStream;
      el.remoteVideo.play().catch(() => {
        el.remoteVideo.muted = true;
        state.audioMuted = true;
        el.muteAudioBtn.textContent = 'Audio: MUTED (Click to Unmute)';
        el.muteAudioBtn.classList.remove('btn-active');
        el.remoteVideo.play().catch(() => {});
      });
      el.offlineOverlay.classList.add('hidden');
      el.feedLiveBadge.textContent = 'LIVE FEED';
      el.feedLiveBadge.className = 'badge badge-live';
      if (ev.track.kind === 'audio') {
        startAudioMeter(state.remoteStream);
      }
    };

    pc.onicecandidate = (ev) => {
      if (ev.candidate && state.ws?.readyState === WebSocket.OPEN) {
        state.ws.send(JSON.stringify({
          type: 'webrtc-ice',
          candidate: ev.candidate
        }));
      }
    };

    pc.onconnectionstatechange = () => {
      el.rtcStateStat.textContent = pc.connectionState;
      if (pc.connectionState === 'connected') {
        addLog('WebRTC peer-to-peer stream connected.');
      } else if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
        el.feedLiveBadge.textContent = 'Reconnecting...';
        el.feedLiveBadge.className = 'badge badge-warn';
      }
    };

    return pc;
  }

  function connectViewerSocket() {
    if (state.ws) {
      try { state.ws.close(); } catch (_) {}
    }
    clearTimeout(state.reconnectTimer);

    const ws = new WebSocket(buildWsUrl());
    state.ws = ws;

    ws.onopen = () => {
      ws.send(JSON.stringify({
        type: 'join-viewer',
        roomId: state.roomId,
        pin: state.pin,
        viewerName: state.viewerName
      }));
    };

    ws.onmessage = async (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch (_) {
        return;
      }

      if (msg.type === 'auth-error') {
        state.manualDisconnect = true;
        showAlert(msg.error || 'Authentication failed.', 'error');
        el.joinBtn.disabled = false;
        el.joinBtn.textContent = 'Connect to Live Feed';
        ws.close();
        return;
      }

      if (msg.type === 'registered-viewer') {
        state.connected = true;
        state.cameraName = msg.cameraName || 'Spare Mobile Cam';
        el.connectSection.classList.add('hidden');
        el.monitorSection.classList.remove('hidden');
        el.viewerRoomPill.textContent = `Room: ${msg.roomId}`;
        el.viewerHudTitle.textContent = `${state.cameraName} [${msg.roomId}]`;
        el.badge.textContent = `Connected • ${msg.roomId}`;
        el.badge.className = 'badge badge-ok';
        el.roomViewersStat.textContent = String(msg.viewerCount || 1);
        el.camOnlineStat.textContent = msg.cameraOnline ? 'Online' : 'Offline';

        if (!msg.cameraOnline) {
          el.offlineOverlay.classList.remove('hidden');
          el.offlineOverlayMsg.textContent = 'Spare mobile is currently offline. Waiting for camera to start...';
        } else {
          el.offlineOverlay.classList.remove('hidden');
          el.offlineOverlayMsg.textContent = 'Camera is online. Negotiating WebRTC stream...';
        }

        applyCameraMeta(msg.cameraMeta);
        await renderGallery();

        clearInterval(state.clockTimer);
        state.clockTimer = setInterval(() => {
          el.viewerHudClock.textContent = formatTimestamp();
        }, 1000);
        el.viewerHudClock.textContent = formatTimestamp();
        addLog(`Joined room ${msg.roomId}`);
      } else if (msg.type === 'camera-online') {
        state.cameraName = msg.cameraName || state.cameraName;
        el.camOnlineStat.textContent = 'Online';
        el.offlineOverlayMsg.textContent = 'Camera reconnected! Negotiating stream...';
        applyCameraMeta(msg.cameraMeta);
        addLog('Camera came online.');
      } else if (msg.type === 'camera-offline') {
        el.camOnlineStat.textContent = 'Offline';
        el.feedLiveBadge.textContent = 'Camera Offline';
        el.feedLiveBadge.className = 'badge badge-warn';
        el.offlineOverlay.classList.remove('hidden');
        el.offlineOverlayMsg.textContent = 'Spare mobile disconnected. Waiting for auto-reconnect...';
        addLog('Camera went offline.');
      } else if (msg.type === 'room-status') {
        el.roomViewersStat.textContent = String(msg.viewerCount || 1);
        el.camOnlineStat.textContent = msg.cameraOnline ? 'Online' : 'Offline';
        if (msg.cameraMeta) applyCameraMeta(msg.cameraMeta);
      } else if (msg.type === 'camera-meta') {
        applyCameraMeta(msg.meta);
      } else if (msg.type === 'webrtc-offer') {
        const pc = setupPeerConnection();
        await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
        // Pre-enable bidirectional audio transceiver so 2-Way Talkback works without renegotiation
        const audioTransceiver = pc.getTransceivers().find((t) => t.receiver?.track?.kind === 'audio');
        if (audioTransceiver) {
          if (audioTransceiver.direction === 'recvonly') {
            audioTransceiver.direction = 'sendrecv';
          } else if (audioTransceiver.direction === 'inactive') {
            audioTransceiver.direction = 'sendonly';
          }
        }
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        ws.send(JSON.stringify({
          type: 'webrtc-answer',
          sdp: pc.localDescription
        }));
      } else if (msg.type === 'webrtc-ice') {
        if (state.pc && msg.candidate) {
          await state.pc.addIceCandidate(new RTCIceCandidate(msg.candidate)).catch(() => {});
        }
      } else if (msg.type === 'motion-alert') {
        addLog(`Motion Event (${msg.score}%)`);
      }
    };

    ws.onclose = () => {
      el.joinBtn.disabled = false;
      el.joinBtn.textContent = 'Connect to Live Feed';
      if (state.connected && !state.manualDisconnect) {
        el.badge.textContent = 'Reconnecting...';
        el.badge.className = 'badge badge-warn';
        addLog('Signaling disconnected. Reconnecting in 3s...');
        state.reconnectTimer = setTimeout(connectViewerSocket, 3000);
      } else {
        el.badge.textContent = 'Disconnected';
        el.badge.className = 'badge';
      }
    };
  }

  async function joinRoom() {
    hideAlert();
    const roomId = el.joinRoomInput.value.trim().toUpperCase();
    const pin = el.joinPinInput.value.trim();
    const viewerName = el.viewerNameInput.value.trim() || 'Main Control Monitor';

    if (!roomId || !pin) {
      showAlert('Room ID aur Secret PIN dono zaroori hain.', 'error');
      return;
    }

    el.joinBtn.disabled = true;
    el.joinBtn.textContent = 'Connecting...';

    try {
      const info = await fetchServerInfo();
      state.iceServers = info.iceServers || [];
      state.roomId = roomId;
      state.pin = pin;
      state.viewerName = viewerName;
      state.manualDisconnect = false;
      connectViewerSocket();
    } catch (err) {
      showAlert(`Connection failed: ${err.message}`, 'error');
      el.joinBtn.disabled = false;
      el.joinBtn.textContent = 'Connect to Live Feed';
    }
  }

  function toggleAudioMute() {
    state.audioMuted = !state.audioMuted;
    el.remoteVideo.muted = state.audioMuted;
    el.muteAudioBtn.textContent = state.audioMuted ? 'Audio: MUTED' : 'Audio: ON';
    el.muteAudioBtn.classList.toggle('btn-active', !state.audioMuted);
  }

  async function toggleTalkback() {
    if (!state.pc) return;
    if (state.talkbackActive) {
      const audioSender = state.pc.getSenders().find((s) => s.track?.kind === 'audio' || state.pc.getTransceivers().some((t) => t.sender === s && t.receiver?.track?.kind === 'audio'));
      if (audioSender) {
        await audioSender.replaceTrack(null).catch(() => {});
      }
      if (state.talkbackStream) {
        state.talkbackStream.getTracks().forEach((t) => t.stop());
        state.talkbackStream = null;
      }
      state.talkbackActive = false;
      el.talkbackBtn.textContent = 'Talk (2-Way Mic): OFF';
      el.talkbackBtn.classList.remove('btn-danger', 'active');
      addLog('2-Way Talkback OFF');
      return;
    }

    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      showAlert('2-Way Talkback requires HTTPS (or localhost) microphone access.', 'warn');
      return;
    }

    try {
      state.talkbackStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
        video: false
      });
      const micTrack = state.talkbackStream.getAudioTracks()[0];
      const audioTransceiver = state.pc.getTransceivers().find((t) => t.receiver?.track?.kind === 'audio');
      if (audioTransceiver && audioTransceiver.sender) {
        await audioTransceiver.sender.replaceTrack(micTrack);
      } else {
        state.pc.addTrack(micTrack, state.talkbackStream);
      }
      state.talkbackActive = true;
      el.talkbackBtn.textContent = 'Talk (2-Way Mic): LIVE';
      el.talkbackBtn.classList.add('btn-danger', 'active');
      addLog('2-Way Talkback LIVE');
    } catch (err) {
      showAlert(`Microphone error: ${err.message}`, 'error');
    }
  }

  async function takeViewerSnapshot() {
    if (!el.remoteVideo.videoWidth) {
      showAlert('Live video stream abhi ready nahi hai.', 'warn');
      return;
    }
    const dataUrl = captureVideoFrame(el.remoteVideo, `${state.cameraName} [${state.roomId}]`, 1280, 0.9);
    const ts = Date.now();
    await vault.save({
      kind: 'photo',
      label: 'Viewer Snapshot',
      createdAt: ts,
      filename: `viewer-snap-${state.roomId}-${ts}.jpg`,
      dataUrl
    });
    addLog('Saved live viewer snapshot.');
    renderGallery();
  }

  function toggleStreamRecording(audioOnly) {
    const activeRecorder = audioOnly ? state.voiceRecorder : state.videoRecorder;
    if (activeRecorder && activeRecorder.state === 'recording') {
      activeRecorder.stop();
      return;
    }

    if (!state.remoteStream || typeof MediaRecorder === 'undefined') {
      showAlert('Live stream ya MediaRecorder available nahi hai.', 'warn');
      return;
    }

    let targetStream = state.remoteStream;
    if (audioOnly) {
      const audioTracks = state.remoteStream.getAudioTracks();
      if (audioTracks.length === 0) {
        showAlert('Camera microphone stream active nahi hai.', 'warn');
        return;
      }
      targetStream = new MediaStream(audioTracks);
    } else if (state.remoteStream.getTracks().length === 0) {
      showAlert('Video stream abhi start nahi hui hai.', 'warn');
      return;
    }

    const mimeType = pickSupportedMimeType(audioOnly);
    let recorder;
    try {
      recorder = mimeType ? new MediaRecorder(targetStream, { mimeType }) : new MediaRecorder(targetStream);
    } catch (_) {
      recorder = new MediaRecorder(targetStream);
    }

    const chunks = [];
    let seconds = 0;
    const btn = audioOnly ? el.recordVoiceBtn : el.recordVideoBtn;
    const idleText = audioOnly ? 'Record Voice Only' : 'Record Video+Audio';

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) chunks.push(ev.data);
    };

    recorder.onstop = async () => {
      clearInterval(audioOnly ? state.voiceRecTimer : state.videoRecTimer);
      btn.textContent = idleText;
      btn.classList.remove('btn-danger', 'active');
      const blob = new Blob(chunks, { type: recorder.mimeType || (audioOnly ? 'audio/webm' : 'video/webm') });
      if (blob.size > 0) {
        const ts = Date.now();
        await vault.save({
          kind: audioOnly ? 'audio' : 'video',
          label: audioOnly ? 'Voice Recording' : 'Video+Audio Recording',
          createdAt: ts,
          filename: `cctv-${audioOnly ? 'voice' : 'video'}-${state.roomId}-${ts}.webm`,
          blob
        });
        addLog(`Saved ${audioOnly ? 'voice' : 'video'} clip (${Math.round(blob.size / 1024)} KB)`);
        renderGallery();
      }
    };

    recorder.start(1000);
    btn.classList.add('btn-danger', 'active');
    btn.textContent = `Stop (${formatDuration(0)})`;
    const timer = setInterval(() => {
      seconds += 1;
      btn.textContent = `Stop (${formatDuration(seconds)})`;
    }, 1000);

    if (audioOnly) {
      state.voiceRecorder = recorder;
      state.voiceRecTimer = timer;
    } else {
      state.videoRecorder = recorder;
      state.videoRecTimer = timer;
    }
    addLog(`Started ${audioOnly ? 'voice' : 'video+audio'} recording.`);
  }

  function disconnectViewer() {
    state.manualDisconnect = true;
    state.connected = false;
    clearTimeout(state.reconnectTimer);
    clearInterval(state.clockTimer);
    if (state.videoRecorder && state.videoRecorder.state === 'recording') state.videoRecorder.stop();
    if (state.voiceRecorder && state.voiceRecorder.state === 'recording') state.voiceRecorder.stop();
    if (state.talkbackStream) {
      state.talkbackStream.getTracks().forEach((t) => t.stop());
      state.talkbackStream = null;
    }
    state.talkbackActive = false;
    closePeerConnection();
    if (state.ws) {
      try { state.ws.close(); } catch (_) {}
      state.ws = null;
    }
    el.monitorSection.classList.add('hidden');
    el.connectSection.classList.remove('hidden');
    el.badge.textContent = 'Disconnected';
    el.badge.className = 'badge';
  }

  el.joinBtn.addEventListener('click', joinRoom);
  el.disconnectBtn.addEventListener('click', disconnectViewer);
  el.muteAudioBtn.addEventListener('click', toggleAudioMute);
  el.talkbackBtn.addEventListener('click', toggleTalkback);
  el.viewerSnapshotBtn.addEventListener('click', takeViewerSnapshot);
  el.remotePhotoBtn.addEventListener('click', () => {
    sendCommand('capture-photo', true);
    addLog('Requested high-res snapshot from camera...');
  });
  el.recordVideoBtn.addEventListener('click', () => toggleStreamRecording(false));
  el.recordVoiceBtn.addEventListener('click', () => toggleStreamRecording(true));

  el.zoomRange.addEventListener('input', () => {
    const z = Number(el.zoomRange.value || 1);
    el.zoomValLabel.textContent = `${z.toFixed(2).replace(/\.00$/, '.0')}x`;
    el.remoteVideo.style.transform = `scale(${z})`;
  });

  el.nightBoostBtn.addEventListener('click', () => {
    state.nightBoost = !state.nightBoost;
    el.remoteVideo.classList.toggle('night-boost', state.nightBoost);
    el.nightBoostBtn.textContent = state.nightBoost ? 'ON' : 'OFF';
    el.nightBoostBtn.classList.toggle('btn-active', state.nightBoost);
  });

  el.enableAlertNotifBtn.addEventListener('click', async () => {
    state.alertsEnabled = !state.alertsEnabled;
    if (state.alertsEnabled && typeof Notification === 'function' && Notification.permission === 'default') {
      await Notification.requestPermission().catch(() => {});
    }
    el.enableAlertNotifBtn.textContent = state.alertsEnabled ? 'Motion Alerts: ON' : 'Enable Motion Alerts';
    el.enableAlertNotifBtn.classList.toggle('btn-active', state.alertsEnabled);
  });

  el.cmdSwitchCamBtn.addEventListener('click', () => sendCommand('switch-camera', true));
  el.cmdTorchBtn.addEventListener('click', () => sendCommand('toggle-torch', !state.cameraMeta.torchOn));
  el.cmdMotionBtn.addEventListener('click', () => {
    const next = state.cameraMeta.motionEnabled === false;
    sendCommand('set-motion', { enabled: next, sensitivity: el.cmdSensitivitySelect.value });
  });
  el.cmdSensitivitySelect.addEventListener('change', () => {
    sendCommand('set-motion', {
      enabled: state.cameraMeta.motionEnabled !== false,
      sensitivity: el.cmdSensitivitySelect.value
    });
  });
  el.cmdBlackModeBtn.addEventListener('click', () => sendCommand('black-mode', !state.cameraMeta.blackMode));
  el.cmdSirenBtn.addEventListener('click', () => sendCommand('siren', !state.cameraMeta.sirenActive));

  el.clearViewerVaultBtn.addEventListener('click', async () => {
    await vault.clearAll();
    renderGallery();
  });

  // Pre-fill Room ID from QR scan query (?room=...)
  const params = new URLSearchParams(window.location.search);
  const preRoom = params.get('room');
  if (preRoom) {
    el.joinRoomInput.value = preRoom.toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 16);
  }
})();
