import { combineRgb } from '@companion-module/base';

const two = (value) => (value < 10 ? '0' : '') + value.toString();

export default {
	initFeedbacks() {
		let self = this;
		const timelineChoices = self.getTimelineChoices();
		const defaultTimeline = timelineChoices.length > 0 ? timelineChoices[0].id : '';

		// timeline is stored by its Pixera handle, which survives renames and reordering.
		// allowCustom keeps older buttons working, which stored a typed timeline name here.
		const timelineOption = (id, label) => ({
			type: 'dropdown',
			label: label || 'Timeline',
			id: id,
			default: defaultTimeline,
			choices: timelineChoices,
			allowCustom: true,
		});

		const timecodePart = (frames, fps, part) => {
			let t = self.splitFrames(frames, fps);
			switch (String(part)) {
				case '1':
					return two(t.hours);
				case '2':
					return two(t.minutes);
				case '3':
					return two(t.seconds);
				case '4':
					return two(t.frames);
				case '6':
					return self.formatTimecodeShort(frames, fps);
				default:
					return self.formatTimecode(frames, fps);
			}
		};
		const partOption = {
			type: 'dropdown',
			label: 'Show Label',
			id: 'show_label',
			default: '1',
			choices: [
				{ id: '1', label: 'Hour' },
				{ id: '2', label: 'Minute' },
				{ id: '3', label: 'Second' },
				{ id: '4', label: 'Frame' },
				{ id: '5', label: 'Full timecode HH:MM:SS:FF' },
				{ id: '6', label: 'Short timecode (no leading zero hours/minutes)' },
			],
		};

		const liveSystemChoices = self.CHOICES_LIVESYSTEMNAME.filter((ls) => ls.label);

		let feedbacks = {
			// ---------- boolean feedbacks (use with button styling / logic) ----------
			timeline_transport_is: {
				type: 'boolean',
				name: 'Timeline: transport is Play / Pause / Stop',
				description: 'True while the chosen timeline is in the chosen transport state',
				defaultStyle: {
					color: combineRgb(255, 255, 255),
					bgcolor: combineRgb(0, 160, 0),
				},
				options: [
					Object.assign(timelineOption('timeline'), {
						choices: timelineChoices.concat([{ id: '-1', label: 'Selected Timeline' }]),
					}),
					{
						type: 'dropdown',
						label: 'State',
						id: 'state',
						default: '1',
						choices: [
							{ id: '1', label: 'Play' },
							{ id: '2', label: 'Pause' },
							{ id: '3', label: 'Stop' },
						],
					},
				],
				callback: (feedback) => {
					let tl = self.statusTimeline(feedback.options.timeline);
					return !!tl && String(tl.timelineTransport) === String(feedback.options.state);
				},
			},
			cue_active: {
				type: 'boolean',
				name: 'Cue: is the current cue',
				description:
					'True while the cue is the current one on its timeline (the last cue the play position passed, or the last applied cue)',
				defaultStyle: {
					color: combineRgb(255, 255, 255),
					bgcolor: combineRgb(0, 120, 220),
				},
				options: [
					timelineOption('timeline'),
					{ type: 'textinput', label: 'Cue Name', id: 'cue', default: '' },
				],
				callback: (feedback) => {
					let tl = self.findTimeline(feedback.options.timeline);
					let cue = self.CUES[tl ? tl.currentCue : null];
					return !!cue && cue.name == feedback.options.cue;
				},
			},
			cue_is_next: {
				type: 'boolean',
				name: 'Cue: is the next cue',
				description: 'True while the cue is the next one the timeline will reach',
				defaultStyle: {
					color: combineRgb(0, 0, 0),
					bgcolor: combineRgb(230, 170, 0),
				},
				options: [
					timelineOption('timeline'),
					{ type: 'textinput', label: 'Cue Name', id: 'cue', default: '' },
				],
				callback: (feedback) => {
					let tl = self.findTimeline(feedback.options.timeline);
					let cue = self.CUES[tl ? tl.nextCue : null];
					return !!cue && cue.name == feedback.options.cue;
				},
			},
			livesystem_connected: {
				type: 'boolean',
				name: 'Live System: is connected',
				defaultStyle: {
					color: combineRgb(255, 255, 255),
					bgcolor: combineRgb(0, 160, 0),
				},
				options: [
					{
						type: 'dropdown',
						label: 'Live System',
						id: 'livesystem',
						default: liveSystemChoices.length > 0 ? liveSystemChoices[0].id : 0,
						choices: liveSystemChoices,
					},
				],
				callback: (feedback) => self.isLiveSystemConnected(feedback.options.livesystem),
			},

			// ---------- advanced feedbacks (kept for existing buttons) ----------
			timeline_state: {
				type: 'advanced',
				name: 'Change color from Timeline State',
				options: [
					timelineOption('timelinename_feedback', 'Timeline Name'),
					{ type: 'colorpicker', label: 'Play: Foreground color', id: 'run_fg', default: combineRgb(255, 255, 255) },
					{ type: 'colorpicker', label: 'Play: Background color', id: 'run_bg', default: combineRgb(0, 255, 0) },
					{ type: 'colorpicker', label: 'Pause: Foreground color', id: 'pause_fg', default: combineRgb(255, 255, 255) },
					{ type: 'colorpicker', label: 'Pause: Background color', id: 'pause_bg', default: combineRgb(255, 255, 0) },
					{ type: 'colorpicker', label: 'Stop: Foreground color', id: 'stop_fg', default: combineRgb(255, 255, 255) },
					{ type: 'colorpicker', label: 'Stop: Background color', id: 'stop_bg', default: combineRgb(255, 0, 0) },
				],
				callback: (feedback) => {
					let tl = self.findTimeline(feedback.options.timelinename_feedback);
					if (!tl) return {};
					switch (parseInt(tl.timelineTransport)) {
						case 1:
							return { color: feedback.options.run_fg, bgcolor: feedback.options.run_bg };
						case 2:
							return { color: feedback.options.pause_fg, bgcolor: feedback.options.pause_bg };
						case 3:
							return { color: feedback.options.stop_fg, bgcolor: feedback.options.stop_bg };
					}
					return {};
				},
			},
			timeline_positions: {
				type: 'advanced',
				name: 'Change Text from Timeline Timecode',
				options: [timelineOption('timelinename_feedback', 'Timeline Name'), partOption],
				callback: (feedback) => {
					let tl = self.findTimeline(feedback.options.timelinename_feedback);
					if (!tl) return {};
					return { text: timecodePart(tl.timelinePositions, tl.fps, feedback.options.show_label) };
				},
			},
			timeline_countdowns: {
				type: 'advanced',
				name: 'Change Text from Timeline Countdown',
				options: [timelineOption('timelinename_feedback', 'Timeline Name'), partOption],
				callback: (feedback) => {
					let tl = self.findTimeline(feedback.options.timelinename_feedback);
					if (!tl) return {};
					return { text: timecodePart(tl.timelineCountdowns, tl.fps, feedback.options.show_label) };
				},
			},
			livesystem_state: {
				type: 'advanced',
				name: 'Change color from Live System State',
				options: [
					{
						type: 'dropdown',
						label: 'Live System',
						id: 'livesystem_state_name',
						default: 0,
						choices: self.CHOICES_LIVESYSTEMNAME,
					},
					{ type: 'colorpicker', label: 'Connected: Foreground color', id: 'connected_fg', default: combineRgb(255, 255, 255) },
					{ type: 'colorpicker', label: 'Connected: Background color', id: 'connected_bg', default: combineRgb(0, 200, 0) },
					{ type: 'colorpicker', label: 'Not Connected: Foreground color', id: 'disconnected_fg', default: combineRgb(255, 255, 255) },
					{ type: 'colorpicker', label: 'Not Connected: Background color', id: 'disconnected_bg', default: combineRgb(200, 0, 0) },
				],
				callback: (feedback) => {
					// a dead socket means we have no idea what the engine is doing, so never report connected
					if (self.isLiveSystemConnected(feedback.options.livesystem_state_name)) {
						return { color: feedback.options.connected_fg, bgcolor: feedback.options.connected_bg };
					}
					return { color: feedback.options.disconnected_fg, bgcolor: feedback.options.disconnected_bg };
				},
			},
		};
		Object.assign(feedbacks, self.statusFeedbacks(timelineOption));
		Object.assign(feedbacks, self.dialFeedbacks());
		self.setFeedbackDefinitions(feedbacks);
	},
};
