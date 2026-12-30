/**
 * scan-secrets.ts — keeps key values out of the repo (PRD 01 R16). No dependencies.
 *
 *   npx tsx scripts/scan-secrets.ts                 scan; exit 1 when anything is found
 *   npx tsx scripts/scan-secrets.ts --print-allow   print allow-list lines for the current findings
 *   npx tsx scripts/scan-secrets.ts <file> [...]    scan only these files
 *
 * Scans every file git tracks, plus new files git does not ignore. Fails on:
 *   1. assigned-token   a 32+ character token assigned to a name matching KEY|SECRET|TOKEN|PASSWORD
 *   2. mongodb-uri      a mongodb:// or mongodb+srv:// URI that carries a username and password
 *   3. telegram-token   a Telegram bot token shape (digits:35 characters)
 *   4. private-key      a PEM private key block header
 *
 * The matched value is NEVER printed: a finding shows path:line, the rule and the name only.
 * Real `.env` files are never opened (they are not tracked; `.env.example` is scanned).
 *
 * Allow-list: scripts/scan-secrets.allow — one entry per line:
 *     <path> <lineHash>  # <reason>
 * `lineHash` is the first 16 hex characters of the SHA-256 of the trimmed line, so an entry
 * survives the line moving but not the line changing. Every entry needs a reason.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Rule = 'assigned-token' | 'mongodb-uri' | 'telegram-token' | 'private-key';
export interface Finding {
	path: string;
	line: number;
	rule: Rule;
	name: string;
	lineHash: string;
}

const MAX_BYTES = 2 * 1024 * 1024;
const SKIP_EXT = /\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|tgz|woff2?|ttf|otf|eot|mp[34]|wav|mov|bin|stl|step|stp|3mf|xlsx?|docx?|pptx?|onnx|pt|npy|npz|lock|map|svg)$/i;
const SKIP_PATH = /(^|\/)(node_modules|\.git|\.svelte-kit|build|dist|\.vercel)\//;
const SKIP_FILE = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/;
/** A real env file is never opened. `.env.example` (names only) is scanned. */
const REAL_ENV_FILE = /(^|\/)\.env(\.(?!example$)[^/]*)?$/;

