import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { bridgeAddress, dockerRelay } from "./relay.mjs";

test("the interactive relay requires the Docker demo image", () => {
  assert.throws(() => dockerRelay(), /supplied demo container/);
});

test("the interactive relay requires one private IPv4 bridge", () => {
  const lo = [{ address: "127.0.0.1", family: "IPv4", internal: true }];
  const nic = (address) => [{ address, family: "IPv4", internal: false }];
  for (const ip of ["172.16.0.2", "172.31.255.4", "192.168.64.2", "10.0.0.5"]) {
    assert.equal(bridgeAddress({ lo, eth0: nic(ip) }), ip);
  }
  for (const network of [
    { lo },
    { eth0: nic("0.0.0.0") },
    { eth0: nic("172.15.1.2") },
    { eth0: nic("172.32.1.2") },
    { en0: nic("192.168.1.2") },
    { eth0: nic("172.18.0.2"), eth1: nic("10.0.0.3") },
  ]) {
    assert.throws(() => bridgeAddress(network), /private Docker bridge/);
  }
});

test("the Docker demo rejects redirected logins and extra launcher arguments", () => {
  const launcher = fileURLToPath(new URL("./index.mjs", import.meta.url));
  for (const args of [["--docker"], ["--docker", "--check"], ["--docker", "--port", "8080"]]) {
    const result = spawnSync(process.execPath, [launcher, ...args], {
      env: {},
      encoding: "utf8",
      timeout: 5000,
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, args.length === 1 ? /private terminal/ : /Use pnpm demo/);
  }
});
