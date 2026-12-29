import type { Server } from 'net';

/**
 * Closes a connection that sends no byte at all within `ms`. Node starts the header timeout only when the first byte
 * has arrived, so a client that connects and stays silent would otherwise hold a socket (and a file descriptor) for as
 * long as it likes. A connection that has sent anything is left to the HTTP timeouts and the keep-alive timeout.
 */
export function installFirstByteTimeout(server: Server, ms: number): void {
  server.on('connection', (socket) => {
    const timer = setTimeout(() => {
      if (socket.bytesRead === 0) socket.destroy();
    }, ms);
    timer.unref();
    socket.once('close', () => clearTimeout(timer));
  });
}