const NAME = String.raw`[A-Za-z0-9_.$\-]*(?:KEY|SECRET|TOKEN|PASSWORD)[A-Za-z0-9_]*`;
const TOKEN = String.raw`[A-Za-z0-9_\-+/=.]{32,}`;
/** NAME … (= | : | || | ??) 'token'  — the literal may follow a fallback on the same line. */
const QUOTED = new RegExp(String.raw`(${NAME})\b[^\n'"\`]{0,60}?(?:=|:|\|\||\?\?)\s*['"\`](${TOKEN})['"\`]`, 'gi');
/** NAME=token with no quotes (env files, shell, YAML). */
const BARE = new RegExp(String.raw`^\s*(?:export\s+)?(${NAME})\s*[=:]\s*(${TOKEN})\s*$`, 'i');
const MONGO = /mongodb(?:\+srv)?:\/\/([^\s:/@'"`<>]+):([^\s@'"`]+)@/gi;
const PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/;
const TELEGRAM = /(?<![0-9])\d{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g;

export function lineHashOf(line: string): string {
	return createHash('sha256').update(line.trim()).digest('hex').slice(0, 16);
}

/** A token worth failing on: letters and digits both, and not a path, URL, placeholder or repeated filler. */
function looksLikeSecret(value: string): boolean {
	if (!/[A-Za-z]/.test(value) || !/[0-9]/.test(value)) return false;
	if (/^(?:\.{0,2}\/|[A-Za-z]:\\|https?:)/.test(value)) return false;
	if (/\.(?:ts|js|json|svelte|py|md|txt|csv|html|css|sh|ya?ml|png|jpe?g|gif|webp|pdf|wav|mp[34])$/i.test(value)) return false;
	// A relative path: three or more segments, one of them a plain lower-case word.
	if (/^[\w.\-]+(?:\/[\w.\-]+){2,}$/.test(value) && value.split('/').some((seg) => /^[a-z][a-z\-]{2,}$/.test(seg))) return false;
	if (new Set(value).size < 8) return false;
	return true;
}

function placeholderPassword(pw: string): boolean {
	return /[<>${}*]|%3C/i.test(pw) || /^(?:pass(?:word)?|pwd|secret|x+|changeme|example|your[-_]?password)$/i.test(pw);
}

/** Findings in one file's text. Pure: used by the unit test. */
export function scanText(path: string, text: string): Finding[] {
	const out: Finding[] = [];
	const lines = text.split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (line.length > 20000) continue;
		const add = (rule: Rule, name: string) => {
			if (!out.some((f) => f.line === i + 1 && f.rule === rule)) {
				out.push({ path, line: i + 1, rule, name, lineHash: lineHashOf(line) });
			}
		};
		for (const m of line.matchAll(QUOTED)) if (looksLikeSecret(m[2])) add('assigned-token', m[1]);
		const bare = BARE.exec(line);
		if (bare && looksLikeSecret(bare[2])) add('assigned-token', bare[1]);
		for (const m of line.matchAll(MONGO)) if (!placeholderPassword(m[2])) add('mongodb-uri', 'mongodb URI');
		for (const _ of line.matchAll(TELEGRAM)) add('telegram-token', 'telegram bot token');
		if (PRIVATE_KEY.test(line)) add('private-key', 'PEM private key');
	}
	return out;
}

export interface AllowEntry {
	path: string;
	lineHash: string;
	reason: string;
}

/** Parses the allow-list. An entry with no reason is an error. */
export function parseAllow(text: string): { entries: AllowEntry[]; errors: string[] } {
	const entries: AllowEntry[] = [];
	const errors: string[] = [];
	text.split(/\r?\n/).forEach((raw, i) => {
		const line = raw.trim();
		if (!line || line.startsWith('#')) return;
		const m = /^(\S+)\s+([0-9a-f]{16})\s+#\s*(\S.*)$/.exec(line);
		if (!m) errors.push(`scan-secrets.allow line ${i + 1}: expected "<path> <lineHash>  # <reason>"`);
		else entries.push({ path: m[1], lineHash: m[2], reason: m[3] });
	});
	return { entries, errors };
}

export function applyAllow(findings: Finding[], allow: AllowEntry[]): Finding[] {
	const ok = new Set(allow.map((a) => `${a.path}\n${a.lineHash}`));
	return findings.filter((f) => !ok.has(`${f.path}\n${f.lineHash}`));
}

function scannable(path: string): boolean {
	return !SKIP_EXT.test(path) && !SKIP_PATH.test(path) && !SKIP_FILE.test(path) && !REAL_ENV_FILE.test(path);
}

function listFiles(root: string): string[] {
	const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
		cwd: root,
		maxBuffer: 256 * 1024 * 1024
	}).toString('utf8');
	return out.split('\0').filter(Boolean);
}

function main(): void {
	const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
	const args = process.argv.slice(2);
	const printAllow = args.includes('--print-allow');
	const named = args.filter((a) => !a.startsWith('--')).map((a) => relative(root, resolve(a)));
	const files = (named.length ? named : listFiles(root)).filter(scannable);

	const allowPath = join(root, 'scripts', 'scan-secrets.allow');
	const allow = existsSync(allowPath) ? parseAllow(readFileSync(allowPath, 'utf8')) : { entries: [], errors: [] };

	const all: Finding[] = [];
	for (const rel of files) {
		const abs = join(root, rel);
		let text: string;
		try {
			const st = statSync(abs);
			if (!st.isFile() || st.size > MAX_BYTES) continue;
			text = readFileSync(abs, 'utf8');
		} catch {
			continue; // deleted in the working tree, or unreadable
		}
		if (text.includes('\u0000')) continue; // binary
		all.push(...scanText(rel, text));
	}

	if (printAllow) {
		for (const f of all) console.log(`${f.path} ${f.lineHash}  # TODO reason (${f.rule}, line ${f.line}, ${f.name})`);
		return;
	}

	const findings = applyAllow(all, allow.entries);
	for (const e of allow.errors) console.error(e);
	for (const f of findings) console.error(`${f.path}:${f.line}  ${f.rule}  ${f.name}`);
	const allowed = all.length - findings.length;
	if (findings.length || allow.errors.length) {
		console.error(
			`\nscan-secrets: ${findings.length} finding(s) in ${files.length} files (${allowed} allow-listed). ` +
				'Remove the value and rotate the key; only a placeholder that is not a key goes in scripts/scan-secrets.allow.'
		);
		process.exit(1);
	}
	console.log(`scan-secrets: clean — ${files.length} files scanned, ${allowed} allow-listed line(s).`);
}

// Run only as a script, not when a test imports scanText.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
