#!/usr/bin/env node
/**
 * BIMS floor helper (Floor Helper Contract v1). Run by launchd as com.bims.floor-helper.
 * Listens on 127.0.0.1:<port> (the Run page in Chrome) and <lanHost>:<port> (the
 * Step Program runner over the arm Pi's forward). No cloud keys, no outbound calls.
 */
import http from 'node:http';
import { loadConfig } from './lib/config.mjs';
import { createFloorHelper, VERSION } from './lib/helper.mjs';

const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);

let config;
try {
	config = loadConfig();
} catch (e) {
	log(`floor helper not started: ${e?.message ?? e}`);
	process.exit(1);
}

const helper = createFloorHelper({ config, stateFile: config.stateFile, log });
const servers = [];

function listen(host, listener) {
	const server = http.createServer((req, res) => void helper.handle(req, res, listener));
	server.requestTimeout = 0; // long-polls hold up to 20 s
	server.keepAliveTimeout = 30_000;
	let retry = null;
	const start = () => server.listen(config.port, host);
	server.on('listening', () => log(`listening on ${host}:${config.port} (${listener})`));
	server.on('error', (e) => {
		// The LAN address exists only while the Mac's cable link is up: keep trying, never exit for it.
		log(`${host}:${config.port} ${e.code ?? e.message}; retrying in 10 s`);
		clearTimeout(retry);
		retry = setTimeout(start, 10_000);
	});
	start();
	servers.push(server);
}

log(`floor helper ${VERSION} starting`);
listen('127.0.0.1', 'local');
if (config.lanHost && config.lanHost !== '127.0.0.1') listen(config.lanHost, 'lan');

function shutdown() {
	log('stopping');
	helper.close();
	for (const s of servers) s.close();
	setTimeout(() => process.exit(0), 500).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
