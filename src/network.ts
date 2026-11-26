import os from 'node:os';

export interface LanAddress {
  name: string;
  address: string;
}

const VIRTUAL_NAME = /(docker|veth|vbox|virtualbox|vmware|vmnet|vethernet|hyper-v|wsl|utun|tailscale|zerotier|loopback|br-|bridge)/i;

function rank(a: LanAddress): number {
  let score = 0;
  if (VIRTUAL_NAME.test(a.name)) score += 100;
  if (a.address.startsWith('192.168.')) score += 0;
  else if (a.address.startsWith('10.')) score += 1;
  else if (/^172\.(1[6-9]|2\d|3[01])\./.test(a.address)) score += 2;
  else score += 10; // public or unusual ranges
  return score;
}

/** IPv4 addresses of this machine that a phone on the same Wi-Fi could reach, best guess first. */
export function lanAddresses(): LanAddress[] {
  const out: LanAddress[] = [];
  for (const [name, infos] of Object.entries(os.networkInterfaces())) {
    for (const info of infos ?? []) {
      if (info.family === 'IPv4' && !info.internal) out.push({ name, address: info.address });
    }
  }
  return out.sort((a, b) => rank(a) - rank(b));
}
