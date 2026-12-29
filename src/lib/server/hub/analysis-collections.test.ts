/**
 * Read-only analysis login (hub PRD 11 §5.4): every collection a model declares must be
 * classified in scripts/hub/analysis-collections.mjs, and nothing on the deny-list may
 * reach the role. No database: importing the models only registers schemas.
 * Run: npm run test:unit
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import '$lib/server/db/models';
import {
	ALLOWED,
	DENIED,
	NOT_GRANTED,
	DATABASE,
	ROLE_NAME,
	classify,
	isDenied,
	findConflicts,
	buildPrivileges
	// @ts-ignore -- plain .mjs data module shared with the print script
} from '../../../../scripts/hub/analysis-collections.mjs';
// @ts-ignore -- plain .mjs script
import { atlasRole, mongoshCommand } from '../../../../scripts/hub/atlas-analysis-role.mjs';

const modelCollections = (): string[] =>
	[...new Set(Object.values(mongoose.models).map((m) => m.collection.name))].sort();

/** The names the PRD says must never be readable (5.4 deny-list and D5). */
const PRD_NEVER = [
	'subjects', 'app_users', 'app_account_settings', 'app_account_blocks', 'customer_accounts',
	'consumer_invites', 'cartridge_ownership', 'customers', 'users', 'sessions', 'roles',
	'invite_tokens', 'integrations', 'bims_signing_keys', 'operator_badges', 'electronic_signatures',
	'audit_log', 'webhook_logs', 'notification_settings', 'ask_bims_conversation_logs',
	'ask_bims_cost_logs', 'ask_bims_feedback', 'floor_leases', 'floor_requests', 'auth_attempts',
	'webauthn_challenges', 'hub_settings', 'bims_api_rate_limits', 'files', 'document_repository',
	'documents'
];

describe('analysis login — collection classification', () => {
	it('finds the models (guards against an empty import making every check pass)', () => {
		const names = modelCollections();
		expect(names.length).toBeGreaterThan(150);
		for (const n of ['spus', 'users', 'subjects', 'kanban_tasks', 'integrations']) expect(names).toContain(n);
	});

	it('every model collection is classified allowed, denied or not granted', () => {
		const unclassified = modelCollections().filter((n) => classify(n) === 'unclassified');
		expect(
			unclassified,
			`New collection(s) with no decision: ${unclassified.join(', ')}. ` +
				'Add each to ALLOWED_GROUPS, DENIED or NOT_GRANTED in scripts/hub/analysis-collections.mjs ' +
				'(when unsure: NOT_GRANTED).'
		).toEqual([]);
	});

	it('no name sits in two lists', () => {
		expect(findConflicts()).toEqual([]);
	});

	it('NOT_GRANTED holds only collections a model still declares', () => {
		const names = new Set(modelCollections());
		expect((NOT_GRANTED as string[]).filter((n) => !names.has(n))).toEqual([]);
	});
});

describe('analysis login — the role', () => {
	const privileges = buildPrivileges() as { resource: { db: string; collection: string }; actions: string[] }[];
	const granted = privileges.map((p) => p.resource.collection).filter(Boolean);

	it('never grants a deny-listed collection', () => {
		for (const n of PRD_NEVER) {
			expect(isDenied(n), `${n} must be denied`).toBe(true);
			expect(granted).not.toContain(n);
		}
		expect(granted.filter((n) => isDenied(n))).toEqual([]);
		for (const n of DENIED as string[]) expect(granted).not.toContain(n);
	});

	it('grants exactly the allowed list, on one database', () => {
		expect([...granted].sort()).toEqual([...(ALLOWED as string[])].sort());
		expect(new Set(privileges.map((p) => p.resource.db))).toEqual(new Set([DATABASE]));
		expect(DATABASE).toBe('bioscale');
	});

	it('leaves out shipping until it is confirmed to hold no addresses', () => {
		expect(granted).not.toContain('shipping_lots');
		expect(granted).not.toContain('shipping_packages');
	});

	it('grants read actions only', () => {
		for (const p of privileges) {
			if (p.resource.collection === '') expect(p.actions).toEqual(['listCollections']);
			else expect(p.actions).toEqual(['find', 'listIndexes', 'collStats']);
		}
		expect(privileges.filter((p) => p.resource.collection === '')).toHaveLength(1);
	});

	it('the Atlas form carries the same grants and no write action', () => {
		const role = atlasRole();
		expect(role.roleName).toBe(ROLE_NAME);
		expect(role.inheritedRoles).toEqual([]);
		expect(role.actions.map((a: any) => a.action)).toEqual(['FIND', 'LIST_INDEXES', 'COLL_STATS', 'LIST_COLLECTIONS']);
		for (const a of role.actions) {
			const names = a.resources.map((r: any) => r.collection);
			if (a.action === 'LIST_COLLECTIONS') expect(names).toEqual(['']);
			else expect([...names].sort()).toEqual([...(ALLOWED as string[])].sort());
			for (const n of PRD_NEVER) expect(names).not.toContain(n);
		}
	});

	it('the mongosh form names no deny-listed collection', () => {
		const text = mongoshCommand();
		expect(text).toContain(`createRole(`);
		for (const n of PRD_NEVER) expect(text).not.toContain(`"collection": "${n}"`);
		expect(text).not.toMatch(/insert|update|remove|readWrite|dbAdmin/);
	});
});

describe('analysis login — the print script cannot touch a database', () => {
	const read = (name: string) =>
		readFileSync(fileURLToPath(new URL(`../../../../scripts/hub/${name}`, import.meta.url)), 'utf8');

	it('imports no driver, reads no env, makes no connection', () => {
		for (const file of ['atlas-analysis-role.mjs', 'analysis-collections.mjs']) {
			const code = read(file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
			expect(code).not.toMatch(/from\s+['"](mongodb|mongoose|dotenv|node:child_process|child_process|node:net|node:https?)['"]/);
			expect(code).not.toMatch(/process\.env|MongoClient|\.connect\(|fetch\(|require\(/);
		}
	});
});
