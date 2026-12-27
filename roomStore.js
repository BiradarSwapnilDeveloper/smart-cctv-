const crypto = require('crypto');

const ROOM_ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const DEFAULT_MAX_VIEWERS = 5;
const MAX_PIN_ATTEMPTS = 5;
const LOCKOUT_MS = 60 * 1000;
const DEFAULT_ROOM_TTL_MS = 30 * 60 * 1000;

function normalizeRoomId(raw) {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, '');
}

function isValidRoomId(roomId) {
  return /^[A-Z0-9-]{4,16}$/.test(roomId);
}

function isValidPin(pin) {
  const s = String(pin || '').trim();
  return s.length >= 4 && s.length <= 16;
}

function sanitizeLabel(raw, fallback) {
  const cleaned = String(raw || '')
    .replace(/[\r\n\t<>]/g, ' ')
    .trim()
    .slice(0, 40);
  return cleaned || fallback;
}

function generateRoomId() {
  let out = '';
  for (let i = 0; i < 6; i += 1) {
    out += ROOM_ID_ALPHABET[crypto.randomInt(0, ROOM_ID_ALPHABET.length)];
  }
  return out;
}

function generatePin() {
  return String(crypto.randomInt(100000, 1000000));
}

function hashPin(pin, salt) {
  return crypto.scryptSync(String(pin), salt, 32).toString('hex');
}

