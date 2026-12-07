/**
 * Text sizes for the Robot Arm Teach and Calibrate tabs and the Status rail (2026-11-24).
 *
 * One set per bubble, like RUN_TEXT on the Run tab. Each entry becomes the CSS variable
 * --<page>-<bubble>-<name>, set on the Robot Arm layout, and only that text uses it.
 * Change a size here. The comment beside each size lists every piece of text it sizes, so
 * searching this file for a word on the page finds its size.
 *
 * ‹name› is a value the page fills in (a pose name, a number, an error message).
 * "A / B" is one spot that shows A or B. "(box)" is the grey hint inside an empty box.
 */
export const ARM_TEXT = {
	// ── Status rail (every Robot Arm tab) ──
	'status': {
		'arm': {
			'heading': '16px', // ARM STATUS
			'text': '16px', // ONLINE / NEEDS ATTENTION / UNREACHABLE, Cannot Reach Robot Arm, ‹preflightError›,
			//   Last Connected ‹lastConnected›, ⚠ ‹diagnosis›, Hide, Arm Reachable, v‹version›,
			//   Connection Details · ‹service› · Last Connected ‹lastConnected›, ‹baseUrl›, ‹label›,
			//   ✓ / ✗ ‹configured›, Detected Boards, ‹port› · ‹serial_number› · ‹expected_role›, ⚠ ‹now›,
			//   ‹closeError›, Closing… / Close
			'badge-small': '12px', // DRY RUN
			'button': '16px', // Refreshing… / Refresh, Show / Hide, Show Warning
			'badge': '13px', // ‹temp_c› °C / Pi ‹t› · ‹flags› / Pi ‹t› · Critical / Pi ‹t› · Hot / Pi ‹t›,
			//   Wi-Fi ? / No Wi-Fi / · ‹signal_pct›% / Wi-Fi ‹ssid›‹sig›, Servos, ‹id›: ‹temperature›, °C,
			//   Servos: Paused · Arm Moving / Servos: No Answer · Arm Power Or Follower USB / Servos: Follower Not Connected / Servos: Bus Read Failed / Servos: Unavailable
			'text-small': '13px' // Home, Stop Returning, Return To Home,
			//   Closing Claw… / Returning Home: attempt ‹attempt› · ‹startedAt› s of ‹HOME_LOOP_MS› s‹Stopping› / ‹error› (attempt ‹attempt›) / Finished after ‹attempt› attempt(s): ‹outcome›.,
			//   Claw closed. / Claw NOT confirmed closed‹clawError›,
			//   FROZEN — return the arm to home by hand. ‹message›, ‹message›, Stop, Stopping… / Stop Arm, ‹text›,
			//   Torque ON / OFF / MIXED, Torque Went Off, On, Off, Refresh, ‹note›
		},
		'camera': {
			'heading': '16px', // Arm Camera
			'button': '16px', // Show / Hide
			'text-large': '16px', // Arm Unreachable, Could not list cameras: ‹camerasError›, No Cameras Configured, Paused,
			//   Paused In Background, Connecting…, ‹name›, ‹selected›, ‹option› fps, ‹device›|‹kind›, Fit, Full Res,
			//   ‹deg›°, Resume / Pause, Save, Full
			'text': '13px', // Reconnecting… ‹failures› failed frames, No new frame for ‹now›s, Paused / Paused In Background,
			//   No Colour Camera Found, Camera worker stopped: ‹error›, Camera Idle (‹device›),
			//   ‹actual_size›x‹actual_size› / ‹width›x‹height›,
			//   direct from the Pi (Tailscale / Cloudflare tunnel / public) · ‹measuredFps› fps of max ‹directFps›,
			//   ‹frameCount› frames via BIMS, ‹measuredFps› fps, requested ‹fps› fps q‹quality›
			'message': '13px' // ‹error›
		}
	},
	// ── Teach ── top to bottom as on the page
	'teach': {
		// Top of the page
		'header': {
			'title': '16px', // Teach
			'arm-chip': '12px', // Arm Unreachable, Following Control Arm, ‹session› Running
			'message': '14px', // Servo ‹tooHot› at or above ‹SERVO_TEMP_STOP_C› °C. Motion refused until it cools., ‹libraryError›,
			//   ‹error›, ‹warning›, ‹success›
		},
		// Verified Run card (shows while a verified run plays or after it)
		'verified-run': {
			'title': '14px', // Verified Run: ‹name›
			'status-chip': '11px', // RUNNING / PASSED / FAILED / STOPPED / ERROR
			'summary': '12px', // ‹passedSteps› / ‹verifiedSteps› checks passed · camera ‹cameraName›
			'button': '14px', // Stop
			'close-button': '12px', // Close
			'message': '12px', // ‹error›, Stopped at step ‹step›: ‹message› Arm holding (torque on).
			'detail': '12px', // ‹stopNote›,
			//   to "‹name›" / steps ‹from›–‹to› / Starting the move ‹label›… / Moving ‹label› · ‹elapsedS› / ‹durationS› s / Checking "‹name›"…,
			//   All Checks Passed, ‹glyph› # ‹name›, ‹positionMm› mm / ‹angleDeg›° / ‹steps› st,
			//   Landed · encoders within ‹residualMax› step(s)‹ok› / ‹message›, ‹warnings›
			'camera-note': '11px' // Camera at step ‹step› · check took ‹elapsedMs› s
		},
		// Playing bar (shows while the arm plays a pose, move set or sequence)
		'play-status': {
			'title': '14px', // Starting / ‹title›: In Progress / ‹title›: Complete / ‹title›: Stopped / ‹title›: Not Confirmed / Error
			'time': '12px', // ‹elapsedS› / ‹durationS› s (lead-in ‹leadInS› s first)
			'button': '14px', // Stop
			'detail': '12px' // ‹detail›, ‹settled›, ‹warnings›
		},
		// Pose Editor card
		'pose-editor': {
			'title': '14px', // ‹name› / Pose Editor
			'status-chip': '10px', // LIVE, EDITING VALUES, Unsaved Changes
			'button': '16px', // Stop Live, Go To Pose, Stop Editing / Edit Values, Live, Save Pose, Save As New
			'link-button': '12px', // Close, Reset To Saved
			'marker': '11px', // Marker, Home / When Editor Opened / ‹pose names›
			'message': '12px', // A ‹activeKind› session is using the arm. / Torque is off. / A servo is at or above ‹SERVO_TEMP_STOP_C› °C.,
			//   ‹text›
			'joint-name': '16px', // Base / Shoulder / Elbow / Wrist Flex / Wrist Roll / Gripper
			'servo-number': '14px', // Servo # ‹temps›°C
			'direction': '16px', // Left / Right, Down / Up, In / Out, Clockwise / Counter-Clockwise, Closed / Open
			'nudge-button': '16px', // −50, −10, −1, +1, +10, +50, ↺
			'value-box': '16px', // the number box
			'readout': '16px', // Arm Now ‹armPos›, ‹marker name› ● ‹refValue›
			'name-label': '12px', // New Pose Name / Name
			'name-box': '14px' // e.g. Over Tray (box), the text box
		},
		// Camera Reference card (under the pose editor when a pose is open)
		'pose-camera': {
			'title': '14px', // ▾ / ▸ Camera Reference
			'status-chip': '11px', // VERIFIED POSE, STALE, No Reference
			'camera-picker': '12px', // Camera, No Camera
			'button': '14px', // Detecting… / Detect Again / Detect Tags, Go To Pose,
			//   Capturing… / Retake Reference / Capture Reference, Checking… / Check Now, Save Tolerances
			'message': '12px', // ‹text›, ‹detectError›
			'detail': '12px', // ‹offBy› steps off · max ‹AT_POSE_STEPS› / Arm Not Read, On Pose · ‹offBy› steps off,
			//   ‹tags› tag(s) in view over ‹framesUsed› frame(s) · ‹width›×‹height›· arm on this pose / · arm not on this pose,
			//   Ready: ‹detArm› arm tag(s), ‹detFixed› fixed., No registered arm tag in view., No fixed tag in view.,
			//   #‹id› ‹name› (‹role›) / not registered · ‹framesSeen›/‹framesUsed› frames · ‹t› cm, Position (mm),
			//   Spin (°), Encoders (steps), ‹label› Just Now, ‹message›, Encoders: ‹r› (limit ±‹steps›),
			//   ‹name› #‹tagId› (‹role›): ‹status› · ‹offMm› mm (limit ‹positionMm›) · ‹offDeg›° spin‹angleDeg›,
			//   ‹warnings›, Last check (verified run / check, ‹at›): ‹label› · encoders within ‹residualMax› step(s),
			//   More, Retire This Reference
			'reference-note': '11px', // Taken ‹capturedAt› by ‹username› · ‹armTags› arm tag(s), ‹fixedTags› fixed · encoders ‹k›,
			//   No fixed tag in this view.
			'tolerance-box': '14px' // the number box
		},
		// Trapdoor Solenoids card
		'solenoid': {
			'heading': '14px', // Conveyor Belt / Trapdoor Solenoids
			'pin-chip': '11px', // GPIO Conveyor Belt · Pin 15, ‹id› · GPIO ‹pin›
			'hide-button': '12px', // Show / Hide
			'status-line': '11px', // Arm Pi Unreachable, No Replay Status / No Solenoid Status, Fire Steps Supported,
			//   Simulated: No GPIO / Pins Live · Fire Steps Supported,
			//   Pi replay cannot fire steps; move sets with fire steps will not play.
			'pulse-label': '11px', // Pulse (ms)
			'pulse-box': '14px', // the number box
			'fire-button': '14px', // Starting… / Firing… / Test Fire ‹solenoid› · ‹pulseMs› ms, Firing… / Test Fire ‹id›
			'result': '12px' // ‹text›
		},
		// Conveyor Belt card
		'conveyor': {
			'heading': '14px', // Conveyor Belt
			'pin-chip': '11px', // GPIO ‹pin›, On · ‹ends_in_ms› Left, Waiting · On In ‹ms›, Off, SIMULATED
			'hide-button': '12px', // Show / Hide
			'label': '12px', // Pulse (ms), Default (ms), Delay (ms)
			'box': '14px', // the number box
			'save-button': '12px', // Save
			'button': '14px', // Pulse, Stop, Force Off
			'message': '12px' // ‹error›, ‹statusError›
		},
		// Teleop card (Follow Leader Arm + recording)
		'teleop': {
			'follow-label': '12px', // Following Control Arm
			'name-box': '14px', // Pose Name (box), the text box
			'pose-button': '14px', // Follow Leader Arm, Save, Done
			'note': '12px' // Drives The Pose Editor
		},
		'teleop-record': {
			'heading': '14px', // Teleop
			'import-link': '12px', // Import Recording
			'hide-button': '12px', // Show / Hide
			'label': '12px', // Name, Rate (Hz), Duration (s)
			'box': '14px', // e.g. movementtest1 (box), the text box, the number box, Until Stopped (box)
			'button': '12px' // ● Recording, ■ Stop Recording, ● Start Recording
		},
		// Poses list (right column)
		'poses': {
			'heading': '14px', // Poses
			'top-button': '12px', // Done / Select, + New, Show / Hide
			'selection-bar': '12px', // ‹pickedLive› Selected, None / All, Delete ‹pickedLive›
			'group-name': '12px', // ‹g› · ‹list›, None / All
			'pose-name': '14px', // ‹pose name›
			'camera-mark': '10px', // ◎
			'play-button': '12px', // ▶
			'row-button': '12px', // Rename, Duplicate, Delete
			'rename': '12px', // the text box, Save, ✕
			'note': '12px', // No Poses Yet, No Match
			'deleted-toggle': '12px', // Hide / Show Deleted · ‹archivedPoses›
			'deleted-list': '12px', // None / All, Search Deleted (box), the text box, Restore ‹pickedOld›,
			//   Delete ‹pickedDeletable› For Good, ‹name›, Restore
			'deleted-tag': '10px' // In ‹sets› Sets, ‹deletesAt›
		},
		// Move Sets and Sequences lists (right column)
		'move-sets': {
			'heading': '14px', // Move Sets / Sequences
			'new-box': '12px', // New Move Set / New Sequence (box), the text box
			'top-button': '12px', // Show / Hide
			'row-name': '14px', // ‹move set / sequence name›
			'row-detail': '12px', // ‹keyframes› / ‹items› sets · ‹sq›, ‹deletesAt›
			'play-button': '12px', // ▶
			'verified-button': '12px', // ◎ ‹ok›/‹total›
			'row-button': '12px', // Rename, Duplicate, Delete, Restore, Save, ✕
			'note': '12px', // None Yet
			'deleted-toggle': '12px' // Hide / Show Deleted · ‹kind›
		},
		// Step strip (on a Move Set / Sequence page, not this one)
		'step-strip': {
			'button': '10px', // Solenoid A, Solenoid B, Conveyor Belt (on the fire blocks of the step bar)
			'text': '10px' // Move Hold Fire 0 – ‹durationS› s
		}
	},
	// ── Teach → a Move Set ──
	'moveset': {
		'header': {
			'field': '14px', // the text box, ‹label› · GPIO ‹pin›, the number box, ‹label›, Auto(On) / (Off), On, Off,
			//   ‹positionMm› (box), ‹angleDeg› (box), ‹steps› (box), ‹g› (box), Add A Pose…, ‹name›
			'button': '14px', // Stop, ▶ Play, ◎ Play Verified, Fire ‹solenoid›, ‹name› / Missing Pose(Archived), Rename, Add,
			//   Fire ‹label› / ‹id›, Save Move Set / Saved
			'text-large': '12px', // ← Teach, ‹durationS› s, The Pi's replay cannot fire steps yet., Name, No Steps Yet
			'heading': '16px', // ‹move set name›
			'message': '14px', // ‹error›, ‹success›
			'value': '12px', // the step numbers 1, 2, 3 … beside each step
			'button-small': '12px', // ▼, ✕
			'text': '11px', // Target, Pulse (ms), Wait After (s), Scan Barcode After, Scan Delay (ms),
			//   Step takes ‹k› s. The arm holds on ‹holdsOn›.,
			//   GPIO ‹solenoid› · ‹pulseMs› ms pulse · then wait ‹holdS› s · Scan Barcode ‹DEFAULT_SCAN_DELAY_MS› ms After,
			//   Pose Name, Move In (s), Start, Easing, Hold (s), Camera Check, mm, Spin °, Steps, Step PID, ‹g›,
			//   ‹joint›, Adjusted On Old Timeline, Use The Pose As Is,
			//   Start / ‹durationS› s ‹label› · hold ‹holdS› s · PID ‹gains›,
			//   Fire Step After Step ‹selected› / At The End
			'text-small': '10px', // ◎
			'value-small': '11px' // ‹offsets›
		},
		'step-fire': {
			'heading': '14px', // Step ‹selected›: Fire ‹solenoid›
			'text': '14px', // No Step Selected
			'toggle': '12px', // Save To Pi / Delete
			'text-small': '12px', // Recording Name
			'button': '14px' // Save To Pi, Delete Move Set
		}
	},
	// ── Teach → a Sequence ──
	'sequence': {
		'header': {
			'field': '14px', // the text box, ‹name› (‹keyframes›), Auto ‹autoJoinS› (box), the number box, ‹label›, Choose…, ‹name›
			'button': '14px', // Add, Save Changes / Saved, Stop, Play On The Arm, ◎ Play Verified, Save To Pi, Delete
			'text': '12px', // ← Teach, ‹durationS› s · ‹frames› frames · fastest servo ‹maxStepsPerS› steps/s, Name, Notes,
			//   No Move Sets Yet, Add Move Set, Camera, Recording Name, Saved On The Pi
			'heading': '16px', // ‹sequence name›
			'message': '14px', // ‹error›, ‹success›
			'table': '12px', // Move Set, Join From Previous (s), Join Easing, Missing Or Empty Move Set, Start, ▼, ✕
			'field-small': '12px' // No Camera
		}
	},
	// ── Calibrate tab bar ──
	'calibrate': {
		'tabs': {
			'text': '14px', // nothing of its own (the tabs use 'button')
			'button': '12px' // Stage (OT-2), Camera Check
		}
	},
	// ── Calibrate → Arm ──
	'cal-arm': {
		'header': {
			'heading': '16px', // Camera Check
			'text': '12px', // Camera, The Pi did not list its cameras: ‹camerasError›
			'field': '14px', // #(Not Calibrated), No Camera
			'message-small': '12px', // ‹tagsError›, ‹calibrationsError›, ‹w›
			'message': '14px' // ‹error›, ‹warning›, ‹success›
		},
		'home-check': {
			'heading': '14px', // HOME CHECK
			'text': '12px', // Calibrated ‹capturedAt› by ‹username› · ‹tags› tag(s) (‹fixed› fixed) · ‹positionMm› mm‹spin›,
			//   nominal intrinsics, encoder home stored / no encoder home, ‹note›, No Calibration For This Camera,
			//   Last ‹kind› ‹at› by ‹username›, ‹label›, No Check Yet, ‹message›, Closing The Claw…,
			//   Returning home: attempt ‹attempt› · ‹startedAt› s of ‹HOME_LOOP_MS› s· stopping…,
			//   ‹error› (attempt ‹attempt›), Return to home finished after ‹attempt› attempt(s): ‹outcome›.,
			//   Claw closed. / Claw NOT confirmed closed‹clawError›,
			//   Moved (attempt ‹attempt›): J‹sid› ‹delta›‹delta›, ‹w›,
			//   The arm is unreachable — see the status card. / The arm is running something — stop it first.,
			//   Home Settings: Servo 1 Safe Range ±‹baseRangeSteps›° · Mouth Opens ‹gripperOpenSteps› steps,
			//   Servo 1 Range (±°), Mouth Opens (steps)
			'text-small': '11px', // Calibration (Home), Now · ‹label›
			'value': '12px', // J‹sid› ‹steps›, (+‹res›), load ‹load›, hot ‹temperatureC›°C / load now ‹load›
			'message': '14px', // FROZEN — Return The Arm To Home By Hand
			'button': '14px', // Stop Returning, Return To Home, Checking… / Check Without Moving
			'button-small': '12px', // Retire, Save Home Settings
			'field': '14px' // the number box
		},
		'calibration-history': {
			'heading': '14px', // CALIBRATION HISTORY
			'button': '12px', // Show / Hide
			'text': '12px' // ‹cameraName› · ‹capturedAt› by ‹username› · ‹tags› tag(s), retired ‹supersededAt›, ‹note›
		},
		'vision-stage': {
			'text': '12px' // ‹emptyText›
		},
		'live-tracker': {
			'heading': '14px', // LIVE TAGS
			'text': '12px', // Average, Detections, Per s, Live tags off: arm returning home., Camera ‹camera› Not Calibrated,
			//   ‹label› ‹okCount›/‹markers› at home, ‹movedCount› off, ‹missingCount› not found,
			//   uncalibrated in view: ‹extraTagIds›,
			//   Camera has shifted / steady: ‹mm› mm / ‹deg›° on ‹fixedUsed›/‹fixedSeen› fixed tag(s)· compensated,
			//   No fixed tag in view., No new detection for ‹now› s.
			'field': '12px', // ‹f›
			'button': '14px', // Stop / Start Live View
			'message': '12px', // ‹error›
			'table': '12px', // Tag, Status, Off mm, ΔDepth mm, Spin °, Tilt °, Off px, Dist mm, Jitter px, #‹tagId› ‹name›,
			//   OK / MOVED / NOT FOUND, ‹offMm›, ‹offDepthMm›, ‹offDeg›, ‹offTiltDeg›?, ‹offPx› / —, ‹zMm› / —,
			//   (‹depthMm›), ‹jitterPx› / —
			'badge': '10px', // ‹role›
			'text-small': '11px' // Tolerance ‹positionMm› mm, ‹angleDeg›° / (angle not checked).,
			//   Detected on the sensor's own pixels / a decoded JPEG, ‹framesAveraged› frames stacked per image‹ms›‹motionLuma›, corners averaged over ‹framesUsed› detections.,
			//   The Pi did not stack frames., Only ‹framesAveraged› of ‹average› frames captured.,
			//   Nominal intrinsics — mm are approximate.
		},
		'camera-controls': {
			'heading': '14px', // CAMERA SETTINGS
			'text': '12px', // ‹device› · ‹changedFromDefault› off default / · all at default · ‹savedCount› remembered on the Pi,
			//   Hide / Show, Arm Pi Unreachable, ‹reason›, Remember On The Pi, Reading… / Re-Read From Camera,
			//   Reset All To Camera Defaults, ‹error›, Presets, No Presets, ‹name›‹conditions›‹Defaults›✓, Apply,
			//   Cancel / Save Current As…, Archive, Working…, ‹presetMsg›, ‹presetError›, Matches camera.,
			//   Differs from camera: ‹g› ‹value› → #., ‹notes›,
			//   Saved ‹createdAt› by ‹username›; last applied ‹lastAppliedAt›., Name,
			//   e.g. Blinds Open, Manual 8 ms (box), the text box, Lighting / Conditions,
			//   e.g. Shared Office, Blinds Open, Afternoon (box), Notes, Save Current Values, ‹c›, ↺ ‹default›, ‹id›,
			//   the number box, ‹k›: ‹text›(Default), On / Off (Default ‹Off›), Set Automatically,
			//   Take Manual Control, Reading…
			'heading-small': '12px', // ‹title›
			'text-smaller': '10px', // Saved
			'value': '10px', // ‹c› Step ‹step› · ‹unit› ‹c›
			'text-small': '11px' // Saved Set: ‹saved_file›
		},
		'depth-stream': {
			'heading': '14px', // DEPTH STREAM
			'text': '12px', // ‹mode› (‹width›×‹height› @ ‹fps› fps), remembered · streaming‹fps› / · idle, Hide / Show,
			//   Arm Pi Unreachable, ‹notInstalledReason›, Resolution, ‹k› · ‹wh›×‹wh›, Frame Rate, ‹f› fps,
			//   Remember On The Pi, Switching…, ‹error›, Reading…
			'value': '12px', // Stream running / idle on ‹device›, Measured ‹measured_fps› fps / — of ‹fps›,
			//   Reader CPU ‹child_cpu_pct› % / —, Frame # KB / —, ‹last_frame_age_s› s old,
			//   Pi ‹temp_c› °C / — (‹now›), Service CPU ‹service_cpu_pct› % / —, Frames ‹frames›, ‹error›
			'message': '12px' // ‹error›
		},
		'tag-calibrator': {
			'field': '14px', // e.g. Wrist (box), the text box, The Arm, Something Fixed, the number box, What Changed (box)
			'heading': '14px', // CALIBRATE
			'button-large': '14px', // Detecting… / Detect Again / Detect Tags, Saving… / Save Calibration
			'message': '12px', // ‹detectError›
			'text': '12px', // ‹tags› tag(s) in view · ‹width›×‹height› · intrinsics: ‹source›(approximate mm), ‹detector›,
			//   No tags found., #‹id›, ‹name› ▾, Not Registered, ‹t› mm away / No Pose, Register,
			//   Too small for this distance., Name, On, Size mm, Group, Registered but not in view: ‹name› #‹tagId›.,
			//   Position Tolerance (mm), Spin Tolerance (°), Note, ‹blockReason›
			'badge': '10px', // ‹role› · ‹sizeMm› mm
			'button': '12px' // Save Tag ‹id› / Register Tag ‹id›, Archive, Cancel
		},
		'tag-registry': {
			'field': '14px', // the number box, ‹newSize› / Size (box), The Arm, Something Fixed, e.g. Wrist, Deck Front-Left (box),
			//   the text box
			'heading': '14px', // TAG REGISTRY
			'button': '12px', // Show / Hide, Save, Cancel, Edit, Archive, Hide / Show Archived (‹archived›)
			'text': '12px', // Tag ID, Size mm, On, Name, Group, No Tags Registered, ‹sizeMm› mm · ‹group›,
			//   #‹tagId› ‹name› · ‹group›, Restore
			'button-large': '14px', // Register
			'heading-small': '11px', // ‹label›
			'text-large': '14px' // #‹tagId›, ‹name›
		}
	},
	// ── Calibrate → Stage ──
	'cal-stage': {
		'header': {
			'button-small': '11px', // Lights / Lights On / Lights Off, Restarting… / Recovering… / Recover
			'button': '12px', // Wax Fill →, • ‹name›, Z + Up, Z − Down, Go To Dispense Height, Move To, ‹ Prev, Next ›
			'heading': '16px', // Stage
			'text': '12px', // ‹robotId› / No OT-2 Chosen, No Health Data, Labware, Robot, ‹robotName›, Pipette Mount, Tip,
			//   12 wax holes · 6 × 9 mm lattice · rotation ‹rotation›° (gates run toward you (front); gate 4 at the back / gates run away from you (back); gate 4 nearest you / gates run right → left; gate 4 on the right / gates run left → right; gate 4 on the left),
			//   first hole (‹rim›, ‹y›, ‹z›), first hole not taught
			'message-small': '11px', // ‹text›
			'text-small': '11px', // Cartridge On Stage, Tube Rack, Tip Rack, Left / Right
			'message': '12px' // ‹pip› · ‹tipUl› µL Rack · Slot 11, Rehearsal On The Robot, Production Stage Fill,
			//   A wax-fill loop is running on this robot; motion is locked., No OT-2 chosen, Wax Fill → Setup,
			//   ‹error›, ‹errMsg›, ‹msg›
		},
		'cartridge-selected': {
			'heading': '14px', // Cartridge — ‹selCount› Selected
			'value': '11px', // x ‹hover› y ‹y›, ‹name› z ‹z› (‹dist›mm), Hover For Coords
			'text': '12px' // Zoom, ‹zoom›×, Fit, ⟲ Rotate Cart, ‹rotation›°, Rotate Cart ⟳, Grid✓, Lattice✓, Select All,
			//   Deselect✓, Clear (Esc)
		},
		'jog': {
			'heading': '14px', // Jog
			'button': '12px', // Opening… / Open Run, Home, Close, Move To Hole, Capture Offset,
			//   Calibrating Tip… / Pick Up A ‹pip› Tip And Calibrate, ⤧ Shift Whole Cart By This Offset,
			//   ↶ Undo Last (‹undoStack›)
			'text-large': '11px', // Pipette ‹pipetteName› (‹pipetteMount›),
			//   Tip 🟢 Tip On / No Tip · ‹pip› · ‹tipUl› µL Rack · Zeroed (‹tipAdjust›, ‹y›)
			'text-larger': '12px', // Step, mm, dx, the number box, dy, dz
			'field': '12px', // leftZ, rightZ
			'text': '10px', // XY, tip end ‹liveDepth› mm below / above the taught rim, Pick From,
			//   Next Fresh: ‹nextTipWell› · ‹nextTipSource›, Refilled → A1
			'value': '12px', // x ‹liveX› / — y ‹liveY› / — z ‹liveZ› / —
			'message': '10px', // ⚠ No Tip In This Run: Move To Hole Sends The Bare Pipette To The Hole Height, So A Tip On The Pipette Goes A Full Tip Length Lower Into The Cart.,
			//   No calibrator point taught for ‹robotName›; the probe uses the protocol default.,
			//   The run's pipette is ‹pipetteName›, not the ‹pip›. Close the run and open the other mount.
			'field-small': '11px', // the text box
			'button-small': '11px', // Calibrating Tip… / Calibrate Without Picking Up Tip, Swap Tip,
			//   Pick Up Another Tip / Pick Up Tip Without Probing, Drop Tip
			'button-smaller': '10px', // Clear Tip Adjust
			'heading-small': '11px', // Offset → Selection
			'button-large': '14px' // Apply To ‹selCount› Selected Holes
		},
		'first-hole': {
			'heading': '14px', // Stage · First Hole
			'value': '12px', // x ‹rim› · y ‹y› · z ‹z› / not taught
			'text': '11px', // Taught ‹taughtAt› by ‹taughtBy›., Probe at teach ‹tipAdjust›, ‹y›.,
			//   Taught without a probed tip — teach again.
			'button': '12px' // Save Here As First Hole
		},
		'dispense-depth': {
			'heading': '14px', // Stage · Dispense Depth
			'value': '12px', // ‹depthMm› mm below / above the rim, tip end z ‹depthMm›,
			//   not taught — protocol would hover ‹DISPENSE_DEPTH_DEFAULT_MM› mm above
			'text': '11px', // Allowed ‹DISPENSE_DEPTH_LIMITS› to ‹DISPENSE_DEPTH_LIMITS› mm., Taught ‹taughtAt›.
			'message': '11px', // Tip end now ‹liveDepth› mm below / above the rim— outside the allowed range.
			'button': '12px' // Save Depth Here
		},
		'geometry': {
			'heading': '14px', // Stage · Geometry
			'text': '12px', // Cart Rotation (°), the number box
			'text-small': '11px', // Travel Height All The Way Up
			'button': '12px' // ⟲ 90°, Save Geometry, 90° ⟳
		},
		'scan-position': {
			'heading': '14px', // Stage · Scan Position
			'button-small': '11px', // Reading… / Test Scan
			'value': '8px', // x ‹scanPosition› · y ‹y› · z ‹z› / not taught, ‹testScanLatest›
			'text': '11px', // Test read ‹testScanBarcode›.
			'message': '11px', // ‹testScanError›
			'button': '12px' // Save Here (No Tip)
		},
		'tip-calibrator': {
			'heading': '14px', // Tip Calibrator
			'message': '10px', // Not Taught · Protocol Defaults, ‹source› · ‹taughtAt› · ‹taughtBy›
			'text': '10px', // calX, the number box, calY, Approach Z, Probe Z · ‹pip› (‹zCalKey›), Max Tip Adjust (mm)
			'button': '11px' // Go To Calibrator, From Live ↧, Save → ‹robotName›
		},
		'protocol-on-robot': {
			'heading': '14px', // Protocol On Robot
			'text': '11px', // No wax-filling protocol on ‹robotName›.,
			//   ‹protocolName› is the carriage protocol; it reads no stage calibration.,
			//   ✓ ‹protocolName› reads the first hole, rotation and dispense depth.,
			//   REHEARSAL (p300): re-teach the cart location with the p20 before a production fill.,
			//   ✓ reads the per-hole corrections (hole_01…12). / ○ This upload predates per-hole corrections; Apply / Align will not reach the fill.
			'button': '11px' // Re-Check
		},
		'tour-fill-motion': {
			'heading': '14px', // Tour / Fill Motion
			'message': '11px', // Paused / Dry Fill‹dryStatus›, Paused
			'button': '12px', // Resume, Pause, Stop, Play, ▶ Resume, ❚❚ Pause, ■ Stop, Run Through All Holes,
			//   ▶ Fill Motion (‹selCount› Selected), Dry Fill All Holes
			'text': '11px' // ‹tourIndex› / ‹tourWells› — ‹tourIndex›, Fill, Protocol Speed, Cap, the number box, mm/s, Dwell, ms
		},
		'set-position-selection': {
			'heading': '14px', // Set Position → Selection
			'value': '10px', // Anchor: ‹anchor›‹more› / Select One Or More Holes
			'text': '12px', // the number box
			'button': '14px' // Select One Or More Holes / Set ‹anchor› To This Position / Move ‹selCount› Holes (Anchor ‹anchor›)
		},
		'align-selection-anchor': {
			'heading': '14px', // Align Selection → Anchor Hole
			'value': '10px', // Anchor: ‹anchor› (correction ‹dx›, ‹dy›) — ‹selCount› other hole(s) selected / Select Holes · Anchor Last
			'button': '14px' // Select Holes And An Anchor / ⌗ Align ‹selCount› Hole(s) To ‹anchor›
		},
		'recent-edits': {
			'heading': '14px', // Recent Edits
			'button': '12px', // Show / Hide
			'table': '11px' // Hole, After, What, By, When, ‹wellName›, ‹delta›, ‹y›, ‹z›, ‹after›, ‹y›, ‹z›, ‹label›, ‹by›, ‹at›
		}
	},
	// ── Calibrate → Tube Rack and Tip Rack (one page for both) ──
	'cal-rack': {
		'header': {
			'heading': '24px', // Tip Rack / Tube Rack
			'text': '12px', // Labware, Tube rack / Tip rack / Deck, Robot, Pipette mount,
			//   ‹wells› holes · ‹dim›×‹y› mm · slot ‹slot›,
			//   Robot's offset for this tip rack / tube rack ‹rackVector›
			'text-small': '11px', // Cartridge On Stage, Tube Rack, Tip Rack, Left / Right
			'field': '12px', // ‹loadName›, ‹name›(inactive)
			'text-smaller': '10px', // close run to switch, ‹username› · ‹digit› · ‹source› · ‹note›,
			//   never taught — this robot runs on the shared definition as-is, others, ‹name› ‹ZERO3›
			'button': '11px', // Revert
			'message': '12px' // ‹errMsg›, ‹msg›
		},
		'hole-position': {
			'heading': '14px', // Hole Position· Robot Arm Line · ‹name›
			'text': '12px' // Hole, ‹name›, X (mm), the number box, Y (mm), Z (mm), Move To Hole, Use Current Position,
			//   Save Hole Position
		},
		'rack-view': {
			'heading': '14px', // Deck / Tube rack / Tip rack — ‹selCount› selected
			'text': '11px', // the entire deck / all ‹roleFilter› holes,
			//   shared definition (every robot) · ‹robot› adds ‹rackVector› at load,
			//   Drag a box to select a group (Shift adds). Click a hole to toggle.Wax holes are amber, reagent blue; the toggle restricts which you can select. Esc clears everything.
			'value': '11px', // x ‹rackStdOrigin› y ‹y›, ‹name› z ‹z› (‹dist›mm), hover deck for coords
			'text-large': '12px' // Zoom, ‹zoom›×, Fit, Grid✓, Select all ‹roleFilter›, Deselect✓, Clear (Esc),
			//   No wells — pick a tube rack / a tip rack / a deck.
		},
		'jog': {
			'heading': '14px', // Jog
			'button': '12px', // Opening… / Open run, Home, Close, Z + up, Z − down, Move to hole, Capture offset,
			//   Calibrating tip… / Calibrate tip — pick a tip type first / Calibrate tip (probe, keeps tip) / Calibrate tip (picks up a ‹p20› tip first),
			//   ⤧ Shift whole grid by this offset (‹roleFilter› only), ↶ Undo last (‹undoStack›)
			'text-large': '11px', // pipette ‹pipetteName› (‹pipetteMount›),
			//   Tip 🟢 tip on / no tip · p20 rack / p300 rack / tip type not set · zeroed (‹tipAdjust›, ‹y›)
			'message-large': '11px', // ‹robot›'s ‹rackLabel› offset changed — the run loaded the rack with the old one, so Move to hole and Pick up still land on the old position. / Deck edits aren't in the run's loaded copy yet — Move to hole will use the old positions.,
			//   Reload deck
			'text-larger': '12px', // Step, mm, Slot, dx, the number box, dy, dz
			'field': '12px', // leftZ, rightZ, the text box
			'text': '10px', // XY,
			//   Tip type follows the selected rack (‹selected›) so Move to hole and Pick up load the same rack with this robot's same offset. Pick the other rack above to switch.,
			//   Pick from, next fresh: ‹well› · ‹source›, Refilled → A1,
			//   Picks up ‹tiprackForProfile› ‹tipWell› from slot 11, moves to (‹calX›, ‹calY›, ‹calZ›), then probes.,
			//   Probes from the current jogged position — already within ‹CAL_AT_TOLERANCE_MM› mm of the calibrator, so it will not travel.,
			//   Moves to (‹calX›, ‹calY›, ‹calZ›), then probes., calX, the number box, calY, Approach Z,
			//   Approach Z is the pre-probe travel height only — both "Calibrate tip" and "Go to calibrator" park there. The probe never reads it.,
			//   Probe Z — p300 · reagent-filling (zCalReagent) / p20 · wax-filling (zCalWax) / pick a tip type above,
			//   Touch-off depth the limit-switch probe descends to. "Calibrate tip" uses whatever is typed here immediately — no save needed — and Save writes it to production z_cal for this robot. Switching tip type swaps this field; the other process keeps its own value.,
			//   Jog to any hole → Capture → Apply moves the whole tip rack / tube rack for this robot only (now ‹rackVector›). Then Reload deck and Move to hole / Pick up to verify — the offset binds when the rack is loaded.,
			//   Anchor: jog to one hole (e.g. a corner) → Capture → Shift whole grid translates every hole of the active role by that offset.
			'value': '12px', // x ‹liveX› / — y ‹liveY› / — z ‹liveZ› / —
			'heading-smaller': '10px', // Tip type on ‹desiredMount›
			'button-small': '11px', // p20 · wax / p300 · reagent, Swap tip — drop it, take a fresh one from the rack,
			//   Pick up tip (another one) / Pick up tip (no probe), Drop Tip, Go to calibrator (park, no probe)
			'message': '10px', // Pick the tip type — probe depth differs by 6.309 mm and is never guessed.,
			//   This robot has no fixture of its own and is using the shared global one. The first Save forks it off permanently — later edits to global will stop reaching it.
			'field-small': '11px', // the text box
			'button-smaller': '10px', // Clear tip adjust
			'toggle': '10px', // Fixture point (teach)
			'heading-small': '11px', // Offset → selection
			'button-large': '14px' // Apply to ‹robot›'s tip rack / tube rack (whole rack), Apply to ‹selCount› selected holes
		},
		'tour-fill-motion': {
			'heading': '14px', // Tour / Fill motion
			'text': '11px', // ‹tourIndex› / ‹tourWells› — ‹tourIndex›, Fill, Protocol speed, Cap, the number box, mm/s, Dwell, ms
			'button': '12px', // ‹ Prev, Next ›, Pause, Play, Stop, ▶ Resume, ❚❚ Pause, ■ Stop,
			//   Run through all holes / ‹roleFilter› holes, ▶ Fill motion (‹selCount› selected)
			'message': '11px', // Paused
			'text-small': '10px' // Fill motion mimics a real fill at each selected hole (60mm jump → 2mm-above-top dispense → ‹fillDwellMs›ms dwell → 5mm retract)at the protocol’s own full speed / capped to ‹fillSpeed› mm/s, in fill order — pick any hole(s) as the start.Pick up a tip first to match the real fill height.
		},
		'set-position-selection': {
			'heading': '14px', // Set position → selection
			'text-small': '10px', // Type an EXACT x/y/z (deck mm) for the anchor hole — not a change. With several holes selected, the whole group translates by the same delta (relative spacing preserved). Prefilled with the anchor's current coords; edit and apply.
			'value': '10px', // Anchor: ‹anchor›‹it› / Select one or more holes
			'text': '12px', // the number box
			'button': '14px' // Select one or more holes / Set ‹anchor› to this position / Move ‹selCount› holes (anchor ‹anchor›)
		},
		'recent-edits': {
			'heading': '14px', // Recent edits,
			//   — to the shared definition (reach every robot; the Studio no longer writes these for racks)
			'table': '11px' // Hole, After, By, When, ‹wellName›, ‹delta›, ‹y›, ‹z›, ‹after›, ‹y›, ‹z›, ‹createdBy›, ‹createdAt›
		}
	}
};

/** Every size above as a CSS style string for the layout root. */
export function armTextStyle(): string {
	const parts: string[] = [];
	for (const [page, bubbles] of Object.entries(ARM_TEXT))
		for (const [bubble, sizes] of Object.entries(bubbles))
			for (const [name, size] of Object.entries(sizes)) parts.push(`--${page}-${bubble}-${name}: ${size}`);
	return parts.join('; ');
}
