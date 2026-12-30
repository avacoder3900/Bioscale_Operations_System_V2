/**
 * PRD 01 R16 — the repo scan (scripts/scan-secrets.ts). Every "secret" below is
 * assembled at run time, so this file itself holds no token-shaped literal.
 */
import { describe, expect, it } from 'vitest';
import { applyAllow, lineHashOf, parseAllow, scanText } from '../../../scripts/scan-secrets';

const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const fake40 = Array.from({ length: 40 }, (_, i) => ALPHABET[(i * 7) % ALPHABET.length]).join('');
const Q = "'";

describe('scanText', () => {
	it('flags a 32+ character token assigned to a KEY / SECRET / TOKEN / PASSWORD name', () => {
		expect(scanText('a.test.ts', `const API_KEY = ${Q}${fake40}${Q};`)).toMatchObject([{ rule: 'assigned-token', line: 1, name: 'API_KEY' }]);
		expect(scanText('a.ts', `const k = process.env.AGENT_API_KEY || ${Q}${fake40}${Q};`)).toHaveLength(1);
		expect(scanText('a.ts', `  clientSecret: "${fake40}",`)).toHaveLength(1);
		expect(scanText('deploy.sh', `export BOT_TOKEN=${fake40}`)).toHaveLength(1);
		expect(scanText('a.py', `DB_PASSWORD = "${fake40}"`)).toHaveLength(1);
	});

	it('does not flag names only, short values, env reads or paths', () => {
		expect(scanText('.env.example', 'AGENT_API_KEY=\nMCP_API_KEY=""\n')).toHaveLength(0);
		expect(scanText('a.ts', `const API_KEY = ${Q}short-value-123${Q};`)).toHaveLength(0);
		expect(scanText('a.ts', 'const key = process.env.AGENT_API_KEY;')).toHaveLength(0);
		expect(scanText('a.ts', `const key = ${Q}robot-arm/pose-reference/external/p1/t.jpg${Q};`)).toHaveLength(0);
		expect(scanText('a.ts', `const title = ${Q}${fake40}${Q};`)).toHaveLength(0);
	});

	it('flags a mongodb URI with credentials, not one without or with a placeholder', () => {
		const uri = (pw: string) => ['mongodb+srv:', '', `app:${pw}@cluster0.example.mongodb.net/db`].join('/');
		expect(scanText('a.ts', `const u = "${uri('hunter' + '2abc')}"`)).toMatchObject([{ rule: 'mongodb-uri' }]);
		expect(scanText('a.md', uri('<password>'))).toHaveLength(0);
		expect(scanText('a.ts', 'mongodb://127.0.0.1:27017/bims_dev')).toHaveLength(0);
	});

	it('flags a Telegram bot token shape and a PEM private key header', () => {
		const tg = '1234567890' + ':' + 'A'.repeat(20) + 'b'.repeat(15);
		expect(scanText('a.sh', `curl https://api.telegram.org/bot${tg}/sendMessage`)).toMatchObject([{ rule: 'telegram-token' }]);
		expect(scanText('id', ['-----BEGIN', 'OPENSSH', 'PRIVATE', 'KEY-----'].join(' '))).toMatchObject([{ rule: 'private-key' }]);
	});

	it('a finding carries the path, line and name but never the value', () => {
		const [f] = scanText('x.ts', `\n\nconst API_KEY = ${Q}${fake40}${Q};`);
		expect(f.line).toBe(3);
		expect(JSON.stringify(f)).not.toContain(fake40);
	});
});

describe('allow-list', () => {
	it('an entry matches by path and line hash, survives the line moving, not the line changing', () => {
		const line = `const API_KEY = ${Q}${fake40}${Q};`;
		const allow = parseAllow(`# comment\nx.ts ${lineHashOf(line)}  # test placeholder\n`);
		expect(allow.errors).toHaveLength(0);
		expect(applyAllow(scanText('x.ts', `\n\n   ${line}`), allow.entries)).toHaveLength(0);
		expect(applyAllow(scanText('y.ts', line), allow.entries)).toHaveLength(1);
		expect(applyAllow(scanText('x.ts', line.replace(fake40, fake40.slice(1) + 'z')), allow.entries)).toHaveLength(1);
	});

	it('an entry without a reason is an error', () => {
		expect(parseAllow('x.ts 0123456789abcdef\n').errors).toHaveLength(1);
		expect(parseAllow('x.ts 0123456789abcdef  # why\n').errors).toHaveLength(0);
	});
});