function timingSafeHexEqual(hexA, hexB) {
  if (typeof hexA !== 'string' || typeof hexB !== 'string') return false;
  if (hexA.length !== hexB.length || hexA.length === 0) return false;
  const bufA = Buffer.from(hexA, 'hex');
  const bufB = Buffer.from(hexB, 'hex');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

class RoomStore {
  constructor(options = {}) {
    this.maxViewersPerRoom = options.maxViewersPerRoom || DEFAULT_MAX_VIEWERS;
    this.roomTtlMs = options.roomTtlMs || DEFAULT_ROOM_TTL_MS;
    this.rooms = new Map();
    this.failedAttempts = new Map();
  }

  createRoom({ roomId: requestedId, pin: requestedPin, cameraName } = {}) {
    let roomId = requestedId ? normalizeRoomId(requestedId) : '';
    if (requestedId && !isValidRoomId(roomId)) {
      return {
        ok: false,
        status: 400,
        error: 'Room ID must be 4-16 characters (letters, numbers, or hyphens).'
      };
    }

    if (!roomId) {
      for (let i = 0; i < 10; i += 1) {
        const candidate = generateRoomId();
        if (!this.rooms.has(candidate)) {
          roomId = candidate;
          break;
        }
      }
      if (!roomId) {
        return { ok: false, status: 503, error: 'Unable to allocate unique Room ID.' };
      }
    }

    const existing = this.rooms.get(roomId);
    if (existing && (existing.cameraOnline || existing.viewers.size > 0)) {
      return {
        ok: false,
        status: 409,
        error: 'Room ID is already in use. Choose another Room ID.'
      };
    }

    const pin = requestedPin !== undefined && requestedPin !== ''
      ? String(requestedPin).trim()
      : generatePin();

    if (!isValidPin(pin)) {
      return {
        ok: false,
        status: 400,
        error: 'PIN must be 4 to 16 characters long.'
      };
    }

    const pinSalt = crypto.randomBytes(16).toString('hex');
    const pinHash = hashPin(pin, pinSalt);
    const cameraSecret = crypto.randomBytes(16).toString('hex');
    const safeCameraName = sanitizeLabel(cameraName, 'Spare Mobile Cam');

    const now = Date.now();
    this.rooms.set(roomId, {
      roomId,
      pinSalt,
      pinHash,
      cameraSecret,
      cameraName: safeCameraName,
      cameraWs: null,
      cameraOnline: false,
      cameraMeta: {},
      viewers: new Map(),
      createdAt: now,
      lastActivityAt: now
    });

    return {
      ok: true,
      roomId,
      pin,
      cameraSecret,
      cameraName: safeCameraName
    };
  }

  registerCamera({ roomId: rawRoomId, pin, cameraSecret, cameraName, ws }) {
    const roomId = normalizeRoomId(rawRoomId);
    if (!isValidRoomId(roomId)) {
      return { ok: false, status: 400, error: 'Invalid Room ID format.' };
    }

    let room = this.rooms.get(roomId);
    if (!room) {
      if (!isValidPin(pin)) {
        return { ok: false, status: 400, error: 'Room not found or invalid PIN (4-16 chars).' };
      }
      const created = this.createRoom({ roomId, pin, cameraName });
      if (!created.ok) return created;
      room = this.rooms.get(roomId);
      cameraSecret = created.cameraSecret;
    } else {
      const secretOk = timingSafeHexEqual(String(cameraSecret || ''), room.cameraSecret);
      if (!secretOk) {
        return {
          ok: false,
          status: 403,
          error: 'Unauthorized camera token for this Room ID.'
        };
      }
    }

    if (room.cameraWs && room.cameraWs !== ws) {
      try {
        room.cameraWs.close(4001, 'Replaced by reconnected camera session');
      } catch (_) {}
    }

    room.cameraWs = ws;
    room.cameraOnline = true;
    room.cameraName = sanitizeLabel(cameraName, room.cameraName);
    room.lastActivityAt = Date.now();

    return {
      ok: true,
      room,
      cameraSecret: room.cameraSecret
    };
  }

  _checkRateLimit(key) {
    const entry = this.failedAttempts.get(key);
    const now = Date.now();
    if (!entry) return { allowed: true };
    if (entry.lockedUntil && entry.lockedUntil > now) {
      const retryAfterSec = Math.ceil((entry.lockedUntil - now) / 1000);
      return { allowed: false, retryAfterSec };
    }
    if (entry.lockedUntil && entry.lockedUntil <= now) {
      this.failedAttempts.delete(key);
    }
    return { allowed: true };
  }

  _recordFailure(key) {
    const now = Date.now();
    const prev = this.failedAttempts.get(key) || { count: 0, lockedUntil: 0 };
    const nextCount = prev.count + 1;
    const lockedUntil = nextCount >= MAX_PIN_ATTEMPTS ? now + LOCKOUT_MS : 0;
    this.failedAttempts.set(key, { count: nextCount, lockedUntil, lastFailAt: now });
  }

  _clearFailures(key) {
    this.failedAttempts.delete(key);
  }

  authenticateViewer({ roomId: rawRoomId, pin, clientIp, viewerName, ws }) {
    const roomId = normalizeRoomId(rawRoomId);
    const rateKey = `${String(clientIp || 'unknown')}:${roomId || 'none'}`;
    const rate = this._checkRateLimit(rateKey);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        retryAfterSec: rate.retryAfterSec,
        error: `Too many failed PIN attempts. Try again in ${rate.retryAfterSec}s.`
      };
    }

    const room = this.rooms.get(roomId);
    if (!room || !isValidPin(pin)) {
      this._recordFailure(rateKey);
      return { ok: false, status: 401, error: 'Invalid Room ID or PIN.' };
    }

    const attemptedHash = hashPin(String(pin).trim(), room.pinSalt);
    if (!timingSafeHexEqual(attemptedHash, room.pinHash)) {
      this._recordFailure(rateKey);
      return { ok: false, status: 401, error: 'Invalid Room ID or PIN.' };
    }

    this._clearFailures(rateKey);

    if (room.viewers.size >= this.maxViewersPerRoom) {
      return {
        ok: false,
        status: 429,
        error: `Maximum viewer limit (${this.maxViewersPerRoom}) reached for this room.`
      };
    }

    const viewerId = 'V-' + crypto.randomBytes(6).toString('hex');
    const safeName = sanitizeLabel(viewerName, 'Control Monitor');
    room.viewers.set(viewerId, {
      viewerId,
      viewerName: safeName,
      ws,
      joinedAt: Date.now()
    });
    room.lastActivityAt = Date.now();

    return {
      ok: true,
      room,
      viewerId,
      viewerName: safeName
    };
  }

  getRoom(roomId) {
    return this.rooms.get(normalizeRoomId(roomId)) || null;
  }

  removeSocket(ws) {
    for (const room of this.rooms.values()) {
      if (room.cameraWs === ws) {
        room.cameraWs = null;
        room.cameraOnline = false;
        room.lastActivityAt = Date.now();
        return { role: 'camera', room };
      }

      for (const [viewerId, viewer] of room.viewers.entries()) {
        if (viewer.ws === ws) {
          room.viewers.delete(viewerId);
          room.lastActivityAt = Date.now();
          return { role: 'viewer', room, viewerId };
        }
      }
    }
    return null;
  }

  cleanupExpiredRooms() {
    const now = Date.now();
    for (const [roomId, room] of this.rooms.entries()) {
      if (!room.cameraOnline && room.viewers.size === 0 && (now - room.lastActivityAt) > this.roomTtlMs) {
        this.rooms.delete(roomId);
      }
    }
    for (const [key, info] of this.failedAttempts.entries()) {
      if ((info.lockedUntil && info.lockedUntil <= now) || (now - (info.lastFailAt || 0) > LOCKOUT_MS * 2)) {
        this.failedAttempts.delete(key);
      }
    }
  }

  getStats() {
    let onlineCameras = 0;
    let connectedViewers = 0;
    for (const room of this.rooms.values()) {
      if (room.cameraOnline) onlineCameras += 1;
      connectedViewers += room.viewers.size;
    }
    return {
      totalRooms: this.rooms.size,
      onlineCameras,
      connectedViewers
    };
  }
}

module.exports = {
  RoomStore,
  normalizeRoomId,
  isValidRoomId,
  isValidPin,
  sanitizeLabel
};
