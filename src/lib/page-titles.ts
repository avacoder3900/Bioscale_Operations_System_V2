/**
 * Browser-tab titles for every page, keyed by SvelteKit route id.
 *
 * Format: most specific part first, joined with " · " (e.g. "Run · Robot Arm · Cart Mfg"),
 * because a crowded tab strip only shows the first few words. Pages for one record add a
 * readable id: `id` returns the text that replaces `parts[at ?? 0]` (e.g. "Lot 1234").
 * When the id is missing the generic part stays, so a title never goes blank.
 *
 * The root +layout.svelte renders the <title>; pages do not set their own.
 * Routes not listed here get a title derived from their URL (see pageTitle).
 */

import { friendlyName } from '$lib/robot-arm/animation';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Data = Record<string, any>;
type Params = Record<string, string>;

type IdFn = (data: Data, params: Params) => string | number | null | undefined;

export interface TitleEntry {
	parts: string[];
	/** Replaces parts[at ?? 0]; or a map of part index → id, for pages that name two records. */
	id?: IdFn | Record<number, IdFn>;
	at?: number;
}

/** Prefix a bare number-like id with its noun ("Lot 1234"); leave missing ids missing. */
const tag = (noun: string, v: unknown) => (v == null || v === '' ? undefined : `${noun} ${v}`);
const cloneRobot: IdFn = (d, p) => d.robots?.find((r: Data) => r._id === p.robotId)?.name ?? d.robot?.name;
const mainFile: IdFn = (d) => d.protocol?.files?.find((f: Data) => f.role === 'main')?.name;

const CART = 'Cart Mfg';
const ARM = 'Robot Arm';
const VAL = 'Validation';
const OC = 'Opentron Clone';

