import type { TestContext } from 'node:test';
import type dns from 'node:dns';
import dnsPromises from 'node:dns/promises';
import http from 'node:http';
import net from 'node:net';

export const PUBLIC_ADDRESS = '93.184.216.34';
const realConnect = net.connect.bind(net) as (...args: unknown[]) => net.Socket;
const realRequest = http.request.bind(http) as (...args: unknown[]) => http.ClientRequest;

/** Send connections meant for PUBLIC_ADDRESS to `publicPort` on this computer. Others stay as they are. */
function reroute<Options extends { lookup?: net.LookupFunction; port?: unknown }>(options: Options, publicPort: number): Options {
  const lookup: net.LookupFunction = (host, lookupOptions, callback) => {
    options.lookup!(host, { ...lookupOptions, all: true }, (error, found) => {
      callback(error, (found as dns.LookupAddress[]).map(
        (entry) => (entry.address === PUBLIC_ADDRESS ? { address: '127.0.0.1', family: 4 } : entry),
      ));
    });
  };
  let { port } = options;
  options.lookup!('', { all: true }, (_error, found) => {
    if ((found as dns.LookupAddress[])[0]?.address === PUBLIC_ADDRESS) port = publicPort;
  });
  return { ...options, port, lookup };
}

/** Fake name lookups, with a server on `publicPort` at PUBLIC_ADDRESS. */
export function mockNetwork(t: TestContext, publicPort: number, resolve: (host: string) => string) {
  t.mock.method(dnsPromises, 'lookup', async (host: string) => [{ address: resolve(host), family: 4 }]);
  t.mock.method(net, 'connect', (options: net.TcpNetConnectOpts, ...rest: unknown[]) => (
    realConnect(options.lookup ? reroute(options, publicPort) : options, ...rest)
  ));
  t.mock.method(http, 'request', (options: http.RequestOptions, ...rest: unknown[]) => (
    realRequest(options.lookup ? reroute({ ...options, agent: false }, publicPort) : options, ...rest)
  ));
}

export async function listen(t: TestContext, server: net.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    (server as Partial<http.Server>).closeAllConnections?.();
  }));
  return (server.address() as net.AddressInfo).port;
}

/**
 * Serve `handler` as http://recipes.example.com. Chrome treats names under .test
 * as local, and is less strict with them. Returns the paths that were asked for.
 */
export async function serveSite(t: TestContext, handler: http.RequestListener): Promise<string[]> {
  const paths: string[] = [];
  const port = await listen(t, http.createServer((request, response) => {
    if (request.url !== '/favicon.ico') paths.push(request.url ?? '');
    response.setHeader('content-type', 'text/html');
    handler(request, response);
  }));
  mockNetwork(t, port, (host) => (host === 'recipes.example.com' ? PUBLIC_ADDRESS : '127.0.0.1'));
  return paths;
}
