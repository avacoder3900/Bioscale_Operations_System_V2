import mongoose, { Schema } from 'mongoose';

/**
 * Robot arm — the one shared Home (2026-12-04).
 *
 * A single document (_id 'home'): the encoder steps of servos 1–5 that
 * Return Home drives to, edited on Calibrate → Home. Before this, Home was
 * the encoder reading stored on each camera's AprilTag calibration, so it
 * could only change by recalibrating, and each camera could hold its own.
 * Until the first Save, the most recent active calibration's steps stand in
 * (robot-arm-home.getHome).
 *
 * The gripper (servo 6) is not part of Home: Return Home opens the mouth
 * first and closes the claw to its stop last.
 */
const operatorRef = new Schema({ _id: { type: String }, username: { type: String } }, { _id: false });

const robotArmHomeSchema = new Schema(
	{
		_id: { type: String, required: true },
		/** Encoder steps, servo ids 1..5 at index 0..4. */
		positions: { type: [Number], required: true },
		updatedBy: { type: operatorRef, default: null }
	},
	{ timestamps: true }
);

export const RobotArmHome = mongoose.models.RobotArmHome || mongoose.model('RobotArmHome', robotArmHomeSchema, 'robot_arm_home');