export const PAGE_TITLES: Record<string, TitleEntry> = {
	// General
	'/': { parts: ['Dashboard'] },
	'/login': { parts: ['Log In'] },
	'/invite/accept': { parts: ['Accept Invite'] },
	'/capture': { parts: ['Capture'] },

	// Phone app (hub PRD 15)
	'/app/stock': { parts: ['Stock', 'BIMS'] },
	'/app/spu': { parts: ['SPU', 'BIMS'] },
	'/app/spu/[spuId]': { parts: ['SPU', 'BIMS'], id: (d) => d.spu?.udi },
	'/app/wi': { parts: ['WI', 'BIMS'] },
	'/app/wi/[sectionId]': { parts: ['WI', 'BIMS'], id: (d) => d.section?.label },
	'/app/tasks': { parts: ['Tasks', 'BIMS'] },
	'/app/agents': { parts: ['Agents', 'BIMS'] },
	'/app/receive': { parts: ['Receive', 'BIMS'] },
	'/app/notifications': { parts: ['Notifications', 'BIMS'] },
	'/app/scan': { parts: ['Scan', 'BIMS'] },
	'/app/review': { parts: ['Review', 'BIMS'] },

	// Kanban
	'/list': { parts: ['My List'] },
	'/list/holding': { parts: ['Loose Work', 'List'] },
	'/list/person/[userId]': { parts: ['Person', 'List'], id: (d) => d.person?.displayName ?? d.person?.username },
	'/list/team': { parts: ['Team', 'List'] },
	'/list/routine': { parts: ['Routine', 'List'] },
	'/list/sessions': { parts: ['Sessions', 'List'] },
	'/list/voice': { parts: ['Voice', 'List'] },
	'/list/archive': { parts: ['Archive', 'List'] },
	'/list/goals': { parts: ['Goals', 'List'] },
	'/list/goals/[id]': { parts: ['Goal', 'Goals', 'List'], id: (d) => d.goal?.number ?? d.goal?.title },
	'/list/growth': { parts: ['Growth', 'List'] },
	'/list/morning': { parts: ['Morning Review', 'List'] },
	'/list/newsletter': { parts: ['Newsletter', 'List'] },
	'/list/newsletter/[id]': { parts: ['Issue', 'Newsletter', 'List'] },
	'/list/person/[userId]/growth': { parts: ['Growth', 'Person', 'List'] },
	'/list/routine/stations': { parts: ['Stations', 'Routine', 'List'] },
	'/list/voice/meeting/[id]': { parts: ['Meeting', 'Voice', 'List'] },
	'/list/voice/checkin': { parts: ['End Of Day', 'Voice', 'List'] },
	'/list/voice/journal': { parts: ['Journal', 'Voice', 'List'] },
	'/list/plans': { parts: ['Plans', 'List'] },
	'/list/plans/[planId]': {
		parts: ['Plan', 'List'],
		id: (d) => d.plan?.title
	},
	'/list/item/[id]': {
		parts: ['Item', 'List'],
		id: (d) => d.detail?.item?.title
	},

	// SPU
	'/spu': { parts: ['SPU Inventory'] },
	'/spu/[spuId]': { parts: ['SPU', 'SPU Inventory'], id: (d) => d.spu?.udi },
	'/spu/[spuId]/diagnostics': {
		parts: ['Diagnostics', 'SPU'],
		id: (d) => d.spu?.udi,
		at: 1
	},
	'/spu/assembly-wi': { parts: ['Assembly WI', 'SPU'] },
	'/spu/assembly-wi/build': { parts: ['Build', 'Assembly WI', 'SPU'] },
	'/spu/assembly-wi/revisions': { parts: ['Revisions', 'Assembly WI', 'SPU'] },
	'/spu/cleaning': { parts: ['Cleaning Calendar'] },
	'/spu/heat-shield': { parts: ['Cut Heat Shields', 'SPU'] },
	'/spu/mfg/barcodes': { parts: ['SPU Barcodes'] },
	'/spu/mfg/servicing': { parts: ['SPU Servicing'] },
	'/spu/monitor': { parts: ['Monitor', 'SPU'] },
	'/spu/work-instruction': { parts: ['Work Instruction', 'SPU'] },
	'/spu/work-instruction/review/[versionId]': {
		parts: ['Review', 'WI', 'SPU'],
		id: (d) => (d.version?.version != null ? `WI v${d.version.version}` : undefined),
		at: 1
	},
	'/spu/work-instruction/view/[versionId]': {
		parts: ['View', 'WI', 'SPU'],
		id: (d) => (d.version?.version != null ? `${d.wiTitle ?? 'WI'} v${d.version.version}` : d.wiTitle),
		at: 1
	},
	'/assembly/[sessionId]': {
		parts: ['SPU Assembly', 'SPU'],
		id: (d) => d.spu?.udi,
		at: 1
	},
	'/assembly/complete': { parts: ['Assembly Complete', 'SPU'] },

	// SPU Validation
	'/validation': { parts: ['SPU Validation'] },
	'/validation/assay-run': { parts: ['Assay Run', VAL] },
	'/validation/assay-run/[groupId]': {
		parts: ['Group', 'Assay Run', VAL],
		id: (d) => (d.group?.name && d.group.name !== '(unnamed)' ? d.group.name : d.group?.spuUdi)
	},
	'/validation/assay-run/compare': { parts: ['Compare', 'Assay Run', VAL] },
	'/validation/bench': { parts: ['Bench', VAL] },
	'/validation/blank': { parts: ['Blank', VAL] },
	'/validation/magnetometer': { parts: ['Magnetometer', VAL] },
	'/validation/magnetometer/[sessionId]': {
		parts: ['Session', 'Magnetometer', VAL],
		id: (d) => d.session?.spuUdi ?? d.session?.barcode
	},
	'/validation/magnetometer/calibration': {
		parts: ['Calibration', 'Magnetometer', VAL]
	},
	'/validation/magnetometer/compare': {
		parts: ['Compare', 'Magnetometer', VAL]
	},
	'/validation/magnetometer/run': { parts: ['Run', 'Magnetometer', VAL] },
	'/validation/magnetometer/sweep': {
		parts: ['Sweep Profiles', 'Magnetometer', VAL]
	},
	'/validation/optical-confirmation': { parts: ['Optical Confirmation', VAL] },
	'/validation/optical-confirmation/[id]': {
		parts: ['Result', 'Optical Confirmation'],
		id: (d, p) => d.cartridge?._id ?? p.id
	},
	'/validation/optical-confirmation/analyze': {
		parts: ['Analyze', 'Optical Confirmation']
	},
	'/validation/optical-confirmation/groups': {
		parts: ['Groups', 'Optical Confirmation']
	},
	'/validation/optical-confirmation/groups/[groupId]': {
		parts: ['Group', 'Optical Confirmation'],
		id: (d) => d.group?.name
	},
	'/validation/optical-confirmation/groups/compare': {
		parts: ['Compare Groups', 'Optical Confirmation']
	},
	'/validation/runs': { parts: ['Runs', VAL] },
	'/validation/runs/[runId]': {
		parts: ['Run', VAL],
		id: (d) => d.run?.runNumber
	},
	'/validation/screen': { parts: ['Screen', VAL] },
	'/validation/screen/[sessionId]': {
		parts: ['Session', 'Screen', VAL],
		id: (d) => d.session?.spuUdi ?? d.session?.particleDeviceId
	},
	'/validation/screen/motion-stress': {
		parts: ['Motion Stress', 'Screen', VAL]
	},
	'/validation/sonic': { parts: ['Sonic', VAL] },
	'/validation/sonic/[sessionId]': {
		parts: ['Session', 'Sonic', VAL],
		id: (d) => (d.session?.spuUdi && d.session.spuUdi !== '?' ? d.session.spuUdi : undefined)
	},
	'/validation/sonic/compare': { parts: ['Compare', 'Sonic', VAL] },
	'/validation/thermocouple': { parts: ['Thermocouple', VAL] },
	'/validation/thermocouple/[sessionId]': {
		parts: ['Session', 'Thermocouple', VAL],
		id: (d) => d.session?.barcode
	},
	'/validation/thermocouple/run': { parts: ['Run', 'Thermocouple', VAL] },

	// Cart Mfg — main pages
	'/manufacturing/cart-mfg': { parts: [CART] },
	'/manufacturing/cart-mfg-dev': { parts: ['Cart Mfg (Dev)'] },
	'/manufacturing/cart-mfg/analysis': { parts: ['Analysis', CART] },
	'/manufacturing/cart-mfg/analysis/demo': {
		parts: ['Demo', 'Analysis', CART]
	},
	'/manufacturing/cart-mfg/analysis/spec-limits': {
		parts: ['Spec Limits', 'Analysis', CART]
	},
	'/manufacturing/cart-mfg/buckets': { parts: ['Buckets', CART] },
	'/manufacturing/cart-mfg/buckets/[bucketId]': {
		parts: ['Bucket', 'Buckets', CART],
		id: (d) => d.bucket?.nickname || d.bucket?.bucketId
	},
	'/manufacturing/cart-mfg/buckets/new': { parts: ['New Bucket', CART] },
	'/manufacturing/cart-mfg/buckets/override': {
		parts: ['Master Override', 'Buckets', CART]
	},
	'/manufacturing/cart-mfg/cut-thermoseal': { parts: ['Cut Thermoseal', CART] },
	'/manufacturing/cart-mfg/laser-cutting': { parts: ['Laser Cutting', CART] },
	'/manufacturing/cart-mfg/lots/[lotId]': {
		parts: ['Lot', CART],
		id: (d) => tag('Lot', d.lot?.outputLotNumber ?? d.lot?.bucketBarcode ?? d.lot?.lotId)
	},
	'/manufacturing/cart-mfg/pipeline': { parts: ['Pipeline', CART] },
	'/manufacturing/cart-mfg/post-mortem-inspect': {
		parts: ['Post-Mortem Inspect', CART]
	},
	'/manufacturing/cart-mfg/qa-qc': { parts: ['QA/QC', CART] },
	'/manufacturing/cart-mfg/quick-seal': { parts: ['Quick Seal', CART] },
	'/manufacturing/cart-mfg/quick-wax-fill': { parts: ['Quick Wax Fill', CART] },
	'/manufacturing/cart-mfg/reagent-inspect': {
		parts: ['Reagent Inspect', CART]
	},
	'/manufacturing/cart-mfg/scrap': { parts: ['Scrap', CART] },
	'/manufacturing/cart-mfg/state-change': { parts: ['State Change', CART] },
	'/manufacturing/cart-mfg/top-seal-cutting': {
		parts: ['Top Seal Cutting', CART]
	},
	'/manufacturing/cart-mfg/wax-creation': { parts: ['Wax Creation', CART] },
	'/manufacturing/cart-mfg/wax-inspect': { parts: ['Wax Inspect', CART] },
	'/manufacturing/cart-mfg/wax-reject': { parts: ['Wax Reject', CART] },
	'/manufacturing/cart-mfg/wi-02': { parts: ['WI-02', CART] },
	'/manufacturing/cart-mfg/wi-02/steps': { parts: ['Steps', 'WI-02', CART] },
	'/manufacturing/cart-mfg/wi-03': { parts: ['WI-03', CART] },
	'/manufacturing/cart-mfg/wi-03/steps': { parts: ['Steps', 'WI-03', CART] },

	// Cart Mfg — OT-2 robot filling
	'/manufacturing/cart-mfg/(robots)/robots': { parts: ['Robots', CART] },
	'/manufacturing/cart-mfg/(robots)/robots/history': {
		parts: ['History', 'Robots', CART]
	},
	'/manufacturing/cart-mfg/(robots)/wax-filling': {
		parts: ['Wax Filling', CART]
	},
	'/manufacturing/cart-mfg/(robots)/wax-filling/settings': {
		parts: ['Settings', 'Wax Filling', CART]
	},
	'/manufacturing/cart-mfg/(robots)/reagent-filling': {
		parts: ['Reagent Filling', CART]
	},
	'/manufacturing/cart-mfg/(robots)/reagent-filling/cooling-queue': {
		parts: ['Cooling Queue', 'Reagent Filling', CART]
	},
	'/manufacturing/cart-mfg/(robots)/reagent-filling/settings': {
		parts: ['Settings', 'Reagent Filling', CART]
	},
	'/manufacturing/cart-mfg/(robots)/reagent-filling/well-issues': {
		parts: ['Well Issues', 'Reagent Filling', CART]
	},
	'/manufacturing/cart-mfg/(robots)/diluent-filling': {
		parts: ['Diluent Filling', CART]
	},
	'/manufacturing/cart-mfg/deck-calibration': {
		parts: ['Deck Calibration', CART]
	},
	'/manufacturing/cart-mfg/deck-calibration/barcode-positions': {
		parts: ['Barcode Positions', 'Deck Calibration', CART]
	},
	'/manufacturing/cart-mfg/deck-calibration/scanner-positions/[setId]': {
		parts: ['Scanner Positions', 'Deck Calibration', CART],
		id: { 0: (d) => d.set?.title, 2: (d) => d.robot?.name }
	},
	'/manufacturing/cart-mfg/opentron-control/scanner-test': {
		parts: ['Scanner Test', 'Opentron Control', CART]
	},
	'/manufacturing/cart-mfg/opentron-control/sweeps': {
		parts: ['Sweeps', 'Opentron Control', CART]
	},

	// Cart Mfg — Robot Arm
	'/manufacturing/cart-mfg/robot-arm/run': { parts: ['Run', ARM, CART] },
	'/manufacturing/cart-mfg/robot-arm/teach': { parts: ['Teach', ARM, CART] },
	'/manufacturing/cart-mfg/robot-arm/teach/moveset/[id]': {
		parts: ['Move Set', 'Teach', ARM],
		id: (d) => (d.moveSet?.name ? friendlyName(d.moveSet.name) : undefined)
	},
	'/manufacturing/cart-mfg/robot-arm/teach/sequence/[id]': {
		parts: ['Sequence', 'Teach', ARM],
		id: (d) => (d.sequence?.name ? friendlyName(d.sequence.name) : undefined)
	},
	'/manufacturing/cart-mfg/robot-arm/calibrate/stage': {
		parts: ['Stage (OT-2)', 'Calibrate', ARM]
	},
	'/manufacturing/cart-mfg/robot-arm/calibrate/arm': {
		parts: ['Camera Check', 'Calibrate', ARM]
	},
	'/manufacturing/cart-mfg/robot-arm/calibrate/home': {
		parts: ['Home', 'Calibrate', ARM]
	},
	'/manufacturing/cart-mfg/robot-arm/calibrate/tip-rack': {
		parts: ['Tip Rack', 'Calibrate', ARM]
	},
	'/manufacturing/cart-mfg/robot-arm/calibrate/tube-rack': {
		parts: ['Tube Rack', 'Calibrate', ARM]
	},
	'/manufacturing/cart-mfg/robot-arm/history': {
		parts: ['History', ARM, CART]
	},
	// No run id here — decided 2026-12-14.
	'/manufacturing/cart-mfg/robot-arm/history/[id]': {
		parts: ['Run Record', 'History', ARM]
	},
	'/manufacturing/cart-mfg/robot-arm/maintenance': {
		parts: ['Maintenance', ARM, CART]
	},
	'/manufacturing/cart-mfg/robot-arm/maintenance/changes': {
		parts: ['Changes', 'Maintenance', ARM]
	},
	'/manufacturing/cart-mfg/robot-arm/maintenance/cleanup': {
		parts: ['Cleanup', 'Maintenance', ARM]
	},
	'/manufacturing/cart-mfg/robot-arm/maintenance/cleanup/[id]': {
		parts: ['Cleanup Detail', 'Maintenance', ARM],
		id: (d) => d.cleanup?.title
	},
	'/manufacturing/cart-mfg/robot-arm/maintenance/cleanup/overlay': {
		parts: ['Cleanup Overlay', 'Maintenance', ARM]
	},
	'/manufacturing/cart-mfg/robot-arm/maintenance/control': {
		parts: ['Control', 'Maintenance', ARM]
	},
	'/manufacturing/cart-mfg/robot-arm/maintenance/jog': {
		parts: ['Jog', 'Maintenance', ARM]
	},
	'/manufacturing/cart-mfg/robot-arm/maintenance/moves': {
		parts: ['Moves', 'Maintenance', ARM]
	},
	'/manufacturing/cart-mfg/robot-arm/maintenance/sync-zero': {
		parts: ['Sync Zero', 'Maintenance', ARM]
	},
	'/manufacturing/cart-mfg/robot-arm/maintenance/tests': {
		parts: ['Tests', 'Maintenance', ARM]
	},

	// Other manufacturing
	'/manufacturing/consumables': { parts: ['Consumables', 'Manufacturing'] },
	'/manufacturing/inventory': { parts: ['Inventory', 'Manufacturing'] },
	'/manufacturing/print-barcodes': { parts: ['Print Barcodes'] },
	'/manufacturing/print-barcodes/zebra': { parts: ['Print Barcodes (Zebra)'] },
	'/manufacturing/reagent-lots': { parts: ['Reagent Lots'] },
	'/manufacturing/reagent-lots/[lotId]': {
		parts: ['Reagent Lot', 'Reagent Lots'],
		id: (d) => d.lot?.lotBarcode
	},
	'/manufacturing/reagent-lots/compare': { parts: ['Compare', 'Reagent Lots'] },
	'/manufacturing/reagent-lots/new': { parts: ['New', 'Reagent Lots'] },
	'/shipping': { parts: ['Shipping'] },
	'/batches': { parts: ['Batches'] },
	'/batches/[batchId]': {
		parts: ['Batch', 'Batches'],
		id: (d) => d.batch?.batchNumber
	},

	// Computer Vision
	'/cv/forensic-capture': { parts: ['Forensic Capture', 'CV'] },
	'/cv/induct': { parts: ['Induct', 'CV'] },
	'/cv/label': { parts: ['Label', 'CV'] },
	'/cv/projects': { parts: ['Projects', 'CV'] },
	'/cv/projects/[id]': { parts: ['Project', 'CV'], id: (d) => d.project?.name },
	'/cv/stations': { parts: ['Stations', 'CV'] },
	'/cv/stations/[id]': { parts: ['Station', 'CV'], id: (d) => d.station?.name },
	'/cv/stream': { parts: ['Stream', 'CV'] },

	// Opentrons
	'/opentrons': { parts: ['Opentrons'] },
	'/opentrons/connectivity': { parts: ['Connectivity', 'Opentrons'] },
	'/opentrons/devices': { parts: ['Devices', 'Opentrons'] },
	'/opentrons/devices/[robotId]': {
		parts: ['Robot', 'Opentrons'],
		id: (d) => d.robot?.name
	},
	'/opentrons/devices/[robotId]/edit': {
		parts: ['Edit', 'Robot', 'Opentrons'],
		id: (d) => d.robot?.name,
		at: 1
	},
	'/opentrons/labware': { parts: ['Labware', 'Opentrons'] },
	'/opentrons/protocols/[robotId]/[protocolId]': {
		parts: ['Protocol', 'Robot', 'Opentrons'],
		id: {
			0: (d) => d.protocol?.metadata?.protocolName ?? d.dbRecord?.protocolName,
			1: (d) => d.robotName
		}
	},
	'/opentrons/runs/[runId]': {
		parts: ['Run', 'Robot', 'Opentrons'],
		id: {
			0: (d, p) => tag('Run', p.runId?.slice(0, 8)),
			1: (d) => d.robotName
		}
	},
	'/opentrons/runs/new': { parts: ['New Run', 'Opentrons'] },

	// Opentron Clone — every page under [robotId] names the robot
	'/opentrons-clone': { parts: [OC] },
	'/opentrons-clone/operator-login': { parts: ['Operator Login', OC] },
	'/opentrons-clone/[robotId]': { parts: ['Robot', OC], id: cloneRobot },
	'/opentrons-clone/[robotId]/data-files': {
		parts: ['Data Files', 'Robot', OC],
		id: cloneRobot,
		at: 1
	},
	'/opentrons-clone/[robotId]/labware': {
		parts: ['Labware', 'Robot', OC],
		id: cloneRobot,
		at: 1
	},
	'/opentrons-clone/[robotId]/protocols': {
		parts: ['Protocols', 'Robot', OC],
		id: cloneRobot,
		at: 1
	},
	'/opentrons-clone/[robotId]/protocols/[protocolId]': {
		parts: ['Protocol', 'Robot', OC],
		id: { 0: mainFile, 1: cloneRobot }
	},
	'/opentrons-clone/[robotId]/protocols/[protocolId]/lpc': {
		parts: ['Labware Offsets', 'Protocol', 'Robot'],
		id: { 1: mainFile, 2: cloneRobot }
	},
	'/opentrons-clone/[robotId]/runs': {
		parts: ['Runs', 'Robot', OC],
		id: cloneRobot,
		at: 1
	},
	'/opentrons-clone/[robotId]/runs/[runId]': {
		parts: ['Run', 'Robot', OC],
		id: {
			0: (d, p) => tag('Run', (d.runId ?? p.runId)?.slice(0, 8)),
			1: cloneRobot
		}
	},
	'/opentrons-clone/[robotId]/settings': {
		parts: ['Settings', 'Robot', OC],
		id: cloneRobot,
		at: 1
	},

	// Cartridges
	'/cartridge-dashboard': { parts: ['Cart Dashboard'] },
	'/cartridge-admin': { parts: ['Cart Admin'] },
	'/cartridge-admin/dhr': { parts: ['DHR', 'Cart Admin'] },
	'/cartridge-admin/dhr/[cartridgeId]': {
		parts: ['DHR', 'Cartridge', 'Cart Admin'],
		id: (d, p) => d.cartridge?.cartridgeId ?? p.cartridgeId,
		at: 1
	},
	'/cartridge-admin/failures': { parts: ['Failures', 'Cart Admin'] },
	'/cartridge-admin/filled': { parts: ['Filled', 'Cart Admin'] },
	'/cartridge-admin/ownership': { parts: ['Ownership', 'Cart Admin'] },
	'/cartridge-admin/release': { parts: ['Release', 'Cart Admin'] },
	'/cartridge-admin/sku-management': {
		parts: ['SKU Management', 'Cart Admin']
	},
	'/cartridge-admin/statistics': { parts: ['Statistics', 'Cart Admin'] },
	'/cartridge-admin/storage': { parts: ['Storage', 'Cart Admin'] },
	'/assays': { parts: ['Assays'] },
	'/assays/[assayId]': { parts: ['Assay', 'Assays'], id: (d) => d.assay?.name },
	'/assays/[assayId]/assign': {
		parts: ['Assign', 'Assay', 'Assays'],
		id: (d) => d.assay?.name,
		at: 1
	},
	'/assays/[assayId]/edit': {
		parts: ['Edit', 'Assay', 'Assays'],
		id: (d) => d.assay?.name,
		at: 1
	},
	'/assays/import': { parts: ['Import', 'Assays'] },
	'/assays/new': { parts: ['New', 'Assays'] },
	'/test-results': { parts: ['Test Results'] },
	'/test-results/[resultId]': {
		parts: ['Test Result', 'Test Results'],
		id: (d) => d.result?.cartridgeUuid
	},

	// Inventory & supply
	'/parts': { parts: ['Parts'] },
	'/parts/[partId]': {
		parts: ['Part', 'Parts'],
		id: (d) => d.item?.partNumber
	},
	'/parts/accession': { parts: ['ROG'] },
	'/parts/accession/[lotId]': {
		parts: ['Lot', 'ROG'],
		id: (d) => tag('Lot', d.lot?.lotNumber || d.lot?.lotId)
	},
	'/parts/accession/replicate-print': { parts: ['Replicate Print', 'ROG'] },
	'/parts/accession/sessions/[[mode=rogtest]]': { parts: ['Sessions', 'ROG Test'] },
	'/parts/accession/sessions/[[mode=rogtest]]/session/[sessionId]': { parts: ['Session', 'ROG Test'] },
	'/parts/accession/sessions/[[mode=rogtest]]/po/[poId]': { parts: ['PO', 'ROG Test'] },
	'/parts/withdraw': { parts: ['Withdraw', 'Parts'] },
	'/bom': { parts: ['BOM'] },
	'/bom/[bomId]': { parts: ['BOM Item', 'BOM'], id: (d) => d.item?.partNumber },
	'/bom/folders': { parts: ['Folders', 'BOM'] },
	'/bom/settings': { parts: ['Settings', 'BOM'] },
	'/bom/settings/mapping': { parts: ['Mapping', 'Settings', 'BOM'] },
	'/inventory/fridge-storage': { parts: ['Fridge Storage'] },
	'/inventory/transactions': { parts: ['Transactions'] },
	'/_receiving': { parts: ['Receiving'] },
	'/_receiving/[lotId]': {
		parts: ['Lot', 'Receiving'],
		id: (d) => tag('Lot', d.lot?.lotNumber ?? d.lot?.lotId)
	},
	'/_receiving/new': { parts: ['New', 'Receiving'] },
	'/customers': { parts: ['Customers'] },
	'/customers/[id]': {
		parts: ['Customer', 'Customers'],
		id: (d) => d.customer?.name
	},

	// Equipment & devices
	'/equipment/activity': { parts: ['Equipment'] },
	'/equipment/decks-trays': { parts: ['Decks & Trays', 'Equipment'] },
	'/equipment/decks-trays/deck': {
		parts: ['Deck', 'Decks & Trays', 'Equipment']
	},
	'/equipment/decks-trays/tray': {
		parts: ['Tray', 'Decks & Trays', 'Equipment']
	},
	'/equipment/detail': { parts: ['Detail', 'Equipment'] },
	'/equipment/fridges-ovens': { parts: ['Fridges & Ovens', 'Equipment'] },
	'/equipment/location/[locationId]': {
		parts: ['Location', 'Equipment'],
		id: (d) => d.location?.name
	},
	'/equipment/robots': { parts: ['Robots', 'Equipment'] },
	'/equipment/temperature-probes': {
		parts: ['Temperature Probes', 'Equipment']
	},
	'/equipment/temperature-probes/settings': {
		parts: ['Settings', 'Temperature Probes', 'Equipment']
	},
	'/devices': { parts: ['Devices'] },
	'/devices/[deviceId]': {
		parts: ['Device', 'Devices'],
		id: (d) => d.device?.deviceId
	},
	'/particle/settings': { parts: ['Particle Settings'] },

	// Documents
	'/documents': { parts: ['Documents'] },
	'/documents/[id]': {
		parts: ['Document', 'Documents'],
		id: (d) => d.document?.documentNumber
	},
	'/documents/[id]/approve': {
		parts: ['Approve', 'Document', 'Documents'],
		id: (d) => d.document?.documentNumber,
		at: 1
	},
	'/documents/[id]/revise': {
		parts: ['Revise', 'Document', 'Documents'],
		id: (d) => d.document?.documentNumber,
		at: 1
	},
	'/documents/[id]/train': {
		parts: ['Training', 'Document', 'Documents'],
		id: (d) => d.document?.documentNumber,
		at: 1
	},
	'/documents/approvals': { parts: ['Approvals', 'Documents'] },
	'/documents/box': { parts: ['Box', 'Documents'] },
	'/documents/build-logs': { parts: ['Build Logs', 'Documents'] },
	'/documents/instructions': { parts: ['Work Instructions'] },
	'/documents/instructions/[id]': {
		parts: ['Work Instruction', 'Work Instructions'],
		id: (d) => d.workInstruction?.documentNumber
	},
	'/documents/instructions/[id]/fields': {
		parts: ['Fields', 'Work Instruction'],
		id: (d) => d.workInstruction?.documentNumber ?? d.instruction?.title,
		at: 1
	},
	'/documents/instructions/[id]/run/[runId]': {
		parts: ['Run', 'Work Instruction'],
		id: {
			0: (d) => tag('Run', d.run?.runNumber),
			1: (d) => d.workInstructionTitle
		}
	},
	'/documents/new': { parts: ['New', 'Documents'] },
	'/documents/repository': { parts: ['Repository', 'Documents'] },
	'/documents/training': { parts: ['Training', 'Documents'] },
	'/documents/upload': { parts: ['Upload', 'Documents'] },

	// Admin
	'/admin/agent-activity': { parts: ['Agent Activity', 'Admin'] },
	'/admin/ask-bims': { parts: ['Ask BIMS', 'Admin'] },
	'/admin/ask-bims/calibration': { parts: ['Calibration', 'Ask BIMS'] },
	'/admin/ask-bims/cost': { parts: ['Cost', 'Ask BIMS'] },
	'/admin/ask-bims/feedback': { parts: ['Feedback', 'Ask BIMS'] },
	'/admin/badges': { parts: ['Badges', 'Admin'] },
	'/admin/badges/[badgeId]/print': {
		parts: ['Print Badge', 'Admin'],
		id: (d) => d.badge?.displayName,
		at: 1
	},
	'/admin/badges/print': { parts: ['Print Badges', 'Admin'] },
	'/admin/device-crashes': { parts: ['Device Crashes', 'Admin'] },
	'/admin/invites': { parts: ['Invites', 'Admin'] },
	'/admin/notifications': { parts: ['Notifications', 'Admin'] },
	'/admin/roles': { parts: ['Roles', 'Admin'] },
	'/admin/users': { parts: ['Users', 'Admin'] },
	'/account': { parts: ['Account'] },
	'/app-accounts': { parts: ['App Accounts'] },
	'/app-accounts/[accountId]': {
		parts: ['App Account', 'App Accounts'],
		id: (d) => d.account?.name ?? d.account?.email
	}
};

