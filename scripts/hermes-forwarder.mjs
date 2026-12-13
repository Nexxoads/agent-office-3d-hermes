#!/usr/bin/env node
/**
 * Hermes forwarder: runs next to the Hermes gateway (e.g. on your Mac) and
 * streams sanitized session events to a remote Agent Office 3D deployment.
 *
 *   node scripts/hermes-forwarder.mjs https://office.nexxoia.com <ingest-token>
 *
 * Optional env: HERMES_GATEWAY_URL (default http://127.0.0.1:54650),
 * HERMES_BRIDGE_POLL_MS, HERMES_GATEWAY_TOKEN, HERMES_GATEWAY_TICKETS_CMD.
 *
 * Reuses server/hermes/bridge.ts, so the exact same whitelisting/privacy rules
 * apply: only sanitized fields leave the machine.
 *
 * Run with Node >= 22.6:  node --experimental-strip-types scripts/hermes-forwarder.mjs ...
 */
import { startHermesBridge } from '../server/hermes/bridge.ts';

const [office, token] = process.argv.slice(2);
if (!office || !token) {
  console.error('Usage: node scripts/hermes-forwarder.mjs <https://office.example> <ingest-token>');
  process.exit(2);
}

const bridge = startHermesBridge({
  gatewayUrl: process.env.HERMES_GATEWAY_URL ?? 'http://127.0.0.1:54650',
  officeUrl: office.replace(/\/$/, ''),
  officeToken: token,
  staticToken: process.env.HERMES_GATEWAY_TOKEN,
  ticketsCmd: process.env.HERMES_GATEWAY_TICKETS_CMD,
  pollMs: Number(process.env.HERMES_BRIDGE_POLL_MS) || undefined,
  log: (m) => console.log(`[hermes-forwarder] ${m}`),
});

console.log(`[hermes-forwarder] forwarding Hermes sessions to ${office}`);
process.on('SIGINT', () => {
  bridge.stop();
  process.exit(0);
});
process.on('SIGTERM', () => {
  bridge.stop();
  process.exit(0);
});
