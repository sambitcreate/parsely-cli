import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import type dns from 'node:dns';
import dnsPromises from 'node:dns/promises';
import http from 'node:http';
import net from 'node:net';
import { findChrome, scrapeRecipe } from '../src/services/scraper.js';
import { startBrowserProxy } from '../src/utils/browser-proxy.js';

const PUBLIC_ADDRESS = '93.184.216.34';
const realConnect = net.connect.bind(net) as (options: net.TcpNetConnectOpts) => net.Socket;

/** Fake name lookups, with a server on `publicPort` at PUBLIC_ADDRESS. Other connections are real. */
function mockNetwork(t: TestContext, publicPort: number, resolve: (host: string) => string) {
  t.mock.method(dnsPromises, 'lookup', async (host: string) => [{ address: resolve(host), family: 4 }]);
  t.mock.method(net, 'connect', (options: net.TcpNetConnectOpts, ...rest: unknown[]) => {
    if (!options.lookup) return (realConnect as (...args: unknown[]) => net.Socket)(options, ...rest);
    let { port } = options;
    const lookup: net.LookupFunction = (host, lookupOptions, callback) => {
      options.lookup!(host, lookupOptions, (error, found) => {
        callback(error, (found as dns.LookupAddress[]).map(
          (entry) => (entry.address === PUBLIC_ADDRESS ? { address: '127.0.0.1', family: 4 } : entry),
        ));
      });
    };
    options.lookup(options.host!, { all: true }, (_error, found) => {
      if ((found as dns.LookupAddress[])[0]?.address === PUBLIC_ADDRESS) port = publicPort;
    });
    return realConnect({ ...options, port, lookup });
  });
}

async function listen(t: TestContext, server: net.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    (server as Partial<http.Server>).closeAllConnections?.();
  }));
  return (server.address() as net.AddressInfo).port;
}

test('the browser proxy connects to checked public addresses only', async (t) => {
  let connections = 0;
  const port = await listen(t, net.createServer((socket) => {
    connections += 1;
    socket.on('error', () => undefined);
    socket.pipe(socket);
  }));
  const names: Record<string, string> = {
    'recipe.example.test': PUBLIC_ADDRESS, 'router.example.test': '192.168.1.1', localhost: '127.0.0.1', '0x7f.1': '127.0.0.1',
  };
  mockNetwork(t, port, (host) => names[host] ?? assert.fail(`unexpected lookup of ${host}`));
  const proxy = await startBrowserProxy();
  t.after(() => proxy.close());
  const proxyPort = Number(proxy.args[0]!.split(':').at(-1));

  /** Ask for a connection, send `ping`, and return everything after the handshake. */
  const ask = (host: string, pieceSize = Infinity) => new Promise<{ status?: number; echo: string }>((resolve, reject) => {
    const socket = realConnect({ host: '127.0.0.1', port: proxyPort });
    let received = Buffer.alloc(0);
    const finish = () => {
      socket.destroy();
      resolve({ status: received[3], echo: received.subarray(12).toString() });
    };
    socket.on('error', reject).on('close', finish).on('data', (chunk) => {
      received = Buffer.concat([received, chunk]);
      if (received.length === 12 && received[3] === 0) socket.write('ping');
      if (received.length === 16) finish();
    });
    const request = Buffer.concat([
      Buffer.from([5, 1, 0, 5, 1, 0, 3, host.length]), Buffer.from(host), Buffer.from([port >> 8, port & 255]),
    ]);
    void (async () => {
      for (let at = 0; at < request.length; at += pieceSize) {
        socket.write(request.subarray(at, at + pieceSize));
        await new Promise((next) => { setTimeout(next, 1); });
      }
    })();
  });

  assert.deepEqual(await ask('recipe.example.test'), { status: 0, echo: 'ping' });
  assert.deepEqual(await ask('recipe.example.test', 1), { status: 0, echo: 'ping' });
  assert.equal(connections, 2);

  for (const host of [
    '127.0.0.1', '::1', '[::1]', '::1%lo0', '::ffff:127.0.0.1', '169.254.169.254', '0.0.0.0',
    'localhost', 'router.example.test', '0x7f.1',
  ]) {
        assert.deepEqual(await ask(host), { status: 2, echo: '' }, host);
  }
  assert.equal(connections, 2);
});

