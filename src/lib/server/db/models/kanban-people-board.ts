import mongoose, { Schema } from 'mongoose';

/**
 * KBV2 — the people board (Kanban v2). One shared document (`_id: 'default'`)
 * holding which users have a column and in what order. Presentation state,
 * like KanbanCanvasLayout: kept off the task documents. Adding/removing a
 * column never touches the user or their tasks.
 */
const kanbanPeopleBoardSchema = new Schema(
	{
		_id: { type: String, default: 'default' },
		columns: [
			{
				_id: false,
				userId: { type: String, required: true },
				username: String,
				addedBy: String,
				addedAt: Date
			}
		],
		updatedBy: String
	},
	{ timestamps: true }
);

export const KanbanPeopleBoard =
	mongoose.models.KanbanPeopleBoard ||
	mongoose.model('KanbanPeopleBoard', kanbanPeopleBoardSchema, 'kanban_people_board');
