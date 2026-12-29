export type ClipKind = 'text' | 'url' | 'code' | 'color' | 'image' | 'file';
export type DeviceType = 'laptop' | 'android' | 'web';

export interface ClipItem {
  id: string;
  kind: ClipKind;
  textContent: string | null;
  fileName: string | null;
  mimeType: string;
  filePath: string | null;
  fileUrl: string | null;
  byteSize: number;
  sha256: string;
  sourceDeviceId: string;
  sourceDeviceName: string;
  sourceDeviceType: DeviceType;
  pinned: boolean;
  createdAt: number;
  meta: Record<string, unknown>;
}

export interface DeviceItem {
  id: string;
  name: string;
  type: DeviceType;
  createdAt: number;
  lastSeenAt: number;
  userAgent: string;
  online: boolean;
  isHost?: boolean;
}

export interface StatusPayload {
  auth: {
    isHost: boolean;
    deviceId: string;
    deviceName: string;
    deviceType: DeviceType;
  };
  settings: {
    paused: boolean;
    maxHistory: number;
    maxFileMb: number;
    hostName: string;
    hostDeviceId: string;
  };
  clipboardBackend: string;
  network: {
    lanIp: string;
    httpUrl: string;
    httpsUrl: string | null;
    httpPort: number;
    httpsPort: number | null;
  };
  devices: DeviceItem[];
  latestClip: ClipItem | null;
}

export interface PairingBundle {
  code: string;
  expiresAt: number;
  pairHttpUrl: string;
  pairHttpsUrl: string | null;
  qrHttpSvg: string;
  qrHttpsSvg: string | null;
}

export interface AutomationBundle {
  device: DeviceItem;
  token: string;
  termuxCommand: string;
  termuxInstallCommand: string;
  shortcutsDownloadUrl: string;
  latestClipCurl: string;
}