test('a recipe page cannot reach local servers from Chromium', async (t) => {
  if (!await findChrome()) {
    t.skip('needs Chrome or Chromium');
    return;
  }

  // Containers often cannot run the sandbox, and this page is our own.
  const realSandbox = process.env['PARSELY_DISABLE_BROWSER_SANDBOX'];
  process.env['PARSELY_DISABLE_BROWSER_SANDBOX'] = '1';
  t.after(() => {
    if (realSandbox === undefined) delete process.env['PARSELY_DISABLE_BROWSER_SANDBOX'];
    else process.env['PARSELY_DISABLE_BROWSER_SANDBOX'] = realSandbox;
  });

  const localHits: string[] = [];
  const localPort = await listen(t, net.createServer((socket) => {
    localHits.push('tcp');
    socket.destroy();
  }));
  const udp = dgram.createSocket('udp4').on('message', () => localHits.push('udp'));
  await new Promise<void>((resolve) => { udp.bind(0, '127.0.0.1', resolve); });
  t.after(() => udp.close());

  let publicPopupLoaded = false;
  let endHold = () => {};
  const page = `<script type="application/ld+json">${JSON.stringify({
    '@type': 'Recipe', name: 'Soup', recipeIngredient: ['1 onion'], recipeInstructions: ['Boil.'],
  })}</script><script>
    // Keeps the scrape waiting while the page does the rest.
    fetch('/hold');
    for (const host of ['127.0.0.1', 'localhost', 'router.example.test']) {
      window.open('http://' + host + ':${localPort}/');
    }
    const settled = (promise) => promise.catch(() => {});
    const tried = ['127.0.0.1', 'rebind.example.test'].map(
      (host) => settled(fetch('http://' + host + ':${localPort}/', { mode: 'no-cors' })),
    );
    tried.push(new Promise((resolve) => {
      new WebSocket('ws://127.0.0.1:${localPort}/').onclose = resolve;
    }));
    const peer = new RTCPeerConnection({ iceServers: [
      { urls: 'stun:127.0.0.1:${udp.address().port}' },
      { urls: 'turn:127.0.0.1:${localPort}?transport=tcp', username: 'u', credential: 'c' },
    ] });
    peer.createDataChannel('x');
    peer.createOffer().then((offer) => peer.setLocalDescription(offer));
    // WebRTC does not say when it gives up, so allow it a second.
    tried.push(new Promise((resolve) => setTimeout(resolve, 1000)));
    // A public popup shows that the page got this far, and that popups do load.
    Promise.all(tried).then(() => window.open('/popup'));
  </script>`;
  const sitePort = await listen(t, http.createServer((request, response) => {
    response.setHeader('content-type', 'text/html');
    if (request.url === '/hold') {
      endHold = () => response.end();
      return;
    }
    if (request.url === '/popup') {
      publicPopupLoaded = true;
      endHold();
    }
    response.end(request.url === '/recipe' ? page : '');
  }));

  // The page check looks this name up first and finds a public address.
  let rebindLookups = 0;
  mockNetwork(t, sitePort, (host) => {
    if (host === 'rebind.example.test') rebindLookups += 1;
    const isPublic = host === 'recipe.example.test' || (host === 'rebind.example.test' && rebindLookups === 1);
    return isPublic ? PUBLIC_ADDRESS : '127.0.0.1';
  });

  const recipe = await scrapeRecipe(`http://recipe.example.test:${sitePort}/recipe`, () => {});
  assert.equal(recipe.name, 'Soup');
  assert.equal(recipe.source, 'browser');
  assert.equal(publicPopupLoaded, true);
  assert.deepEqual(localHits, []);
  assert.equal(rebindLookups, 2);
});
