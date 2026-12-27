const fs = require('fs');
const os = require('os');
const path = require('path');
const selfsigned = require('selfsigned');

function isLikelyVirtualInterface(name, ip) {
  const n = String(name || '').toLowerCase();
  if (
    n.includes('virtual') ||
    n.includes('vmware') ||
    n.includes('vethernet') ||
    n.includes('hyper-v') ||
    n.includes('wsl') ||
    n.includes('docker') ||
    n.includes('loopback')
  ) {
    return true;
  }
  // VirtualBox Host-Only default subnet
  if (ip.startsWith('192.168.56.')) return true;
  return false;
}

function getLanIps() {
  const interfaces = os.networkInterfaces();
  const preferred = [];
  const secondary = [];
  for (const [ifName, entries] of Object.entries(interfaces)) {
    if (!Array.isArray(entries)) continue;
    for (const item of entries) {
      if (!item || item.internal || item.family !== 'IPv4') continue;
      if (isLikelyVirtualInterface(ifName, item.address)) {
        secondary.push({ ifName, ip: item.address });
      } else if (/wi-?fi|wlan/i.test(ifName)) {
        preferred.unshift({ ifName, ip: item.address });
      } else {
        preferred.push({ ifName, ip: item.address });
      }
    }
  }
  const ordered = [...preferred, ...secondary].map((x) => x.ip);
  return Array.from(new Set(ordered));
}

async function ensureHttpsCredentials(certDir) {
  fs.mkdirSync(certDir, { recursive: true });
  const certPath = path.join(certDir, 'dev-cert.pem');
  const keyPath = path.join(certDir, 'dev-key.pem');
  const metaPath = path.join(certDir, 'ips.json');

  const lanIps = getLanIps();
  const sortedIps = [...lanIps].sort();

  if (fs.existsSync(certPath) && fs.existsSync(keyPath) && fs.existsSync(metaPath)) {
    try {
      const savedMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      const sameIps = JSON.stringify(savedMeta.ips || []) === JSON.stringify(sortedIps);
      const notStale = Date.now() - Number(savedMeta.createdAt || 0) < 300 * 24 * 60 * 60 * 1000;
      if (sameIps && notStale) {
        return {
          key: fs.readFileSync(keyPath, 'utf8'),
          cert: fs.readFileSync(certPath, 'utf8'),
          lanIps
        };
      }
    } catch (_) {
      // Regenerate if metadata file is corrupted
    }
  }

  const altNames = [
    { type: 2, value: 'localhost' },
    { type: 7, ip: '127.0.0.1' },
    { type: 7, ip: '::1' },
    ...sortedIps.map((ip) => ({ type: 7, ip }))
  ];

  const attrs = [{ name: 'commonName', value: 'Smart-CCTV-Local' }];
  const notAfterDate = new Date();
  notAfterDate.setDate(notAfterDate.getDate() + 365);

  const generated = await selfsigned.generate(attrs, {
    keyType: 'ec',
    curve: 'P-256',
    algorithm: 'sha256',
    notAfterDate,
    extensions: [
      { name: 'basicConstraints', cA: false, critical: true },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames }
    ]
  });

  fs.writeFileSync(keyPath, generated.private, 'utf8');
  fs.writeFileSync(certPath, generated.cert, 'utf8');
  fs.writeFileSync(metaPath, JSON.stringify({ ips: sortedIps, createdAt: Date.now() }, null, 2), 'utf8');

  return {
    key: generated.private,
    cert: generated.cert,
    lanIps
  };
}

module.exports = {
  getLanIps,
  ensureHttpsCredentials
};
