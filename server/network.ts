import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import QRCode from 'qrcode';

export interface NetworkInfo {
  lanIp: string;
  allIps: Array<{ iface: string; address: string }>;
  hostname: string;
}

const IGNORED_IFACE_PREFIXES = ['lo', 'docker', 'br-', 'veth', 'virbr', 'tun', 'wg', 'tailscale'];

export function detectNetworkInfo(): NetworkInfo {
  const interfaces = os.networkInterfaces();
  const preferred: Array<{ iface: string; address: string; priority: number }> = [];
  const allIps: Array<{ iface: string; address: string }> = [];

  for (const [iface, addrs] of Object.entries(interfaces)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      allIps.push({ iface, address: addr.address });

      const ignored = IGNORED_IFACE_PREFIXES.some((p) => iface.startsWith(p));
      if (ignored) continue;

      let priority = 50;
      if (/^(wl|wlan|wifi)/i.test(iface)) priority = 100;
      else if (/^(en|eth)/i.test(iface)) priority = 90;
      if (addr.address.startsWith('192.168.')) priority += 10;
      else if (addr.address.startsWith('10.')) priority += 5;

      preferred.push({ iface, address: addr.address, priority });
    }
  }

  preferred.sort((a, b) => b.priority - a.priority);
  const lanIp = preferred[0]?.address || allIps[0]?.address || '127.0.0.1';

  return {
    lanIp,
    allIps,
    hostname: os.hostname(),
  };
}

export interface TlsCertBundle {
  key: Buffer;
  cert: Buffer;
  certPath: string;
  lanIp: string;
}

export function ensureLocalTlsCert(certDir: string, lanIp: string): TlsCertBundle | null {
  try {
    fs.mkdirSync(certDir, { recursive: true });
    const keyPath = path.join(certDir, 'server.key');
    const certPath = path.join(certDir, 'server.crt');
    const ipMarkerPath = path.join(certDir, 'lan-ip.txt');

    const existingIp = fs.existsSync(ipMarkerPath) ? fs.readFileSync(ipMarkerPath, 'utf8').trim() : '';
    const needsGen =
      !fs.existsSync(keyPath) ||
      !fs.existsSync(certPath) ||
      existingIp !== lanIp;

    if (needsGen) {
      const san = `DNS:localhost,IP:127.0.0.1${lanIp && lanIp !== '127.0.0.1' ? `,IP:${lanIp}` : ''}`;
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-sha256',
          '-days',
          '365',
          '-nodes',
          '-keyout',
          keyPath,
          '-out',
          certPath,
          '-subj',
          `/CN=PasteLine (${lanIp})`,
          '-addext',
          `subjectAltName=${san}`,
        ],
        { stdio: 'pipe', timeout: 10000 }
      );
      fs.writeFileSync(ipMarkerPath, lanIp, 'utf8');
    }

    return {
      key: fs.readFileSync(keyPath),
      cert: fs.readFileSync(certPath),
      certPath,
      lanIp,
    };
  } catch (err) {
    console.warn('[tls] Could not generate local HTTPS certificate:', (err as Error).message);
    return null;
  }
}

export async function generateQrSvg(text: string): Promise<string> {
  return QRCode.toString(text, {
    type: 'svg',
    margin: 1,
    width: 240,
    color: {
      dark: '#141413',
      light: '#FFFFFF',
    },
    errorCorrectionLevel: 'M',
  });
}
