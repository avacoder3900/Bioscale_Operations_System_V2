#!/usr/bin/env node
/**
 * Arm Pi video heat test (2026-12-04, settings confirmed by Alejandro).
 *
 *   node services/robot-arm/scripts/arm-video-heat-test.mjs [--out DIR] [--dry]
 *
 * 1. Refuses to start if an arm session is active.
 * 2. Starts a 15 s sampler ON the Pi (/tmp/heat/samples.csv): SoC temp, clock,
 *    get_throttled, CPU ticks of the arm service, every ffmpeg, cloudflared, and
 *    the whole system. The workstation reads it over SSH about once a minute.
 * 3. Pauses Pi video (POST /cameras/video/hold): every open stream ends and new
 *    ones are refused with "Paused For A Heat Test", except this script's own
 *    (the hold's one-time pass).
 * 4. Baseline: waits until the mean of the last 10 min differs from the mean of
 *    the 10 min before by < 0.5 C; baseline = the last 10-min mean.
 * 5. Each test: waits until the 1-min mean is within 1 C of baseline, then pulls
 *    the stream through the Cloudflare tunnel over WebSocket (as BIMS does) for
 *    5 min, keeping the first 10 s as a clip. The Pi's 84 C stop stays on.
 * 6. After the last test, waits for baseline again, releases the hold, stops the
 *    sampler and writes results.json, results.md, samples.csv and the clips.
 *
 * Needs: ssh key ~/.ssh/id_ed25519_armpi for brevitest3@<ARM_PI_HOST> and
 * ROBOT_ARM_API_KEY in .env (the Pi's own API key; used only on the Pi via SSH).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const TESTS = [
	{ name: '480p 20', res: '480p', fps: 20, kbps: 200 },
	{ name: '480p 30', res: '480p', fps: 30, kbps: 500 },
	{ name: '1080p 30 Low Bitrate', res: '1080p', fps: 30, kbps: 500 },
	{ name: '1080p 30 High Bitrate', res: '1080p', fps: 30, kbps: 6000 }
];
const SMOKE = process.argv.includes('--smoke'); // one 30 s test, no baseline or cool-down waits
const TEST_S = SMOKE ? 30 : 300;
const CLIP_S = 10;
const SAMPLE_S = 15;
const BASELINE_WINDOW_S = 600;
const BASELINE_STABLE_C = 0.5;
const COOL_WITHIN_C = 1.0;
const POLL_S = 60;
const HOLD_MIN = 240;
const MAX_WAIT_S = 3 * 3600;

const args = process.argv.slice(2);
const dry = args.includes('--dry');
const outIdx = args.indexOf('--out');
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const OUT = resolve(outIdx >= 0 ? args[outIdx + 1] : join(homedir(), 'Documents', 'Brevitest', 'arm-heat-tests', stamp));

const HOST = process.env.ARM_PI_HOST || '100.103.204.105';
const KEY = join(homedir(), '.ssh', 'id_ed25519_armpi');
const API_KEY = (() => {
	if (process.env.ROBOT_ARM_API_KEY) return process.env.ROBOT_ARM_API_KEY;
	for (const f of ['.env', '../Bioscale_Operations_System_V2_master/.env']) {
		if (!existsSync(f)) continue;
		const m = readFileSync(f, 'utf8').match(/^ROBOT_ARM_API_KEY\s*=\s*"?([^"\r\n]*)"?/m);
		if (m) return m[1].trim();
	}
	throw new Error('ROBOT_ARM_API_KEY not found');
})();

// A PID file, not pkill -f: the pattern would also match this SSH command's own shell.
const STOP_SAMPLER = 'if [ -f /tmp/heat/pid ]; then kill $(cat /tmp/heat/pid) 2>/dev/null; rm -f /tmp/heat/pid; fi';
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));

function ssh(cmd, { input, timeout = 60_000 } = {}) {
	return execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20', '-i', KEY, `brevitest3@${HOST}`, cmd], {
		input,
		timeout,
		encoding: 'utf8',
		stdio: ['pipe', 'pipe', 'pipe']
	});
}
function sshRetry(cmd, opts) {
	for (let i = 1; ; i++) {
		try {
			return ssh(cmd, opts);
		} catch (e) {
			if (i >= 5) throw e;
			log(`ssh failed (${i}/5), retrying: ${String(e.message).split('\n')[0]}`);
			execFileSync(process.platform === 'win32' ? 'cmd' : 'sleep', process.platform === 'win32' ? ['/c', 'timeout', '/t', '5', '/nobreak'] : ['5'], { stdio: 'ignore' });
		}
	}
}
// Pi HTTP calls go over SSH to localhost: the API key never leaves the Pi link.
function pi(method, path) {
	const out = sshRetry(`curl -s -m 20 -X ${method} -H "x-api-key: $(cat /tmp/heat/k)" "http://127.0.0.1:8000${path}"`);
	try {
		return JSON.parse(out);
	} catch {
		return { raw: out };
	}
}

const SAMPLER = `#!/bin/bash
M=$(systemctl show -p MainPID --value robot-arm); SVC=$(pgrep -P "$M" | head -1)
CF=$(pgrep -x cloudflared | head -1)
echo "t,temp_mc,clock_khz,throttled,svc,ffmpeg,cloudflared,busy,total,ffmpeg_n"
while true; do
  t=$(date +%s); temp=$(cat /sys/class/thermal/thermal_zone0/temp)
  clk=$(cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq)
  thr=$(vcgencmd get_throttled 2>/dev/null | cut -d= -f2)
  svc=$(awk '{print $14+$15}' /proc/$SVC/stat 2>/dev/null); svc=\${svc:-0}
  ff=0; n=0; for p in $(pgrep -x ffmpeg); do v=$(awk '{print $14+$15}' /proc/$p/stat 2>/dev/null); ff=$((ff+\${v:-0})); n=$((n+1)); done
  cf=$(awk '{print $14+$15}' /proc/$CF/stat 2>/dev/null); cf=\${cf:-0}
  read -r _ u ni s i w q sq st _ < /proc/stat; busy=$((u+ni+s+q+sq+st)); tot=$((busy+i+w))
  echo "$t,$temp,$clk,$thr,$svc,$ff,$cf,$busy,$tot,$n"
  sleep ${SAMPLE_S}
done
`;

function readSamples() {
	const txt = sshRetry('cat /tmp/heat/samples.csv');
	return txt
		.trim()
		.split('\n')
		.slice(1)
		.map((l) => l.split(','))
		.filter((c) => c.length >= 10)
		.map((c) => ({
			t: +c[0],
			temp: +c[1] / 1000,
			clock: +c[2] / 1000,
			thr: parseInt(c[3], 16) || 0,
			svc: +c[4],
			ffmpeg: +c[5],
			cf: +c[6],
			busy: +c[7],
			total: +c[8],
			ffn: +c[9]
		}));
}
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const windowTemps = (s, from, to) => s.filter((x) => x.t > from && x.t <= to).map((x) => x.temp);

let holdPass = null;
let lastHoldAt = 0;
function hold() {
	const r = pi('POST', `/cameras/video/hold?minutes=${HOLD_MIN}`);
	if (!r.pass) throw new Error(`hold failed: ${JSON.stringify(r).slice(0, 200)}`);
	if (holdPass && r.pass !== holdPass) log('hold pass changed (hold had expired)');
	holdPass = r.pass;
	lastHoldAt = Date.now();
	return r;
}
function keepHold() {
	if (Date.now() - lastHoldAt > 30 * 60_000) hold();
}

async function waitBaseline() {
	log('Baseline: waiting for the 10-min mean to settle within', BASELINE_STABLE_C, 'C');
	const t0 = Date.now();
	for (;;) {
		keepHold();
		const s = readSamples();
		const now = s.at(-1)?.t ?? 0;
		const last = windowTemps(s, now - BASELINE_WINDOW_S, now);
		const prev = windowTemps(s, now - 2 * BASELINE_WINDOW_S, now - BASELINE_WINDOW_S);
		const need = (BASELINE_WINDOW_S / SAMPLE_S) * 0.9;
		if (last.length >= need && prev.length >= need) {
			const d = Math.abs(mean(last) - mean(prev));
			log(`  last 10 min ${mean(last).toFixed(2)} C, previous ${mean(prev).toFixed(2)} C, diff ${d.toFixed(2)}`);
			if (d < BASELINE_STABLE_C) return { baseline: mean(last), at: now, waitedS: (Date.now() - t0) / 1000 };
		} else {
			log(`  collecting (${last.length + prev.length} of ${Math.ceil(2 * need)} samples), now ${s.at(-1)?.temp ?? '?'} C`);
		}
		if ((Date.now() - t0) / 1000 > MAX_WAIT_S) throw new Error('baseline did not settle within 3 h');
		await sleep(POLL_S);
	}
}

async function waitCool(baseline, label) {
	log(`${label}: waiting for the 1-min mean to be within ${COOL_WITHIN_C} C of baseline ${baseline.toFixed(2)} C`);
	const t0 = Date.now();
	for (;;) {
		keepHold();
		const s = readSamples();
		const now = s.at(-1)?.t ?? 0;
		const m = mean(windowTemps(s, now - 60, now));
		if (m <= baseline + COOL_WITHIN_C) {
			log(`  ${m.toFixed(2)} C, back at baseline after ${((Date.now() - t0) / 60000).toFixed(1)} min`);
			return (Date.now() - t0) / 1000;
		}
		log(`  1-min mean ${m.toFixed(2)} C`);
		if ((Date.now() - t0) / 1000 > MAX_WAIT_S) throw new Error(`${label}: not back at baseline within 3 h`);
		await sleep(POLL_S);
	}
}

function tunnelOrigin() {
	const out = sshRetry('journalctl -u arm-tunnel --no-pager -n 300 | grep -o "https://[a-z0-9-]*\\.trycloudflare\\.com" | tail -1').trim();
	if (!/^https:\/\//.test(out)) throw new Error('no Cloudflare tunnel URL in the arm-tunnel journal');
	return out;
}

function mintToken() {
	let r = pi('POST', '/cameras/auth');
	if (!r.stream_token) r = pi('GET', '/cameras/auth');
	if (!r.stream_token) throw new Error('could not mint a view token');
	return r.stream_token;
}

function runStream(test, origin, token, clipPath) {
	return new Promise((done) => {
		const client = `heat${Date.now().toString(36)}`;
		const url =
			`${origin.replace(/^http/, 'ws')}/cameras/external/video.ws?token=${encodeURIComponent(token)}` +
			`&res=${test.res}&fps=${test.fps}&kbps=${test.kbps}&view=heattest&client=${client}&route=tunnel` +
			`&hold_pass=${encodeURIComponent(holdPass)}`;
		const ws = new WebSocket(url);
		ws.binaryType = 'arraybuffer';
		const r = { client, bytes: 0, messages: 0, firstByteS: null, endedEarly: null, error: null, startedAt: Date.now() };
		const clip = [];
		let clipBytes = 0;
		const finish = () => {
			clearTimeout(timer);
			r.seconds = (Date.now() - r.startedAt) / 1000;
			writeFileSync(clipPath, Buffer.concat(clip.map((u) => Buffer.from(u))));
			r.clipBytes = clipBytes;
			done(r);
		};
		const timer = setTimeout(() => {
			r.ended = 'test_complete';
			try {
				ws.close();
			} catch {}
			finish();
		}, TEST_S * 1000);
		ws.onmessage = (m) => {
			if (typeof m.data === 'string') {
				r.error = m.data.slice(0, 200);
				return;
			}
			const n = m.data.byteLength;
			if (r.firstByteS === null) r.firstByteS = (Date.now() - r.startedAt) / 1000;
			r.bytes += n;
			r.messages += 1;
			if ((Date.now() - r.startedAt) / 1000 <= CLIP_S + (r.firstByteS ?? 0)) {
				clip.push(new Uint8Array(m.data));
				clipBytes += n;
			}
		};
		ws.onclose = (e) => {
			if (r.ended) return;
			r.ended = 'closed_early';
			r.endedEarly = `${e.code}${e.reason ? ' ' + e.reason : ''}`;
			finish();
		};
		ws.onerror = () => {
			r.error = r.error || 'websocket error';
		};
	});
}

function cpuPct(s, from, to, key) {
	// % of one core, from tick deltas (100 Hz) between consecutive samples inside the window.
	const w = s.filter((x) => x.t >= from && x.t <= to);
	let ticks = 0;
	let secs = 0;
	for (let i = 1; i < w.length; i++) {
		const d = w[i][key] - w[i - 1][key];
		const dt = w[i].t - w[i - 1].t;
		if (d >= 0 && dt > 0) {
			ticks += d;
			secs += dt;
		}
	}
	return secs ? (ticks / secs) : NaN; // ticks/s at 100 Hz == % of one core
}
function systemPct(s, from, to) {
	const w = s.filter((x) => x.t >= from && x.t <= to);
	if (w.length < 2) return NaN;
	return (100 * (w.at(-1).busy - w[0].busy)) / (w.at(-1).total - w[0].total); // % of all 4 cores
}

function piStreamEnd(client) {
	const r = pi('GET', '/cameras/video/events?limit=200');
	const ev = (r.events || []).filter((e) => e.client === client);
	return { end: ev.find((e) => e.kind === 'stream_end') || null, refused: ev.find((e) => /refus/.test(e.kind)) || null };
}

function summarize(test, run, s, from, to, baseline, coolS) {
	const w = s.filter((x) => x.t >= from && x.t <= to);
	const temps = w.map((x) => x.temp);
	const endT = w.at(-1)?.t ?? to;
	const lastMin = s.filter((x) => x.t >= endT - 60 && x.t <= endT);
	const risePerMin = lastMin.length >= 2 ? ((lastMin.at(-1).temp - lastMin[0].temp) * 60) / (lastMin.at(-1).t - lastMin[0].t) : NaN;
	const thrBits = w.reduce((a, x) => a | (x.thr & 0xf), 0);
	const flags = [
		thrBits & 1 && 'under-voltage',
		thrBits & 2 && 'clock capped',
		thrBits & 4 && 'throttled',
		thrBits & 8 && 'soft temp limit'
	].filter(Boolean);
	const { end, refused } = piStreamEnd(run.client);
	const deliveredKbps = run.seconds ? (run.bytes * 8) / 1000 / Math.max(1, run.seconds - (run.firstByteS ?? 0)) : NaN;
	const fps = end?.avg_fps ?? null;
	const res = {
		...test,
		startC: temps[0],
		peakC: Math.max(...temps),
		endC: temps.at(-1),
		riseLastMinCPerMin: risePerMin,
		minClockMHz: Math.min(...w.map((x) => x.clock)),
		throttle: flags,
		serviceCpuPct: cpuPct(s, from, to, 'svc'),
		ffmpegCpuPct: cpuPct(s, from, to, 'ffmpeg'),
		tunnelCpuPct: cpuPct(s, from, to, 'cf'),
		systemPctOfAllCores: systemPct(s, from, to),
		piAvgFps: fps,
		piAvgKbps: end?.avg_kbps ?? null,
		deliveredKbps,
		framesShort: end?.frames_short ?? end?.frames_missed ?? null,
		piEndReason: end?.reason ?? null,
		refused: refused?.detail ?? null,
		wsEnded: run.ended,
		wsEndedEarly: run.endedEarly,
		wsError: run.error,
		seconds: run.seconds,
		firstByteS: run.firstByteS,
		coolDownMin: coolS / 60,
		baselineC: baseline
	};
	res.pass = {
		fps: fps !== null && fps >= 0.95 * test.fps,
		bitrate: Math.abs(deliveredKbps - test.kbps) <= 0.15 * test.kbps,
		noHeatStop: run.ended === 'test_complete' && res.piEndReason !== 'heat_stop',
		peakBelow80: res.peakC < 80
	};
	return res;
}

function table(results, base) {
	const f = (x, d = 1) => (x === null || x === undefined || Number.isNaN(x) ? '—' : Number(x).toFixed(d));
	const yn = (b) => (b ? 'Yes' : 'No');
	const rows = results.map(
		(r) =>
			`| ${r.res} ${r.fps} fps ${r.kbps / 1000} Mbit/s | ${f(r.startC)} | ${f(r.peakC)} | ${f(r.endC)} | ${f(r.riseLastMinCPerMin, 2)} | ${f(r.serviceCpuPct, 0)} % | ${f(r.ffmpegCpuPct, 0)} % | ${f(r.tunnelCpuPct, 0)} % | ${f(r.piAvgFps)} | ${f(r.deliveredKbps / 1000, 2)} | ${r.throttle.length ? r.throttle.join(', ') : 'None'} | ${f(r.coolDownMin)} | ${yn(r.pass.fps)} / ${yn(r.pass.bitrate)} / ${yn(r.pass.noHeatStop)} / ${yn(r.pass.peakBelow80)} |`
	);
	return [
		`Baseline: ${f(base.baseline, 2)} C (found after ${f(base.waitedS / 60)} min)`,
		'',
		'| Test | Start °C | Peak °C | End °C | Rise Last Min (°C/min) | Service CPU | ffmpeg CPU | Tunnel CPU | Pi fps | Delivered Mbit/s | Throttle | Cool-Down (min) | Pass: fps / Bitrate / No Heat Stop / Peak < 80 |',
		'|---|---|---|---|---|---|---|---|---|---|---|---|---|',
		...rows
	].join('\n');
}

async function main() {
	mkdirSync(OUT, { recursive: true });
	log('Results folder:', OUT);
	sshRetry('mkdir -p /tmp/heat && cat > /tmp/heat/k && chmod 600 /tmp/heat/k', { input: API_KEY });
	const sess = pi('GET', '/sessions/active');
	if (sess.active) throw new Error('an arm session is active; not starting');
	const origin = tunnelOrigin();
	log('Tunnel:', origin.replace(/\/\/([^.]{4})[^.]*/, '//$1…'));
	if (dry) {
		log('dry run: tunnel + session check OK');
		return;
	}
	sshRetry(`${STOP_SAMPLER}; cat > /tmp/heat/sampler.sh && chmod +x /tmp/heat/sampler.sh && { setsid nohup /tmp/heat/sampler.sh < /dev/null > /tmp/heat/samples.csv 2>&1 & echo $! > /tmp/heat/pid; }`, { input: SAMPLER });
	log('Sampler started on the Pi');
	const h = hold();
	log(`Video paused on the Pi (${h.closed} stream(s) closed)`);

	const results = [];
	let base = null;
	try {
		if (SMOKE) {
			await sleep(2 * SAMPLE_S + 2);
			const s0 = readSamples();
			base = { baseline: mean(s0.map((x) => x.temp)), at: s0.at(-1).t, waitedS: 0, smoke: true };
		} else base = await waitBaseline();
		log(`Baseline ${base.baseline.toFixed(2)} C`);
		writeFileSync(join(OUT, 'baseline.json'), JSON.stringify(base, null, 2));
		for (const [i, test] of (SMOKE ? [TESTS[1]] : TESTS).entries()) {
			hold();
			if (i > 0 && !SMOKE) await waitCool(base.baseline, `Before ${test.name}`);
			const token = mintToken();
			const startT = Math.floor(Date.now() / 1000);
			log(`Test ${i + 1}/${TESTS.length}: ${test.res} ${test.fps} fps ${test.kbps / 1000} Mbit/s for ${TEST_S / 60} min`);
			const run = await runStream(test, origin, token, join(OUT, `clip-${i + 1}-${test.res}-${test.fps}fps-${test.kbps}k.h264`));
			const endT = Math.floor(Date.now() / 1000);
			log(`  ended: ${run.ended}${run.endedEarly ? ' (' + run.endedEarly + ')' : ''}, ${(run.bytes / 1e6).toFixed(1)} MB`);
			await sleep(SAMPLE_S + 5);
			const coolS = SMOKE ? 0 : await waitCool(base.baseline, `After ${test.name}`);
			const s = readSamples();
			const r = summarize(test, run, s, startT, endT, base.baseline, coolS);
			results.push(r);
			log(`  peak ${r.peakC.toFixed(1)} C, rise last min ${r.riseLastMinCPerMin.toFixed(2)} C/min, ffmpeg ${r.ffmpegCpuPct.toFixed(0)} %, Pi fps ${r.piAvgFps}`);
			writeFileSync(join(OUT, 'results.json'), JSON.stringify({ base, results }, null, 2));
		}
	} finally {
		try {
			pi('DELETE', '/cameras/video/hold');
			log('Video pause released');
		} catch (e) {
			log('WARNING could not release the video pause:', e.message);
		}
		try {
			writeFileSync(join(OUT, 'samples.csv'), sshRetry('cat /tmp/heat/samples.csv'));
			sshRetry(`${STOP_SAMPLER}; rm -f /tmp/heat/k`);
			log('Sampler stopped');
		} catch (e) {
			log('WARNING sampler cleanup:', e.message);
		}
		if (base && results.length) {
			const md = table(results, base);
			writeFileSync(join(OUT, 'results.md'), md + '\n');
			console.log('\n' + md);
		}
	}
}

process.on('SIGINT', () => {
	try {
		pi('DELETE', '/cameras/video/hold');
		sshRetry(`${STOP_SAMPLER}; rm -f /tmp/heat/k`);
	} catch {}
	process.exit(130);
});

main().catch((e) => {
	console.error('FAILED:', e.message);
	process.exitCode = 1;
});
