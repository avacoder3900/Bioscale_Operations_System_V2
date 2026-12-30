<script lang="ts">
	// "Now 5 Of 6 · Goals 2 Of 3": a person's load against the soft caps (hub PRD 24 R21). Over the cap shows in the warning colour.
	import { overCap, WARN_STYLE, type GoalCaps } from './goals-client';

	let { now, goals, caps }: { now: number; goals: number; caps: GoalCaps } = $props();
</script>

<span class="inline-flex flex-wrap gap-x-2" data-load-line>
	<span class="whitespace-nowrap" style={overCap(now, caps.now) ? WARN_STYLE : ''} data-load="now">Now {now} Of {caps.now}</span>
	<span class="whitespace-nowrap" style={overCap(goals, caps.activeGoals) ? WARN_STYLE : ''} data-load="goals">Goals {goals} Of {caps.activeGoals}</span>
</span>
