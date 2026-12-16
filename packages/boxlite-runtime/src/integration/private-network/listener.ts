/**
 * Ground-truth listener for the B2 network spike: accepts a TCP connection, appends one line per connection
 * to a log and closes it. Run on the host and in two containers; the driver counts the lines.
 *
 *   bun listener.ts <name> <port> <logfile>
 */
import { appendFileSync } from "node:fs";

const [name, port, logFile] = process.argv.slice(2);
if (!name || !port || !logFile) throw new Error("usage: listener.ts <name> <port> <logfile>");

appendFileSync(logFile, "");
Bun.listen({
  hostname: "0.0.0.0",
  port: Number(port),
  socket: {
    open(socket) {
      appendFileSync(logFile, `${Date.now()} ${name} ${socket.remoteAddress}\n`);
      socket.end();
    },
    data() {},
  },
});
console.log(`listening ${name} ${port}`);
