/** What the list tab bar needs to know about the viewer (hub PRD 24 R26). No database read. */
import { isListManager } from '$lib/server/list/http';
import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = ({ locals }) => ({ listManager: isListManager(locals.user) });
