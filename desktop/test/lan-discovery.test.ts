import { test } from "node:test";
import assert from "node:assert/strict";
import type { NetworkInterfaceInfo } from "node:os";
import { computeProbeTargets, isTailscaleIpv4, parseTailscalePeerIps } from "../src/lan-discovery-client.js";

function iface(address: string, netmask: string, internal = false): NetworkInterfaceInfo {
  return { address, netmask, family: "IPv4", mac: "00:00:00:00:00:00", internal, cidr: `${address}/${netmask}`, scopeid: 0 } as NetworkInterfaceInfo;
}

test("computeProbeTargets sweeps every host in a /24 and skips the local address", () => {
  const targets = computeProbeTargets({ en0: [iface("192.168.1.121", "255.255.255.0")] });
  assert.ok(targets.broadcast.includes("192.168.1.255"));
  assert.ok(targets.broadcast.includes("255.255.255.255"));
  assert.equal(targets.unicast.length, 253);
  assert.ok(targets.unicast.includes("192.168.1.1"));
  assert.ok(targets.unicast.includes("192.168.1.254"));
  assert.equal(targets.unicast.includes("192.168.1.121"), false);
});

test("computeProbeTargets ignores loopback and point-to-point /32 interfaces", () => {
  const targets = computeProbeTargets({
    lo0: [iface("127.0.0.1", "255.0.0.0", true)],
    utun3: [iface("100.86.74.70", "255.255.255.255")],
  });
  assert.deepEqual(targets.unicast, []);
  assert.deepEqual(targets.broadcast, ["255.255.255.255"]);
});

test("computeProbeTargets caps wider-than-/24 subnets to the /24 around the host", () => {
  const targets = computeProbeTargets({ en0: [iface("172.16.5.20", "255.255.0.0")] });
  assert.ok(targets.broadcast.includes("172.16.255.255"));
  assert.equal(targets.unicast.length, 253);
  assert.ok(targets.unicast.every((address) => address.startsWith("172.16.5.")));
  assert.equal(targets.unicast.includes("172.16.5.20"), false);
});

test("computeProbeTargets sweeps a whole /22 subnet across its /24 blocks", () => {
  const targets = computeProbeTargets({ en0: [iface("172.16.4.10", "255.255.252.0")] });
  assert.ok(targets.broadcast.includes("172.16.7.255"));
  assert.equal(targets.unicast.length, 1021);
  assert.ok(targets.unicast.includes("172.16.5.1"));
  assert.ok(targets.unicast.includes("172.16.7.254"));
  assert.equal(targets.unicast.includes("172.16.4.10"), false);
});

test("isTailscaleIpv4 recognizes only 100.64.0.0/10 addresses", () => {
  assert.equal(isTailscaleIpv4("100.64.0.1"), true);
  assert.equal(isTailscaleIpv4("100.127.255.254"), true);
  assert.equal(isTailscaleIpv4("100.63.0.1"), false);
  assert.equal(isTailscaleIpv4("100.128.0.1"), false);
  assert.equal(isTailscaleIpv4("192.168.1.1"), false);
});

test("parseTailscalePeerIps collects online peer IPv4 addresses and ignores offline/self", () => {
  const status = JSON.stringify({
    Self: { TailscaleIPs: ["100.86.0.9", "fd7a::1"], Online: true, HostName: "self" },
    Peer: {
      "node-a": { TailscaleIPs: ["100.86.74.70", "fd7a::a"], Online: true, HostName: "a" },
      "node-b": { TailscaleIPs: ["100.101.5.6"], Online: false, HostName: "b" },
      "node-c": { TailscaleIPs: ["100.70.1.2", "fd7a::c"], Online: true, HostName: "c" },
      "node-d": { TailscaleIPs: ["192.168.1.9"], Online: true, HostName: "d" },
    },
  });
  assert.deepEqual(parseTailscalePeerIps(status).sort(), ["100.70.1.2", "100.86.74.70"]);
});

test("parseTailscalePeerIps tolerates missing or malformed input", () => {
  assert.deepEqual(parseTailscalePeerIps("not json"), []);
  assert.deepEqual(parseTailscalePeerIps("{}"), []);
  assert.deepEqual(parseTailscalePeerIps(JSON.stringify({ Peer: null })), []);
});
