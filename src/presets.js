import { combineRgb } from '@companion-module/base';

const WHITE = combineRgb(255, 255, 255);
const BLACK = combineRgb(0, 0, 0);
const GREY = combineRgb(40, 40, 40);
const GREEN = combineRgb(0, 160, 0);
const YELLOW = combineRgb(220, 170, 0);
const RED = combineRgb(200, 0, 0);
const BLUE = combineRgb(0, 120, 220);

// Presets are generated from what was discovered in the running Pixera project,
// so they are rebuilt whenever timelines, cues or live systems change.
// base 2.x: presets are a flat map, and the sections/groups in `structure` decide where they show up.
export default {
	initPresets() {
		let self = this;
		let presets = {};
		let structure = [];
		// a group collects the ids of the presets made for it, in order (see the end of initPresets)
		const group = (id, name) => ({ id: id, type: 'simple', name: name, presets: [] });

		const button = (grp, name, text, actions, feedbacks, style) => ({
			group: grp,
			type: 'simple',
			name: name,
			style: Object.assign(
				{ text: text, size: 'auto', color: WHITE, bgcolor: GREY },
				style || {}
			),
			steps: [{ down: actions, up: [] }],
			feedbacks: feedbacks || [],
		});
		const transport = (handle, mode) => ({
			actionId: 'timeline_transport',
			options: { mode: mode, timelinename_state: handle },
		});
		const isState = (name, state, bgcolor, color) => ({
			feedbackId: 'timeline_transport_is',
			options: { timeline: name, state: String(state) },
			style: { bgcolor: bgcolor, color: color || WHITE },
		});

		// transport buttons show the timeline's state: green play, amber pause, red stop
		const allStates = (name) => [
			isState(name, 1, GREEN),
			isState(name, 2, YELLOW, BLACK),
			isState(name, 3, RED),
		];
		// play and pause buttons skip the red stop colour
		const playPauseStates = (name) => [isState(name, 1, GREEN), isState(name, 2, YELLOW, BLACK)];

		// the same buttons for whatever timeline is selected in Pixera
		{
			let cat = group('selected_timeline_buttons', 'Transport, cues and displays');
			structure.push({ id: 'selected_timeline', name: 'Selected Timeline', definitions: [cat] });
			let v = (suffix) => '$(pixera:selected_timeline_' + suffix + ')';
			let key = 'selected_tl';

			presets[key + '_play'] = button(cat, 'Play', v('name') + '\\nPLAY', [transport(-1, 1)], playPauseStates('-1'));
			presets[key + '_pause'] = button(cat, 'Pause', v('name') + '\\nPAUSE', [transport(-1, 2)], playPauseStates('-1'));
			presets[key + '_stop'] = button(cat, 'Stop', v('name') + '\\nSTOP', [transport(-1, 3)], allStates('-1'));
			presets[key + '_toggle'] = button(
				cat,
				'Play / Pause toggle',
				v('name') + '\\n' + v('state'),
				[transport(-1, 4)],
				allStates('-1')
			);
			presets[key + '_prev_cue'] = button(cat, 'Previous Cue', v('name') + '\\n< PREV\\n' + v('cue'), [
				{
					actionId: 'timeline_prev_cue',
					options: {
						timelinename_prev: -1,
						timelinename_prev_ignore: false,
						timelinename_prev_blend: false,
						blend_name_frames: 60,
					},
				},
			]);
			presets[key + '_next_cue'] = button(cat, 'Next Cue (blend 50 frames)', v('name') + '\\nNEXT >\\n' + v('next_cue'), [
				{
					actionId: 'timeline_next_cue',
					options: {
						timelinename_next: -1,
						timelinename_next_ignore: false,
						timelinename_next_blend: true,
						blend_name_frames: '50',
					},
				},
			]);
			presets[key + '_timecode'] = button(cat, 'Timecode display', v('timecode_short'), [], allStates('-1'), {
				bgcolor: BLACK,
			});
			presets[key + '_countdown'] = button(cat, 'Countdown to next cue', v('countdown_short'), [], [], {
				bgcolor: BLACK,
			});
			presets[key + '_cue_display'] = button(
				cat,
				'Current / next cue display',
				v('cue') + '\\n> ' + v('next_cue'),
				[],
				[],
				{ size: '14', bgcolor: BLACK }
			);
		}

		for (let tl of self.getTimelines()) {
			if (!tl.nameKnown || !tl.idVarId) continue;
			let cat = group(tl.idVarId + '_timeline', 'Transport, cues and displays');
			let cueCat = group(tl.idVarId + '_goto_cues', 'GoTo Cues');
			structure.push({
				id: tl.idVarId,
				name: 'Timeline: ' + tl.name,
				definitions: [cat, cueCat],
			});
			// text and feedbacks follow the timeline's handle, so renames update the buttons
			let v = (suffix) => '$(pixera:' + tl.idVarId + '_' + suffix + ')';
			let key = tl.idVarId;
			let ref = String(tl.handle);

			presets[key + '_play'] = button(cat, 'Play', v('name') + '\\nPLAY', [transport(tl.handle, 1)], playPauseStates(ref));
			presets[key + '_pause'] = button(cat, 'Pause', v('name') + '\\nPAUSE', [transport(tl.handle, 2)], playPauseStates(ref));
			presets[key + '_stop'] = button(cat, 'Stop', v('name') + '\\nSTOP', [transport(tl.handle, 3)], allStates(ref));
			presets[key + '_toggle'] = button(
				cat,
				'Play / Pause toggle',
				v('name') + '\\n' + v('state'),
				[transport(tl.handle, 4)],
				allStates(ref)
			);
			presets[key + '_prev_cue'] = button(cat, 'Previous Cue', v('name') + '\\n< PREV\\n' + v('cue'), [
				{
					actionId: 'timeline_prev_cue',
					options: {
						timelinename_prev: tl.handle,
						timelinename_prev_ignore: false,
						timelinename_prev_blend: false,
						blend_name_frames: 60,
					},
				},
			]);
			// next cue blends over 50 frames by default
			const nextCueBlend = {
				actionId: 'timeline_next_cue',
				options: {
					timelinename_next: tl.handle,
					timelinename_next_ignore: false,
					timelinename_next_blend: true,
					blend_name_frames: '50',
				},
			};
			presets[key + '_next_cue'] = button(cat, 'Next Cue (blend 50 frames)', v('name') + '\\nNEXT >\\n' + v('next_cue'), [nextCueBlend]);
			presets[key + '_timecode'] = button(
				cat,
				'Timecode display',
				v('timecode_short'),
				[],
				allStates(ref),
				{ bgcolor: BLACK }
			);
			presets[key + '_countdown'] = button(
				cat,
				'Countdown to next cue',
				v('countdown_short'),
				[],
				[],
				{ bgcolor: BLACK }
			);
			presets[key + '_cue_display'] = button(
				cat,
				'Current / next cue display',
				v('cue') + '\\n> ' + v('next_cue'),
				[],
				[],
				{ size: '14', bgcolor: BLACK }
			);

			// one button per cue, lit while the cue is current (blue) or next (amber)
			presets[key + '_goto_next_cue'] = button(cueCat, 'Next Cue (blend 50 frames)', v('name') + '\\nNEXT >\\n' + v('next_cue'), [
				nextCueBlend,
			]);
			let seen = {};
			for (let cue of self.getTimelineCues(tl)) {
				if (!cue.name || seen[cue.name]) continue;
				seen[cue.name] = true;
				let label = cue.numberFormatted !== '' && cue.numberFormatted !== undefined ? cue.numberFormatted + ' ' : '';
				presets[key + '_cue_' + cue.handle] = button(
					cueCat,
					'Go to cue ' + cue.name,
					label + cue.name,
					[
						{
							actionId: 'goto_cue_name',
							options: { timelinename_cuename: tl.handle, cue_name: cue.name },
						},
					],
					[
						{
							feedbackId: 'cue_is_next',
							options: { timeline: ref, cue: cue.name },
							style: { bgcolor: YELLOW, color: BLACK },
						},
						{
							feedbackId: 'cue_active',
							options: { timeline: ref, cue: cue.name },
							style: { bgcolor: BLUE, color: WHITE },
						},
					]
				);
			}
		}

		let liveSystems = group('livesystems_status', 'Status');
		for (let ls of self.CHOICES_LIVESYSTEMNAME || []) {
			let varId = (self.LIVESYSTEM_VARIDS || {})[ls.id];
			if (!ls.label || !varId) continue;
			presets[varId + '_status'] = button(
				liveSystems,
				'Status ' + ls.label,
				ls.label + '\\n$(pixera:' + varId + '_state)',
				[],
				[
					{
						feedbackId: 'livesystem_connected',
						options: { livesystem: ls.id },
						style: { bgcolor: GREEN, color: WHITE },
					},
				],
				{ size: '14', bgcolor: RED }
			);
		}

		for (let id in presets) {
			presets[id].group.presets.push(id);
			delete presets[id].group;
		}
		if (liveSystems.presets.length > 0) {
			structure.push({ id: 'livesystems', name: 'Live Systems', definitions: [liveSystems] });
		}
		self.addDialPresets(presets, structure);
		self.setPresetDefinitions(structure, presets);
	},
};
