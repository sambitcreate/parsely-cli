import net from 'node:net';
import { resolvePublicHostAddresses } from './helpers.js';

/**
 * A SOCKS5 proxy on a loopback port that connects to public addresses only.
 *
 * All browser traffic goes through it. It looks up each name itself and
 * connects to an address it has checked, so popups, WebSockets, and names that
 * change their address after a check cannot reach the local network.
 */
export interface BrowserProxy {
  /** Chromium options that send all traffic through the proxy, loopback included. */
  args: string[];
  close(): Promise<void>;
}

const SUCCEEDED = 0;
const NOT_ALLOWED = 2;
const HOST_UNREACHABLE = 4;

const socksReply = (status: number) => Buffer.from([5, status, 0, 1, 0, 0, 0, 0, 0, 0]);

/** Read the SOCKS5 handshake. Chromium asks for no login, and always sends the host as text. */
function readTarget(client: net.Socket): Promise<{ host: string; port: number }> {
  return new Promise((resolve, reject) => {
    let received = Buffer.alloc(0);
    let greeted = false;
    const onData = (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      if (!greeted) {
        const greetingLength = 2 + (received[1] ?? 0);
        if (received.length < 2 || received.length < greetingLength) return;
        greeted = true;
        received = received.subarray(greetingLength);
        client.write(Buffer.from([5, 0]));
      }

      const hostEnd = 5 + (received[4] ?? 0);
      if (received.length < 5 || received.length < hostEnd + 2) return;
      client.off('data', onData);
      client.pause();
      const [version, command, , addressType] = received;
      if (version !== 5 || command !== 1 || addressType !== 3) {
        reject(new Error('Unsupported SOCKS5 request'));
        return;
      }
      client.unshift(received.subarray(hostEnd + 2));
      resolve({ host: received.toString('latin1', 5, hostEnd), port: received.readUInt16BE(hostEnd) });
    };
    client.on('data', onData);
  });
}

async function handleClient(client: net.Socket, signal?: AbortSignal): Promise<void> {
  const { host, port } = await readTarget(client);

  let addresses: string[];
  try {
    addresses = await resolvePublicHostAddresses(host, signal);
  } catch {
    client.end(socksReply(NOT_ALLOWED));
    return;
  }
  if (client.destroyed) return;

  const upstream = net.connect({
    host,
    port,
    // Connect to the checked addresses instead of looking the name up again.
    lookup: (_host, _options, callback) => {
      callback(null, addresses.map((address) => ({ address, family: net.isIP(address) })));
    },
    autoSelectFamily: true,
    autoSelectFamilyAttemptTimeout: 1_000,
  });
  let connected = false;
  client.on('close', () => upstream.destroy());
  upstream.on('error', () => {
    if (connected) client.destroy();
    else client.end(socksReply(HOST_UNREACHABLE));
  });
  upstream.on('connect', () => {
    connected = true;
    client.write(socksReply(SUCCEEDED));
    client.pipe(upstream);
    upstream.pipe(client);
  });
}

export async function startBrowserProxy(signal?: AbortSignal): Promise<BrowserProxy> {
  const clients = new Set<net.Socket>();
  const server = net.createServer((client) => {
    clients.add(client);
    client.on('close', () => clients.delete(client));
    client.on('error', () => client.destroy());
    handleClient(client, signal).catch(() => client.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as net.AddressInfo;

  return {
    args: [
      `--proxy-server=socks5://127.0.0.1:${port}`,
      // Chromium skips the proxy for loopback addresses unless told not to.
      '--proxy-bypass-list=<-loopback>',
      // WebRTC would otherwise send UDP around the proxy. Older versions use the second name.
      '--webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    ],
    async close() {
      const closed = new Promise<void>((resolve) => { server.close(() => resolve()); });
      for (const client of clients) client.destroy();
      await closed;
    },
  };
}
