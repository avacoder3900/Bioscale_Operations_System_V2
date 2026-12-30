#!/usr/bin/env node
// @ts-nocheck -- plain Node script, also imported by a unit test
/**
 * Prints the definition of the read-only analysis role (hub PRD 11 §5.4, R14).
 *
 *   node scripts/hub/atlas-analysis-role.mjs            # everything, for a person to read
 *   node scripts/hub/atlas-analysis-role.mjs --json     # Atlas custom-role JSON only
 *   node scripts/hub/atlas-analysis-role.mjs --mongosh  # createRole command only
 *   node scripts/hub/atlas-analysis-role.mjs --list     # one line per collection: allowed / denied / not granted
 *
 * PRINTS ONLY. It imports no database driver, reads no .env file and no environment
 * variable, and opens no connection. A person (Jacob or Alejandro) creates the role and
 * the user in Atlas → Database Access; the resulting connection string goes only into
 * ~/hub/keys/analysis.env as MONGODB_URI_RO.
 *
 * The collection lists live in ./analysis-collections.mjs. A unit test
 * (src/lib/server/hub/analysis-collections.test.ts) fails when a model's collection is
 * in none of them.
 */
import {
	ALLOWED,
	ALLOWED_GROUPS,
	COLLECTION_ACTIONS,
	DATABASE,
	DATABASE_ACTIONS,
	DENIED,
	DENIED_PATTERNS,
	NOT_GRANTED,
	ROLE_NAME,
	USER_NAME,
	buildPrivileges
} from './analysis-collections.mjs';

/** mongosh action name → Atlas custom-role action name. */
const ATLAS_ACTION = {
	find: 'FIND',
	listIndexes: 'LIST_INDEXES',
	collStats: 'COLL_STATS',
	listCollections: 'LIST_COLLECTIONS'
};

/** Atlas custom database role (Atlas Admin API `customDBRoles/roles` body; also `atlas customDbRoles create --file`). */
export function atlasRole() {
	const privileges = buildPrivileges();
	const collections = privileges.filter((p) => p.resource.collection !== '').map((p) => p.resource.collection);
	return {
		roleName: ROLE_NAME,
		inheritedRoles: [],
		actions: [
			...COLLECTION_ACTIONS.map((a) => ({
				action: ATLAS_ACTION[a],
				resources: collections.map((collection) => ({ db: DATABASE, collection }))
			})),
			...DATABASE_ACTIONS.map((a) => ({ action: ATLAS_ACTION[a], resources: [{ db: DATABASE, collection: '' }] }))
		]
	};
}

/** The same role as a mongosh command (self-managed MongoDB; Atlas itself needs the form above). */
export function mongoshCommand() {
	const privileges = buildPrivileges();
	return [
		`// Role ${ROLE_NAME}: read-only on ${privileges.length - 1} collections of "${DATABASE}". Not for Atlas — use the Atlas form.`,
		`db.getSiblingDB('admin').createRole(${JSON.stringify({ role: ROLE_NAME, privileges, roles: [] }, null, 2)});`,
		`// Then a user that holds only this role (type the password when asked; never put it in a file in a repo):`,
		`db.getSiblingDB('admin').createUser({ user: '${USER_NAME}', pwd: passwordPrompt(), roles: [{ role: '${ROLE_NAME}', db: 'admin' }] });`
	].join('\n');
}

function listing() {
	const rows = [
		...ALLOWED.map((n) => [n, 'allowed']),
		...DENIED.map((n) => [n, 'denied']),
		...NOT_GRANTED.map((n) => [n, 'not granted'])
	].sort((a, b) => a[0].localeCompare(b[0]));
	return rows.map(([n, c]) => `${n.padEnd(40)} ${c}`).join('\n');
}

function main(argv) {
	const out = (s = '') => process.stdout.write(s + '\n');
	if (argv.includes('--json')) return out(JSON.stringify(atlasRole(), null, 2));
	if (argv.includes('--mongosh')) return out(mongoshCommand());
	if (argv.includes('--list')) return out(listing());

	out(`Read-only analysis login for database "${DATABASE}" (hub PRD 11 section 5.4)`);
	out('This script only prints. Nothing has been created or changed anywhere.');
	out();
	out(`Role:  ${ROLE_NAME}`);
	out(`User:  ${USER_NAME} (holds only this role; limit its network access to the lab's public IP address)`);
	out(`Grants on each allowed collection: ${COLLECTION_ACTIONS.join(', ')}`);
	out(`Grants on the database:            ${DATABASE_ACTIONS.join(', ')}`);
	out('Grants nothing else: no insert, update, remove, no other database.');
	out();
	out(`Allowed collections (${ALLOWED.length}):`);
	for (const [group, names] of Object.entries(ALLOWED_GROUPS)) {
		out(`  ${group} (${names.length})`);
		out(`    ${names.join(', ')}`);
	}
	out();
	out(`Never allowed (${DENIED.length} names, plus ${DENIED_PATTERNS.map(String).join(' and ')}):`);
	out(`  ${DENIED.join(', ')}`);
	out();
	out(`Not granted, because the PRD's allowed list does not name them (${NOT_GRANTED.length}): see --list`);
	out();
	out('--- Atlas custom role (Atlas: Database Access > Custom Roles, or `atlas customDbRoles create --file role.json`) ---');
	out(JSON.stringify(atlasRole(), null, 2));
	out();
	out('--- Equivalent mongosh command (self-managed MongoDB only; Atlas does not accept createRole) ---');
	out(mongoshCommand());
	out();
	out('After a person creates the role and user: put the connection string in ~/hub/keys/analysis.env');
	out('as MONGODB_URI_RO (mode 600), then run ~/hub/bin/check-analysis-login.mjs (PRD 11 R15).');
	out('Check the action names against the Atlas screen before saving; this output was not tested against Atlas.');
}

import { fileURLToPath } from 'node:url';
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2));
