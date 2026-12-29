import { createServer, type Server } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import type { Hono } from 'hono';

const PORT_SCAN_LIMIT = 100;

/** Windows keeps whole ranges of ports for itself, and refuses those as if a permission were missing. Below 1024, one usually is. */
function isTaken(error: unknown, port: number): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'EADDRINUSE' || (code === 'EACCES' && port >= 1024);
}

export async function listenOnFreePort(
  app: Hono,
  host: string,
  startingPort: number,
): Promise<{ server: Server; port: number }> {
  if (!Number.isInteger(startingPort) || startingPort < 1 || startingPort > 65535) {
    throw new Error(`Invalid port: ${startingPort}`);
  }

  const server = createServer(getRequestListener(app.fetch.bind(app)));
  const lastPort = Math.min(startingPort + PORT_SCAN_LIMIT - 1, 65535);
  let port = startingPort;

  for (;;) {
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
          server.off('listening', onListening);
          reject(error);
        };
        const onListening = () => {
          server.off('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.listen(port, host, onListening);
      });
      return { server, port };
    } catch (error) {
      if (!isTaken(error, port)) throw error;
      if (port >= lastPort) throw new Error(`No free port found from ${startingPort} through ${lastPort}`);
      port += 1;
    }
  }
}
