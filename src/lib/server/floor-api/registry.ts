/**
 * The floor write API's permissions by name (2026-12-11). Built once from
 * permissions/index.ts; a duplicate name, or a permission filed in another
 * group's file, fails at import time.
 */
import type { FloorPermission, PermissionGroup } from './define';
import { PERMISSIONS_BY_GROUP } from './permissions/index';

export function buildRegistry(groups: Readonly<Partial<Record<PermissionGroup, readonly FloorPermission[]>>>): ReadonlyMap<string, FloorPermission> {
	const map = new Map<string, FloorPermission>();
	for (const [group, list] of Object.entries(groups)) {
		for (const p of list ?? []) {
			if (p.group !== group) throw new Error(`floor-api: ${p.name} is filed under ${group}`);
			if (map.has(p.name)) throw new Error(`floor-api: permission ${p.name} defined twice`);
			map.set(p.name, p);
		}
	}
	return map;
}

const REGISTRY = buildRegistry(PERMISSIONS_BY_GROUP);

export function getPermission(name: string): FloorPermission | undefined {
	return REGISTRY.get(name);
}

export function permissionNames(): string[] {
	return [...REGISTRY.keys()].sort();
}
