<script lang="ts">
	// "Now 5 Of 6 · Working On 2 Of 3 · Owns 10": a person's load against the soft caps (hub PRD 24 R21, PRD 23 R22).
	// Over the cap shows in the warning colour. Owning a goal is not working on it, so owned goals have no cap.
	import { overCap, WARN_STYLE, type GoalCaps } from './goals-client';

	let { now, goals, owns, caps }: { now: number; /** Now goals with a task of theirs on their list. */ goals: number; /** Open goals they own; left out where it is not known. */ owns?: number; caps: GoalCaps } = $props();
</script>

<span class="inline-flex flex-wrap gap-x-2" data-load-line>
	<span class="whitespace-nowrap" style={overCap(now, caps.now) ? WARN_STYLE : ''} data-load="now">Now {now} Of {caps.now}</span>
	<span class="whitespace-nowrap" style={overCap(goals, caps.activeGoals) ? WARN_STYLE : ''} data-load="goals">Working On {goals} Of {caps.activeGoals}</span>
	{#if owns !== undefined}<span class="whitespace-nowrap" data-load="owns">Owns {owns}</span>{/if}
</span>
