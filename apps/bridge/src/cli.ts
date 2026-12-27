import { createHash, randomBytes, randomInt } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import QRCode from 'qrcode';
import { LIMITS, buildPairUri } from '@sticker-foundry/protocol';
import { BridgeConfigError, loadBridgeConfig } from './config';
import { BridgeDaemon } from './daemon';
import { DeviceStore } from './stateLock';
import { createPassiveStudioAdapter } from './studio/passiveAdapter';
import { scanLiveStudioProcess } from './studio/procGuard';
import { SchemaMismatchError, SKEW_EXIT_CODE } from './studio/schemaGuard';
import { StudioDirMismatchError } from './studio/procGuard';

function log(severity: string, msg: string, fields?: Record<string, unknown>): void {
  const line = JSON.stringify({ severity, message: msg, ...fields });
  if (severity === 'ERROR' || severity === 'WARNING') process.stderr.write(line + '\n');
  else process.stdout.write(line + '\n');
}

const logger = {
  info: (m: string, f?: Record<string, unknown>) => log('INFO', m, f),
  warn: (m: string, f?: Record<string, unknown>) => log('WARNING', m, f),
  error: (m: string, f?: Record<string, unknown>) => log('ERROR', m, f),
};

async function cmdStart(): Promise<void> {
  const cfg = loadBridgeConfig(process.env, { allowMock: false });
  const passive = await createPassiveStudioAdapter({
    dataDir: cfg.studioDataDir,
    studioBackendDir: cfg.studioBackendDir,
  });

  const daemon = new BridgeDaemon({
    relayWsUrl: cfg.relayWsUrl,
    relayHttpOrigin: cfg.relayHttpOrigin,
    engineToken: cfg.engineToken,
    bridgeStateDir: cfg.bridgeStateDir,
    studio: passive.adapter,
    agentEmail: cfg.agentEmail,
    emailCmd: cfg.emailCmd,
    allowCustomRecipient: cfg.allowCustomRecipient,
    paidHourlyCap: cfg.paidHourlyCap,
    runnerAlive: passive.liveProcess.alive,
    runnerProbeFn: () => scanLiveStudioProcess(cfg.studioDataDir).alive,
    skewConfig: {
      dataDir: cfg.studioDataDir,
      studioDir: passive.studioDir,
      initialSchemaVersion: passive.schemaVersion,
      initialMainMjsMtimeMs: passive.mainMjsMtimeMs,
    },
    onSkewExit: (reason) => {
      logger.warn('exiting for clean restart after studio skew', { reason, code: SKEW_EXIT_CODE });
      process.exit(SKEW_EXIT_CODE);
    },
    logger,
  });

  let stopping = false;
  const shutdown = (sig: string) => {
    if (stopping) return;
    stopping = true;
    logger.info('stopping bridge daemon', { signal: sig });
    void daemon.close().finally(() => process.exit(0));
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  await daemon.start();
  logger.info('sticker foundry passive bridge online', {
    mode: cfg.mode,
    relay: cfg.relayHttpOrigin,
    runner_alive: daemon.isRunnerAlive,
    schema_version: passive.schemaVersion,
  });
}

async function cmdPair(args: string[]): Promise<void> {
  const cfg = loadBridgeConfig(process.env, { allowMock: true });
  let name = '';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--name' && args[i + 1]) {
      name = args[++i];
    }
  }

  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const salt = randomBytes(16).toString('hex');
  const code_hash = createHash('sha256').update(code + salt, 'utf8').digest('hex');
  const expires_at = Math.floor(Date.now() / 1000) + LIMITS.PAIR_TTL_S;

  const resp = await fetch(`${cfg.relayHttpOrigin}/pair/offer`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.engineToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ code_hash, salt, expires_at, ...(name ? { name } : {}) }),
  });
  if (!resp.ok) {
    throw new Error(`Failed to register pairing offer with relay (HTTP ${resp.status})`);
  }

  const uri = buildPairUri(cfg.relayHttpOrigin, code);
  const qr = await QRCode.toString(uri, { type: 'terminal', small: true });
  process.stdout.write('\n' + qr + '\n');
  process.stdout.write(`Relay:      ${cfg.relayHttpOrigin}\n`);
  process.stdout.write(`Pair Code:  ${code.slice(0, 3)} ${code.slice(3)}\n`);
  process.stdout.write(`Expires in: ${LIMITS.PAIR_TTL_S}s (single use, 5-attempt burn)\n`);
  process.stdout.write(`URI:        ${uri}\n\n`);
}

async function cmdStatus(): Promise<void> {
  const cfg = loadBridgeConfig(process.env, { allowMock: true });
  const runner = scanLiveStudioProcess(cfg.studioDataDir);
  let relayStatus: unknown = { reachable: false };
  try {
    const resp = await fetch(`${cfg.relayHttpOrigin}/engine/status`);
    if (resp.ok) relayStatus = await resp.json();
    else relayStatus = { reachable: false, status: resp.status };
  } catch (err) {
    relayStatus = { reachable: false, error: err instanceof Error ? err.message : String(err) };
  }
  const devices = new DeviceStore(cfg.bridgeStateDir).list();
  process.stdout.write(
    JSON.stringify(
      {
        mode: cfg.mode,
        relay_origin: cfg.relayHttpOrigin,
        relay_status: relayStatus,
        runner_alive: runner.alive,
        paired_devices: devices.filter((d) => !d.revoked_at).length,
        revoked_devices: devices.filter((d) => Boolean(d.revoked_at)).length,
      },
      null,
      2,
    ) + '\n',
  );
}

async function cmdDevices(args: string[]): Promise<void> {
  const cfg = loadBridgeConfig(process.env, { allowMock: true });
  const store = new DeviceStore(cfg.bridgeStateDir);
  const sub = args[0] ?? 'list';
  if (sub === 'list') {
    const list = store.list();
    if (list.length === 0) {
      process.stdout.write('No paired devices recorded.\n');
      return;
    }
    for (const d of list) {
      const status = d.revoked_at ? 'REVOKED' : 'ACTIVE';
      process.stdout.write(`${d.device_id}  ${status.padEnd(7)}  ${d.platform.padEnd(7)}  ${d.name}\n`);
    }
    return;
  }
  if (sub === 'revoke') {
    const id = args[1];
    if (!id) throw new Error('usage: sf-bridge devices revoke <device_id>');
    store.revoke(id);
    process.stdout.write(`Revoked ${id} in ${store.filePath}. Restart bridge or wait for live push to enforce.\n`);
    return;
  }
  throw new Error(`Unknown devices subcommand: ${sub}`);
}

export async function runCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  const cmd = argv[0];
  switch (cmd) {
    case 'start':
      await cmdStart();
      return;
    case 'pair':
      await cmdPair(argv.slice(1));
      return;
    case 'status':
      await cmdStatus();
      return;
    case 'devices':
      await cmdDevices(argv.slice(1));
      return;
    default:
      process.stderr.write(
        'Usage: sf-bridge <start | pair [--name <label>] | status | devices list | devices revoke <device_id>>\n',
      );
      process.exit(2);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli().catch((err) => {
    if (err instanceof StudioDirMismatchError) {
      logger.error(err.message);
      process.exit(err.exitCode);
    }
    if (err instanceof SchemaMismatchError) {
      logger.error(err.message, { current: err.currentVersion, expected: err.expectedVersion });
      process.exit(err.exitCode);
    }
    if (err instanceof BridgeConfigError) {
      logger.error(`config error: ${err.message}`);
      process.exit(2);
    }
    logger.error('fatal error', { error: err instanceof Error ? err.message : String(err) });
    process.exit(1);
  });
}
