#!/usr/bin/env node
import { resolvePaths } from "../lib/config.mjs";
import { grantLease, revokeLease, readAnyLease, readDreamLock } from "../lib/auth.mjs";

const args = process.argv.slice(2);
const cmd = args[0] || "status";

function getFlag(name, fallback = null) {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  const eq = args.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  return fallback;
}

const hasFlag = (name) => args.includes(name);

const paths = resolvePaths({
  pluginData: getFlag("--plugin-data"),
  dbPath: getFlag("--db"),
});

if (cmd === "grant") {
  const convId = getFlag("--conv") || getFlag("--conversation") || "";
  const ttlMin = Number(getFlag("--ttl", "30")) || 30;
  const grantedBy = getFlag("--by", "user-cli");
  const pidFlag = getFlag("--pid");
  const ownerPid = pidFlag ? Number(pidFlag) : undefined;
  const res = grantLease({
    convId,
    ttlMin,
    grantedBy,
    pluginData: paths.pluginData,
    dbPath: paths.dbPath,
    ...(ownerPid ? { ownerPid } : {}),
  });
  console.log(JSON.stringify(res, null, 2));
  process.exit(res.ok ? 0 : 1);
}

if (cmd === "revoke") {
  const force = hasFlag("--force");
  const res = revokeLease({
    pluginData: paths.pluginData,
    dbPath: paths.dbPath,
    force,
  });
  console.log(JSON.stringify(res, null, 2));
  process.exit(0);
}

if (cmd === "status") {
  const lease = readAnyLease(paths.pluginData);
  const lock = readDreamLock(paths.dbPath);
  const now = Date.now();
  const active = Boolean(lease && lease.expiresAt && now < Number(lease.expiresAt));
  console.log(
    JSON.stringify(
      {
        ok: true,
        pluginData: paths.pluginData,
        dbPath: paths.dbPath,
        leaseActive: active,
        lease,
        dreamLock: lock,
      },
      null,
      2
    )
  );
  process.exit(0);
}

console.error("Usage: node tools/dream-lease.mjs <status|grant --conv <conversationId> [--ttl 30]|revoke [--force]>");
process.exit(2);
