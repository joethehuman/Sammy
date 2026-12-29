import { Client } from "pg";
import { runtimePoolOptions } from "./db";

// One connection per web process while a gallery is visible. The database
// wakeup contains no IDs or content. Each stream reads only its own version.
const watchers = new Set<() => void>();
let connection: Client | undefined;
let reconnect: NodeJS.Timeout | undefined;

function changed() {
  for (const wake of watchers) wake();
}

function connect() {
  reconnect = undefined;
  if (connection || !watchers.size) return;
  const client = (connection = new Client(runtimePoolOptions));
  const lost = () => {
    if (connection !== client) return;
    connection = undefined;
    void client.end().catch(() => {});
    if (watchers.size) reconnect = setTimeout(connect, 5000).unref();
  };
  client.once("error", lost);
  client.once("end", lost);
  client.on("notification", changed);
  // Reconcile after LISTEN to close the gap between the first read and
  // subscription. Visible-tab version checks also recover dropped sockets.
  void client
    .connect()
    .then(() => client.query("LISTEN sammy_saved_changed"))
    .then(changed, lost);
}

export function watchSaved(wake: () => void) {
  watchers.add(wake);
  if (!connection && !reconnect) connect();
  return () => {
    watchers.delete(wake);
    if (watchers.size) return;
    clearTimeout(reconnect);
    reconnect = undefined;
    const client = connection;
    connection = undefined;
    void client?.end().catch(() => {});
  };
}
