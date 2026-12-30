// @ts-nocheck -- plain data module for a Node script, also imported by a unit test
/**
 * Which collections the read-only analysis login may read (hub PRD 11 §5.4, D5).
 *
 * Pure data, no imports, no database. Used by `atlas-analysis-role.mjs` (prints the
 * role) and by `src/lib/server/hub/analysis-collections.test.ts`, which fails when a
 * model's collection is in none of the three lists below — so a new collection is a
 * decision someone makes here, never something the login picks up by accident.
 *
 * To classify a new collection: add its name to exactly one of
 *   ALLOWED_GROUPS   the role grants read on it (analysis sessions can see every row)
 *   DENIED           never: identity, credentials, tokens, or sensitive to read at all
 *   NOT_GRANTED      not in the PRD's allowed list; left out until someone asks for it
 * When unsure, use NOT_GRANTED. Moving a name into ALLOWED_GROUPS changes what a
 * session can read in production and needs Jacob's say-so (PRD 11 open items 3, 4).
 */

export const DATABASE = 'bioscale';
export const ROLE_NAME = 'hubAnalysisRead';
export const USER_NAME = 'hub_analysis_ro';

/** Per-collection actions, and the one database-level action (PRD 11 §5.4). Nothing else. */
export const COLLECTION_ACTIONS = ['find', 'listIndexes', 'collStats'];
export const DATABASE_ACTIONS = ['listCollections'];

/** The allowed list, in the PRD's groups. */
export const ALLOWED_GROUPS = {
	'Devices and tests': [
		'spus', 'spu_builds', 'particle_devices', 'firmware_devices', 'device_events', 'device_logs',
		'device_crashes', 'device_findings', 'device_chunks', 'validation_runs', 'validation_sessions',
		'validation_groups', 'calibration_records', 'optical_test_cartridges', 'optical_blank_runs',
		'sweep_uploads', 'screen_soaks', 'test_results', 'sonic_microphones', 'sensor_configs'
	],
	'Cartridges and manufacturing': [
		'cartridge_records', 'cartridge_groups', 'lot_records', 'fill_lots', 'backing_lots', 'wax_batches',
		'wax_filling_runs', 'diluent_lots', 'diluent_fill_runs', 'reagent_batch_records', 'reagent_lots',
		'reagent_set_lots', 'reagent_inventory', 'reagent_catalog', 'laser_cut_batches', 'thermoseal_rolls',
		'production_runs', 'production_buckets', 'bucket_cycles', 'bucket_transactions', 'batches',
		'assembly_sessions', 'process_configurations', 'process_analytics_events', 'spc_signals',
		'spec_limits', 'inspection_results', 'failure_labels', 'manual_cartridge_removals'
	],
	'Research': [
		'experiments', 'samples', 'analytes', 'analysis_profiles', 'calibrated_analyses',
		'assay_definitions', 'protocol_definitions', 'protocol_executions', 'reagent_protocol_templates'
	],
	'Robots and vision': [
		'opentrons_robots', 'opentrons_run_records', 'opentrons_protocols', 'robot_arm_runs',
		'robot_arm_test_runs', 'robot_arm_unit_runs', 'robot_arm_verified_runs', 'robot_link_daily',
		'robot_link_samples', 'cv_inspections', 'cv_images', 'cv_projects', 'cv_samples'
	],
	'Inventory and equipment': [
		'part_definitions', 'bom_items', 'inventory_transactions', 'receiving_lots',
		'manufacturing_materials', 'manufacturing_material_transactions', 'consumables', 'equipment',
		'equipment_locations', 'temperature_readings', 'temperature_alerts', 'service_tickets',
		'service_records'
	],
	'Work tracking': [
		'kanban_tasks', 'kanban_memos', 'cleaning_areas', 'cleaning_schedules', 'cleaning_records',
		'routine_rosters', 'voice_memos', 'agent_sessions'
	]
};

/**
 * Never allowed (PRD 11 §5.4 deny-list): patient and customer identity, credentials and
 * tokens, and records whose reading is itself sensitive.
 */
export const DENIED = [
	'subjects', 'app_users', 'app_account_settings', 'app_account_blocks', 'customer_accounts',
	'consumer_invites', 'cartridge_ownership', 'customers', 'users', 'sessions', 'roles', 'invite_tokens',
	'integrations', 'bims_signing_keys', 'operator_badges', 'electronic_signatures', 'audit_log',
	'webhook_logs', 'notification_settings', 'ask_bims_conversation_logs', 'auth_attempts',
	'webauthn_challenges', 'hub_settings', 'bims_api_rate_limits', 'files', 'document_repository',
	'documents'
];

/** Deny-listed by name pattern (PRD: `ask_bims_*`, `floor_*`). */
export const DENIED_PATTERNS = [/^ask_bims_/, /^floor_/];

/**
 * Declared by a model but not in the PRD's allowed list: not granted. Includes
 * `shipping_lots` / `shipping_packages` (open item 4: excluded until Jacob confirms the
 * rows carry no personal address) and the voice memo capture / digest collections.
 */
