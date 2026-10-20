import { createServer, type Server } from "node:http";
import { register } from "../src/lib/metrics";

/** Runs inside the worker so counters and gauges refer to this process. */
export async function startMetricsServer(port: number, host: string): Promise<Server> {
  const server = createServer(async (request, response) => {
    if (request.url !== "/metrics") {
      response.writeHead(404).end();
      return;
    }
    try {
      response.writeHead(200, { "content-type": register.contentType });
      response.end(await register.metrics());
    } catch {
      response.writeHead(500).end("metrics unavailable");
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => { server.removeListener("error", reject); resolve(); });
  });
  return server;
}
