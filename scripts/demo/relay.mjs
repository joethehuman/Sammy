import { once } from "node:events";
import { existsSync } from "node:fs";
import { connect, createServer } from "node:net";
import { networkInterfaces } from "node:os";

// The browser and the web process use the same origin. Docker maps its host's
// loopback port to a separate listener on the demo container's bridge address.
const port = 3843;
const bridgePort = 3844;

export function dockerRelay() {
  if (
    process.platform !== "linux" ||
    !existsSync("/.dockerenv") ||
    !existsSync("/usr/local/share/sammy-demo-image") ||
    process.cwd() !== "/home/node/sammy" ||
    process.getuid() !== 1000
  ) {
    throw new Error(
      "The interactive Docker demo requires the supplied demo container. See docs/start/demo.md.",
    );
  }
  const address = bridgeAddress(networkInterfaces());
  const connections = new Set();
  const bridge = createServer((client) => {
    const web = connect({ host: "127.0.0.1", port });
    connections.add(client);
    connections.add(web);
    function disconnect() {
      connections.delete(client);
      connections.delete(web);
      client.destroy();
      web.destroy();
    }
    client.on("error", disconnect).on("close", disconnect);
    web.on("error", disconnect).on("close", disconnect);
    // Preserve Host, Origin, cookies and streaming replies byte for byte.
    client.pipe(web).pipe(client);
  });

  return {
    port: String(port),
    async listen() {
      bridge.listen(bridgePort, address);
      await once(bridge, "listening");
    },
    failed: once(bridge, "error").then(([error]) => error),
    close() {
      if (bridge.listening) bridge.close();
      for (const socket of connections) socket.destroy();
    },
  };
}

// Only the dedicated Docker bridge may receive traffic. Never bind a wildcard
// or accept a user-supplied address, port or destination.
export function bridgeAddress(interfaces) {
  const addresses = Object.entries(interfaces).flatMap(([device, addresses]) =>
    addresses
      .filter((item) => item.family === "IPv4" && !item.internal)
      .map(({ address }) => ({ device, address })),
  );
  const [entry] = addresses;
  if (
    addresses.length !== 1 ||
    entry.device !== "eth0" ||
    !/^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(entry.address)
  ) {
    throw new Error("Expected one private Docker bridge. Use the interactive service in compose.demo.yaml.");
  }
  return entry.address;
}