export const NOT_GRANTED = [
	// ROG receiving sessions (ROG Test): not asked for yet.
	'part_specs', 'purchase_orders', 'rog_sessions', 'rog_test_lots', 'rog_test_part_specs',
	'rog_test_purchase_orders', 'rog_test_sessions', 'rog_test_suppliers', 'suppliers',
	// Phone notification devices (hub PRD 19): endpoints and keys that let a caller send to a phone.
	'push_subscriptions',
	// Phone Scanner relay: scans in transit, nothing to analyse.
	'phone_scan_events', 'phone_scan_listeners',
	'agent_messages', 'agent_queries', 'analytics_notes', 'approval_requests', 'arm_line_labware_offsets',
	'arm_line_labware_pins', 'arm_wax_fill_calibrations', 'arm_wax_fill_runs', 'arm_wax_fill_settings',
	'barcode_inventory', 'barcode_sheet_batches', 'bims_anomalies', 'capture_stations',
	'cause_effect_diagrams', 'custody', 'deck_calibration_edits', 'deck_versions',
	'device_assembly_material_pulls', 'device_assembly_wi_snapshots', 'device_assembly_work_instructions',
	'device_chunk_jobs', 'fmea_records', 'generated_barcodes', 'inspection_procedure_revisions',
	'kanban_canvas_layout', 'kanban_counters', 'kanban_people_board', 'kanban_policy',
	'kanban_standing_targets', 'kanban_templates', 'labware_definitions', 'manufacturing_settings',
	'opentrons_scanner_position_sets', 'opentrons_scanner_sweep_runs', 'ot2_bridge_commands',
	'ot2_direct_calls', 'ot2_move_syncs', 'planning_documents', 'robot_arm_archive_entries',
	'robot_arm_camera_presets', 'robot_arm_changes', 'robot_arm_chute_scans', 'robot_arm_datasets',
	'robot_arm_deleted_recordings', 'robot_arm_endpoints', 'robot_arm_home', 'robot_arm_motion',
	'robot_arm_move_sets', 'robot_arm_moves', 'robot_arm_pose_calibrations', 'robot_arm_poses',
	'robot_arm_recording_cleanups', 'robot_arm_sequences', 'robot_arm_sets', 'robot_arm_tag_calibrations',
	'robot_arm_tags', 'robot_deck_offsets', 'robot_labware_offsets', 'robot_software_versions',
	'routine_runs', 'routing_patterns', 'scanner_events', 'scanner_triggers', 'schema_metadata',
	'service_groups', 'shipping_lots', 'shipping_packages', 'spu_buckets', 'step_program_runners',
	'step_program_runs', 'step_programs', 'system_dependencies', 'tip_calibrator_fixtures',
	'tool_confirmations', 'voice_memo_captures', 'voice_memo_digests', 'work_instruction_images',
	'work_instructions', 'workflow_violations',
	// added 2026-12-29 by the hub list / maintenance packages; not reviewed for analysis use
	'list_rank_runs', 'pm_records', 'pm_schedules', 'newsletters',
	// added 2026-12-30 by hub PRD 17 (session notes and questions); not reviewed for analysis use
	'hub_session_notes',
	// added 2026-12-30 by hub PRD 18 (nightly synthesis); not reviewed for analysis use
	'daily_syntheses',
	// added 2026-12-30 by hub PRD 22 (goals); not reviewed for analysis use
	'goals'
];

export const ALLOWED = Object.values(ALLOWED_GROUPS).flat();

export const isDenied = (name) => DENIED.includes(name) || DENIED_PATTERNS.some((p) => p.test(name));

/** 'allowed' | 'denied' | 'not_granted' | 'unclassified' */
export function classify(name) {
	if (isDenied(name)) return 'denied';
	if (ALLOWED.includes(name)) return 'allowed';
	if (NOT_GRANTED.includes(name)) return 'not_granted';
	return 'unclassified';
}

/** Names that sit in more than one list, or allowed names that match the deny-list. */
export function findConflicts() {
	const out = [];
	const seen = new Map();
	for (const [list, names] of [['allowed', ALLOWED], ['denied', DENIED], ['not_granted', NOT_GRANTED]]) {
		for (const n of names) {
			if (seen.has(n)) out.push(`${n}: in ${seen.get(n)} and ${list}`);
			else seen.set(n, list);
		}
	}
	for (const n of [...ALLOWED, ...NOT_GRANTED]) {
		if (DENIED_PATTERNS.some((p) => p.test(n))) out.push(`${n}: matches a denied pattern`);
	}
	return out;
}

/** The role's privileges: read actions on each allowed collection, listCollections on the database. */
export function buildPrivileges() {
	const conflicts = findConflicts();
	if (conflicts.length) throw new Error(`Collection lists conflict: ${conflicts.join('; ')}`);
	const collections = [...ALLOWED].sort();
	const leaked = collections.filter(isDenied);
	if (leaked.length) throw new Error(`Deny-listed collection in the allowed list: ${leaked.join(', ')}`);
	return [
		...collections.map((collection) => ({
			resource: { db: DATABASE, collection },
			actions: [...COLLECTION_ACTIONS]
		})),
		{ resource: { db: DATABASE, collection: '' }, actions: [...DATABASE_ACTIONS] }
	];
}