export const TITLE_SEPARATOR = ' · ';
export const DEFAULT_TITLE = 'BIMS';

const titleCase = (s: string) =>
	s
		.split(/[-_]/)
		.filter(Boolean)
		.map((w) => w.charAt(0).toUpperCase() + w.slice(1))
		.join(' ');

/** Title for a route not in PAGE_TITLES: its last three static URL segments, most specific first. */
export function fallbackParts(routeId: string): string[] {
	const segs = routeId
		.split('/')
		.filter((s) => s && !s.startsWith('(') && !s.startsWith('[') && !s.startsWith('_'))
		.map(titleCase)
		.filter(Boolean);
	return segs.reverse().slice(0, 3);
}

export function pageTitle(routeId: string | null | undefined, data: Data = {}, params: Params = {}): string {
	if (!routeId) return DEFAULT_TITLE;
	const entry = PAGE_TITLES[routeId];
	const parts = entry ? [...entry.parts] : fallbackParts(routeId);
	if (entry?.id) {
		const fns: [number, IdFn][] =
			typeof entry.id === 'function'
				? [[entry.at ?? 0, entry.id]]
				: Object.entries(entry.id).map(([i, fn]) => [Number(i), fn]);
		for (const [i, fn] of fns) {
			let id: unknown;
			try {
				id = fn(data ?? {}, params ?? {});
			} catch {
				id = undefined;
			}
			const text = id == null ? '' : String(id).trim();
			if (text) parts[i] = text;
		}
	}
	return parts.length ? parts.join(TITLE_SEPARATOR) : DEFAULT_TITLE;
}
