/**
 * startStepRun writes armWaxFill.stepProgramRunId / armWaxFill.experimental with
 * strict: false (STEP-PROGRAM-1 §9.3); since 2026-12-11 the schema declares them,
 * so the Floor Write API's strict ('throw') update takes them too. These check, against the real model and with no
 * database, that the write keeps them and that a lean() query on them is not
 * stripped (strictQuery), so reads of those fields work.
 */
import { describe, it, expect } from 'vitest';
import mongoose from 'mongoose';
import { WaxFillingRun } from '$lib/server/db/models/wax-filling-run';

const M = WaxFillingRun as mongoose.Model<any>;

describe('WaxFillingRun step-program marks', () => {
	it('the strict:false update keeps both fields', () => {
		const q = M.updateOne({ _id: 'w1' }, { $set: { 'armWaxFill.stepProgramRunId': 'run1', 'armWaxFill.experimental': true } }, { strict: false });
		const cast = (q as any)._castUpdate((q as any)._update);
		expect(cast.$set).toMatchObject({ 'armWaxFill.stepProgramRunId': 'run1', 'armWaxFill.experimental': true });
	});

	it('a strict update keeps them now that the schema declares them (2026-12-11)', () => {
		const q = M.updateOne({ _id: 'w1' }, { $set: { 'armWaxFill.stepProgramRunId': 'run1', 'armWaxFill.experimental': true, 'armWaxFill.oneRunPerLoop': true } }, { strict: 'throw' });
		const cast = (q as any)._castUpdate((q as any)._update);
		expect(cast.$set).toMatchObject({ 'armWaxFill.stepProgramRunId': 'run1', 'armWaxFill.experimental': true, 'armWaxFill.oneRunPerLoop': true });
	});

	it('a lean() query on the fields keeps its filter', () => {
		const q = M.find({ 'armWaxFill.stepProgramRunId': 'run1', 'armWaxFill.experimental': true }).lean();
		const filter = q.cast(M);
		expect(filter).toEqual({ 'armWaxFill.stepProgramRunId': 'run1', 'armWaxFill.experimental': true });
		expect(q.mongooseOptions().lean).toBeTruthy();
	});

	it('a findOne projection on the fields is kept', () => {
		const q = M.findOne({ _id: 'w1' }).select('armWaxFill.stepProgramRunId armWaxFill.experimental').lean();
		expect(q.projection()).toEqual({ 'armWaxFill.stepProgramRunId': 1, 'armWaxFill.experimental': 1 });
	});
});
