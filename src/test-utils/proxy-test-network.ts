import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import {
  type AddressInfo,
  connect,
  createServer as createSocksServer,
  type Server,
  type Socket,
} from 'node:net'
import { proxySettingsSchema } from '@shared/schemas/proxy-settings'
import { TEST_TLS_CERT, TEST_TLS_KEY } from '@test-utils/plugin-test-tls'

/** Local origins and forwarding proxies for exercising real HTTP and SOCKS connections. */
export function createProxyTestNetwork() {
  const servers: Server[] = []
  const sockets = new Set<Socket>()
  async function listen(server: Server): Promise<number> {
    servers.push(server)
    server.on('connection', (socket) => {
      sockets.add(socket)
      socket.on('error', () => undefined)
      socket.once('close', () => sockets.delete(socket))
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    return (server.address() as AddressInfo).port
  }

  async function proxy(
    secure = false,
    redirectTo = 'http://cdn.invalid/package'
  ) {
    const requests: string[] = []
    const credentials: (string | undefined)[] = []
    const handler = (req: IncomingMessage, res: ServerResponse) => {
      requests.push(req.url ?? '')
      credentials.push(req.headers['proxy-authorization'])
      if (req.url?.endsWith('/redirect')) {
        res.writeHead(302, { location: redirectTo }).end()
      } else res.end('proxied')
    }
    const server = secure
      ? createHttpsServer({ key: TEST_TLS_KEY, cert: TEST_TLS_CERT }, handler)
      : createServer(handler)
    server.on('connect', (req, socket, head) => {
      requests.push(req.url ?? '')
      credentials.push(req.headers['proxy-authorization'])
      const target = new URL(`http://${req.url}`)
      const upstream = connect(Number(target.port), target.hostname, () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length) upstream.write(head)
        upstream.pipe(socket)
        socket.pipe(upstream)
      })
      sockets.add(upstream)
      upstream.once('close', () => sockets.delete(upstream))
      upstream.on('error', () => socket.destroy())
      socket.on('close', () => upstream.destroy())
    })
    const port = await listen(server)
    return {
      requests,
      credentials,
      port,
      settings: proxySettingsSchema.parse({
        enabled: true,
        protocol: secure ? 'https' : 'http',
        host: '127.0.0.1',
        port,
        scopes: { plugins: true },
      }),
    }
  }

  async function authenticatedSocksProxy() {
    const credentials: string[][] = []
    const socks = createSocksServer((socket) => {
      let stage = 0
      let buffer = Buffer.alloc(0)
      const read = (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk])
        if (stage === 0) {
          if (buffer.length < 2 || buffer.length < 2 + buffer[1]) return
          buffer = buffer.subarray(2 + buffer[1])
          socket.write(Buffer.from([5, 2]))
          stage = 1
        }
        if (stage === 1) {
          if (buffer.length < 2) return
          const userLength = buffer[1]
          if (buffer.length < 3 + userLength) return
          const passwordLength = buffer[2 + userLength]
          if (buffer.length < 3 + userLength + passwordLength) return
          credentials.push([
            buffer.subarray(2, 2 + userLength).toString(),
            buffer
              .subarray(3 + userLength, 3 + userLength + passwordLength)
              .toString(),
          ])
          buffer = buffer.subarray(3 + userLength + passwordLength)
          socket.write(Buffer.from([1, 0]))
          stage = 2
        }
        if (stage !== 2 || buffer.length < 5) return
        const ipv4 = buffer[3] === 1
        const size = ipv4 ? 10 : 7 + buffer[4]
        if (buffer.length < size) return
        const host = ipv4
          ? [...buffer.subarray(4, 8)].join('.')
          : buffer.subarray(5, 5 + buffer[4]).toString()
        const port = buffer.readUInt16BE(size - 2)
        buffer = buffer.subarray(size)
        stage = 3
        socket.off('data', read)
        const upstream = connect(port, host, () => {
          socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]))
          if (buffer.length) upstream.write(buffer)
          upstream.pipe(socket)
          socket.pipe(upstream)
        })
        sockets.add(upstream)
        upstream.once('close', () => sockets.delete(upstream))
        upstream.on('error', () => socket.destroy())
        socket.on('close', () => upstream.destroy())
      }
      socket.on('data', read)
    })
    return { port: await listen(socks), credentials }
  }
  async function close() {
    for (const socket of sockets) socket.destroy()
    await Promise.all(
      servers
        .splice(0)
        .map(
          (server) =>
            new Promise<void>((resolve) => server.close(() => resolve()))
        )
    )
  }
  return { listen, proxy, authenticatedSocksProxy, sockets, close }
}
