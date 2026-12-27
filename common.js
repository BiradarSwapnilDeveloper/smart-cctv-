(() => {
  'use strict';

  function buildWsUrl() {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}/ws`;
  }

  async function fetchServerInfo() {
    try {
      const res = await fetch('/api/server-info', { cache: 'no-store' });
      if (!res.ok) throw new Error('Failed to load server info');
      return await res.json();
    } catch (_) {
      return {
        isHttps: window.location.protocol === 'https:',
        lanUrls: [],
        iceServers: [
          { urls: 'stun:stun.l.google.com:19302' },
          { urls: 'stun:stun1.l.google.com:19302' }
        ]
      };
    }
  }

  function formatTimestamp(ts = Date.now()) {
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function formatDuration(totalSec) {
    const s = Math.max(0, Math.floor(totalSec));
    const mins = Math.floor(s / 60);
    const secs = s % 60;
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }

  function stampWatermark(ctx, width, height, labelText) {
    const text = `${labelText || 'CCTV'} | ${formatTimestamp()}`;
    const fontSize = Math.max(13, Math.round(height * 0.028));
    ctx.save();
    ctx.font = `600 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
    const metrics = ctx.measureText(text);
    const padX = 10;
    const boxH = fontSize + 12;
    const boxW = metrics.width + padX * 2;
    ctx.fillStyle = 'rgba(2, 6, 23, 0.72)';
    ctx.fillRect(12, height - boxH - 12, boxW, boxH);
    ctx.fillStyle = '#f8fafc';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, 12 + padX, height - boxH / 2 - 12);
    ctx.restore();
  }

  function captureVideoFrame(videoEl, labelText, maxWidth = 1280, quality = 0.86) {
    const vw = videoEl.videoWidth || 640;
    const vh = videoEl.videoHeight || 360;
    const scale = vw > maxWidth ? maxWidth / vw : 1;
    const w = Math.round(vw * scale);
    const h = Math.round(vh * scale);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(videoEl, 0, 0, w, h);
    stampWatermark(ctx, w, h, labelText);
    return canvas.toDataURL('image/jpeg', quality);
  }

  function triggerDownload(urlOrDataUrl, filename) {
    const a = document.createElement('a');
    a.href = urlOrDataUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  function pickSupportedMimeType(audioOnly = false) {
    if (typeof MediaRecorder === 'undefined') return '';
    const candidates = audioOnly
      ? ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4']
      : ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'];
    for (const mime of candidates) {
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    }
    return '';
  }

  // Safely splits payloads > 12KB over WebRTC DataChannel
  class ChunkedDataMessenger {
    constructor(onMessage) {
      this.onMessage = onMessage;
      this.buffers = new Map();
      this.chunkSize = 12000;
    }

    send(channel, obj) {
      if (!channel || channel.readyState !== 'open') return false;
      const raw = JSON.stringify(obj);
      if (raw.length <= this.chunkSize) {
        channel.send(raw);
        return true;
      }
      const transferId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const total = Math.ceil(raw.length / this.chunkSize);
      for (let i = 0; i < total; i += 1) {
        const part = raw.slice(i * this.chunkSize, (i + 1) * this.chunkSize);
        channel.send(JSON.stringify({
          __chunked: true,
          transferId,
          index: i,
          total,
          part
        }));
      }
      return true;
    }

    handleIncoming(rawData) {
      let parsed;
      try {
        parsed = JSON.parse(rawData);
      } catch (_) {
        return;
      }
      if (!parsed || !parsed.__chunked) {
        this.onMessage(parsed);
        return;
      }
      const { transferId, index, total, part } = parsed;
      if (!transferId || typeof index !== 'number' || typeof total !== 'number' || total > 500) {
        return;
      }
      let entry = this.buffers.get(transferId);
      if (!entry) {
        entry = { total, parts: new Array(total), received: 0, createdAt: Date.now() };
        this.buffers.set(transferId, entry);
      }
      if (entry.parts[index] === undefined) {
        entry.parts[index] = part;
        entry.received += 1;
      }
      if (entry.received === entry.total) {
        this.buffers.delete(transferId);
        try {
          const fullObj = JSON.parse(entry.parts.join(''));
          this.onMessage(fullObj);
        } catch (_) {}
      }
      this._pruneStale();
    }

    _pruneStale() {
      const now = Date.now();
      for (const [id, entry] of this.buffers.entries()) {
        if (now - entry.createdAt > 30000) {
          this.buffers.delete(id);
        }
      }
    }
  }

  // IndexedDB local evidence vault (keeps max 40 latest snapshots/clips per browser)
  class EvidenceVault {
    constructor(dbName = 'smart_cctv_vault_v1', maxItems = 40) {
      this.dbName = dbName;
      this.storeName = 'items';
      this.maxItems = maxItems;
      this.dbPromise = null;
    }

    _open() {
      if (this.dbPromise) return this.dbPromise;
      if (!window.indexedDB) return Promise.resolve(null);
      this.dbPromise = new Promise((resolve) => {
        const req = window.indexedDB.open(this.dbName, 1);
        req.onupgradeneeded = (ev) => {
          const db = ev.target.result;
          if (!db.objectStoreNames.contains(this.storeName)) {
            db.createObjectStore(this.storeName, { keyPath: 'id' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      });
      return this.dbPromise;
    }

    async save(item) {
      const db = await this._open();
      if (!db) return item;
      const record = {
        id: item.id || `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        createdAt: item.createdAt || Date.now(),
        kind: item.kind || 'photo', // 'photo' | 'video' | 'audio'
        label: item.label || 'Capture',
        filename: item.filename || `cctv-${Date.now()}.jpg`,
        dataUrl: item.dataUrl || null,
        blob: item.blob || null
      };

      await new Promise((resolve) => {
        const tx = db.transaction(this.storeName, 'readwrite');
        tx.objectStore(this.storeName).put(record);
        tx.oncomplete = resolve;
        tx.onerror = resolve;
      });

      await this._trimOldest(db);
      return record;
    }

    async list() {
      const db = await this._open();
      if (!db) return [];
      return new Promise((resolve) => {
        const tx = db.transaction(this.storeName, 'readonly');
        const req = tx.objectStore(this.storeName).getAll();
        req.onsuccess = () => {
          const rows = (req.result || []).sort((a, b) => b.createdAt - a.createdAt);
          resolve(rows);
        };
        req.onerror = () => resolve([]);
      });
    }

    async remove(id) {
      const db = await this._open();
      if (!db) return;
      await new Promise((resolve) => {
        const tx = db.transaction(this.storeName, 'readwrite');
        tx.objectStore(this.storeName).delete(id);
        tx.oncomplete = resolve;
        tx.onerror = resolve;
      });
    }

    async clearAll() {
      const db = await this._open();
      if (!db) return;
      await new Promise((resolve) => {
        const tx = db.transaction(this.storeName, 'readwrite');
        tx.objectStore(this.storeName).clear();
        tx.oncomplete = resolve;
        tx.onerror = resolve;
      });
    }

    async _trimOldest(db) {
      const all = await this.list();
      if (all.length <= this.maxItems) return;
      const toDelete = all.slice(this.maxItems);
      await new Promise((resolve) => {
        const tx = db.transaction(this.storeName, 'readwrite');
        const store = tx.objectStore(this.storeName);
        for (const item of toDelete) {
          store.delete(item.id);
        }
        tx.oncomplete = resolve;
        tx.onerror = resolve;
      });
    }
  }

  class SirenSynth {
    constructor() {
      this.ctx = null;
      this.osc = null;
      this.gain = null;
      this.timer = null;
      this.active = false;
    }

    start() {
      if (this.active) return;
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      this.ctx = new AudioCtx();
      this.osc = this.ctx.createOscillator();
      this.gain = this.ctx.createGain();
      this.osc.type = 'sawtooth';
      this.osc.frequency.value = 740;
      this.gain.gain.value = 0.25;
      this.osc.connect(this.gain);
      this.gain.connect(this.ctx.destination);
      this.osc.start();
      this.active = true;

      let high = false;
      this.timer = setInterval(() => {
        if (!this.osc || !this.ctx) return;
        high = !high;
        this.osc.frequency.setValueAtTime(high ? 1120 : 680, this.ctx.currentTime);
      }, 280);
    }

    stop() {
      this.active = false;
      if (this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
      if (this.osc) {
        try { this.osc.stop(); } catch (_) {}
        this.osc.disconnect();
        this.osc = null;
      }
      if (this.gain) {
        this.gain.disconnect();
        this.gain = null;
      }
      if (this.ctx) {
        try { this.ctx.close(); } catch (_) {}
        this.ctx = null;
      }
    }
  }

  window.SmartCCTV = {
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
  };
})();
