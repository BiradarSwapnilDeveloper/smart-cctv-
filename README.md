# Smart CCTV Website (Spare Mobile Security Camera)

Turn your own spare smartphone into a consent-based WebRTC Security / CCTV camera with live video & audio streaming, motion detection, photo snapshots, voice/video recording, 2-way talkback, deterrent alarm siren, and OLED Black Power-Saver Mode.

## Features
- **Dual Mode Web App**:
  - **Camera Node (`/camera.html`)**: Runs on your spare mobile with explicit browser Camera + Mic permission, Room ID + Secret PIN, scannable QR code, battery monitor, Screen Wake Lock, and OLED Black Power-Saver Mode.
  - **Live Viewer Monitor (`/viewer.html`)**: Runs on your main phone or laptop to watch live HD feed, listen to microphone audio, speak via 2-Way Push-to-Talk, zoom/night-boost, capture photos, record video+audio or voice-only clips, and control remote camera features (switch front/back camera, torch, motion detection sensitivity, deterrent siren, black saver mode).
- **Privacy & Security First**:
  - Peer-to-peer encrypted WebRTC stream + DataChannel.
  - PIN-protected rooms hashed with `crypto.scryptSync` + rate-limiting on failed PIN attempts.
  - Clear on-screen `LIVE CCTV ACTIVE` transparency indicator on the spare mobile at all times.

## Quick Start

### 1. Localhost Testing (Same PC)
```bash
npm start
```
Open `http://localhost:3000`.

### 2. Mobile Browser on Same Wi-Fi (HTTPS Required)
Mobile browsers require `https://` to access Camera & Microphone on LAN IP addresses:
```bash
npm run start:https
```
Open the printed `https://<YOUR-LAN-IP>:3443` URL on your spare mobile (accept the local self-signed certificate prompt once).

### 3. Anywhere Access (4G/5G Outside Home Wi-Fi)
Deploy to an HTTPS host (e.g. Render, Railway, VPS with Nginx/Caddy, or Cloudflare Tunnel). For strict mobile carrier NAT networks, configure optional TURN credentials via environment variables:
```bash
PORT=3000
TRUST_PROXY=true
TURN_URL=turn:your-turn-host:3478
TURN_USERNAME=your-user
TURN_CREDENTIAL=your-password
```

## Browser Limitation Note
Mobile operating systems (Android/iOS) pause browser camera and microphone access if you press the power button to lock the screen or minimize the browser. Use **OLED Black Power-Saver Mode** inside `/camera.html` (with the phone plugged into a charger) to dim/black out the display while keeping the camera active.

## Tests
```bash
npm test
```
