// Programming actions for PIXERA 25 and newer: fades to cues and timecode, cue editing,
// layer opacity/volume, clips, workspace and preview. Based on the work by desertdognl in PR #53.
//
// Every reply these actions wait for goes through pixera.request(), which gives each call its
// own id, so two presses in a row or several timelines at once never share state.
//
// Units, from the PIXERA API docs: cue times, wait, jump goal, blendToTime, startOpacityAnimation,
// clip times and createClipOnLayerAtTimeWithResource are in frames; applyCueWithName and
// applyCueWithNumberString take seconds; layer opacity/volume fades, endPreviewEdit and the
// general fade-to-time setting take milliseconds. The options here are always seconds.

const SELECTED = -1;

export default {
	programmingActions() {
		let self = this;

		// ---------- helpers ----------
		const px = () => {
			if (!self.pixera) throw new Error('Pixera not connected');
			return self.pixera;
		};
		const request = (method, params) => px().request(method, params);
		const send = (method, params) => px().sendParams(0, method, params || null);

		// the timeline dropdown can be "Selected Timeline", which means every timeline selected in Pixera
		const timelineHandles = (value) => {
			let handle = parseInt(value);
			if (handle === SELECTED) return (self.SELECTEDTIMELINES || []).slice();
			if (!handle) return [];
			return [handle];
		};
		const fpsOf = async (handle) => {
			let tl = self.findTimelineByHandle(handle);
			if (tl && Number(tl.fps) > 0) return Number(tl.fps);
			let attributes = await request('Pixera.Timelines.Timeline.getAttributes', { handle: handle });
			return Number(attributes && attributes.fps) || 25;
		};
		const layerHandle = async (path) => {
			let handle = await request('Pixera.Timelines.Layer.getInst', { instancePath: path });
			if (!handle) throw new Error('No layer at "' + path + '"');
			return handle;
		};
		const layerFps = async (layer) => fpsOf(await request('Pixera.Timelines.Layer.getTimeline', { handle: layer }));
		// cue handles come from the cue list the module already keeps; Pixera is asked only when it is not there yet
		const cueHandle = async (timeline, name) => {
			let cue = self.findCueByName(self.findTimelineByHandle(timeline), name);
			if (cue) return cue.handle;
			let handle = await request('Pixera.Timelines.Timeline.getCueFromName', { handle: timeline, name: name });
			if (!handle) throw new Error('No cue "' + name + '"');
			return handle;
		};
		const text = (value) => (value === undefined || value === null ? '' : String(value).trim());
		// empty means "use the time stored in Pixera"
		const optionalSeconds = (value) => {
			let t = text(value);
			if (t === '') return null;
			let n = parseFloat(t);
			if (isNaN(n) || n < 0) throw new Error('"' + t + '" is not a time in seconds');
			return n;
		};
		const number = (value, what) => {
			let n = parseFloat(value);
			if (isNaN(n)) throw new Error(what + ' "' + value + '" is not a number');
			return n;
		};
		const run = (name, fn) => async (event) => {
			try {
				await fn(event.options);
			} catch (e) {
				self.log('warn', name + ': ' + e.message);
			}
		};
		const forTimelines = async (value, fn) => {
			let handles = timelineHandles(value);
			if (handles.length === 0) throw new Error('No timeline selected');
			await Promise.all(handles.map(fn));
		};

		// ---------- shared options ----------
		const timelineChoices = (self.CHOICES_TIMELINENAME || []).filter((c) => c.label);
		const firstTimeline = timelineChoices.find((c) => c.id !== SELECTED);
		const timelineOption = {
			type: 'dropdown',
			label: 'Timeline',
			id: 'timeline',
			default: firstTimeline ? firstTimeline.id : SELECTED,
			choices: timelineChoices,
		};
		const cueNames = [];
		for (let tl of self.getTimelines()) {
			for (let cue of self.getTimelineCues(tl)) {
				if (cue.name && !cueNames.includes(cue.name)) cueNames.push(cue.name);
			}
		}
		const cueOption = {
			type: 'dropdown',
			label: 'Cue',
			id: 'cue',
			default: cueNames.length > 0 ? cueNames[0] : '',
			choices: cueNames.map((n) => ({ id: n, label: n })),
			allowCustom: true,
			tooltip: 'Pick a cue, or type its name. Switch to an expression to use a variable.',
		};
		const secondsOption = (id, label, tooltip, defaultValue) => ({
			type: 'textinput',
			label: label,
			id: id,
			default: defaultValue === undefined ? '' : defaultValue,
			tooltip: tooltip,
			useVariables: true,
		});
		const layerOption = {
			type: 'textinput',
			label: 'Layer path',
			id: 'layer',
			default: 'Timeline 1.Layer 1',
			tooltip: 'Timeline.Layer, or Timeline.Group.Layer from PIXERA 25.2.',
			useVariables: true,
		};
		const resourceOption = {
			type: 'textinput',
			label: 'Resource path',
			id: 'resource',
			default: 'Media/file.mov',
			tooltip: 'Folders separated by slashes, e.g. Media/Folder/file.mov.',
			useVariables: true,
		};
		const cueEditAction = (name, extraOptions, edit) => ({
			name: name,
			options: [timelineOption, cueOption, ...extraOptions],
			callback: run(name, async (opt) => {
				let cueName = text(opt.cue);
				if (!cueName) throw new Error('No cue chosen');
				await forTimelines(opt.timeline, async (timeline) => {
					let cue = await cueHandle(timeline, cueName);
					await edit(cue, opt, timeline);
				});
			}),
		});

		let actions = {};

		// ---------- fades and jumps ----------
		actions.fade_to_cue = {
			name: 'Fade to Cue',
			description: 'Jumps to a cue with a fade. An empty fade uses the fade stored on the cue.',
			options: [timelineOption, cueOption, secondsOption('seconds', 'Fade (seconds)', 'Empty uses the fade stored on the cue.')],
			callback: run('Fade to Cue', async (opt) => {
				let cueName = text(opt.cue);
				if (!cueName) throw new Error('No cue chosen');
				let seconds = optionalSeconds(opt.seconds);
				await forTimelines(opt.timeline, async (timeline) => {
					let params = { handle: timeline, name: cueName };
					if (seconds !== null) params.blendDuration = seconds;
					send('Pixera.Timelines.Timeline.applyCueWithName', params);
				});
			}),
		};

		actions.goto_cue_number = {
			name: 'Go to Cue Number',
			description: 'Jumps to a cue by its number, e.g. 1, 1.2 or 1.2.3.',
			options: [
				timelineOption,
				{ type: 'textinput', label: 'Cue number', id: 'number', default: '1', tooltip: '1, 1.2 or 1.2.3', useVariables: true },
				secondsOption('seconds', 'Fade (seconds)', 'Empty uses the fade stored on the cue.'),
			],
			callback: run('Go to Cue Number', async (opt) => {
				let numberStr = text(opt.number);
				if (!numberStr) throw new Error('No cue number');
				let seconds = optionalSeconds(opt.seconds);
				await forTimelines(opt.timeline, async (timeline) => {
					let params = { handle: timeline, numberStr: numberStr };
					if (seconds !== null) params.blendDuration = seconds;
					send('Pixera.Timelines.Timeline.applyCueWithNumberString', params);
				});
			}),
		};

		actions.fade_to_timecode = {
			name: 'Fade to Timecode',
			description: 'Fades the timeline to a time. Blend To Timecode does the same with the fade in frames.',
			options: [
				timelineOption,
				{ type: 'number', label: 'Hour', id: 'h', default: 0, min: 0, max: 99 },
				{ type: 'number', label: 'Minute', id: 'm', default: 0, min: 0, max: 59 },
				{ type: 'number', label: 'Second', id: 's', default: 0, min: 0, max: 59 },
				{ type: 'number', label: 'Frame', id: 'f', default: 0, min: 0, max: 999 },
				secondsOption('seconds', 'Fade (seconds)', 'Empty uses the default fade time set in Pixera.'),
			],
			callback: run('Fade to Timecode', async (opt) => {
				let seconds = optionalSeconds(opt.seconds);
				if (seconds === null) {
					let ms = await request('Pixera.Settings.SettingsGeneral.getFadeToTimeDuration');
					seconds = (Number(ms) || 0) / 1000;
				}
				await forTimelines(opt.timeline, async (timeline) => {
					let fps = await fpsOf(timeline);
					let goal = ((Number(opt.h) * 60 + Number(opt.m)) * 60 + Number(opt.s)) * fps + Number(opt.f);
					send('Pixera.Timelines.Timeline.blendToTime', {
						handle: timeline,
						goalTime: goal,
						blendDuration: seconds * fps,
					});
				});
			}),
		};

		actions.timeline_fade = {
			name: 'Timeline Fade',
			description: 'Fades the timeline opacity in or out. Timeline Fade Opacity does the same in frames.',
			options: [
				timelineOption,
				{
					type: 'dropdown',
					label: 'Direction',
					id: 'direction',
					default: 'in',
					choices: [
						{ id: 'in', label: 'Fade in (to 1)' },
						{ id: 'out', label: 'Fade out (to 0)' },
					],
				},
				secondsOption('seconds', 'Duration (seconds)', 'For a full fade from 0 to 1. A partial fade takes part of it.', '1'),
			],
			callback: run('Timeline Fade', async (opt) => {
				let seconds = optionalSeconds(opt.seconds) || 0;
				await forTimelines(opt.timeline, async (timeline) => {
					send('Pixera.Timelines.Timeline.startOpacityAnimation', {
						handle: timeline,
						fadeIn: opt.direction !== 'out',
						fullFadeDuration: seconds * (await fpsOf(timeline)),
					});
				});
			}),
		};

		actions.default_fade = {
			name: 'Default Fade Time',
			description: 'The fade Pixera uses when a fade to a time or cue has no fade of its own.',
			options: [{ type: 'number', label: 'Seconds', id: 'seconds', default: 1, min: 0, max: 3600, step: 0.1 }],
			callback: run('Default Fade Time', async (opt) => {
				let seconds = number(opt.seconds, 'Fade');
				send('Pixera.Settings.SettingsGeneral.setFadeToTimeDuration', {
					timeInMilliseconds: Math.round(seconds * 1000),
				});
			}),
		};

		// ---------- cue editing ----------
		actions.cue_rename = cueEditAction(
			'Rename Cue',
			[{ type: 'textinput', label: 'New name', id: 'new_name', default: '', useVariables: true }],
			async (cue, opt) => {
				let name = text(opt.new_name);
				if (!name) throw new Error('No new name');
				send('Pixera.Timelines.Cue.setName', { handle: cue, name: name });
			}
		);

		actions.cue_color = cueEditAction(
			'Recolor Cue',
			[{ type: 'colorpicker', label: 'Color', id: 'color', default: 0x6699cc }],
			async (cue, opt) => {
				let c = parseInt(opt.color) || 0;
				send('Pixera.Timelines.Cue.setColor', {
					handle: cue,
					red: (c >> 16) & 255,
					green: (c >> 8) & 255,
					blue: c & 255,
				});
			}
		);

		actions.cue_move = cueEditAction(
			'Move Cue',
			[
				{
					type: 'checkbox',
					label: 'To the playhead',
					id: 'at_playhead',
					default: true,
					disableAutoExpression: true,
				},
				Object.assign(secondsOption('seconds', 'Time (seconds)', 'Where the cue moves to.', '0'), {
					isVisibleExpression: '!$(options:at_playhead)',
				}),
			],
			async (cue, opt, timeline) => {
				let frames;
				if (opt.at_playhead) {
					frames = await request('Pixera.Timelines.Timeline.getCurrentTime', { handle: timeline });
				} else {
					frames = (optionalSeconds(opt.seconds) || 0) * (await fpsOf(timeline));
				}
				send('Pixera.Timelines.Cue.setTime', { handle: cue, time: Number(frames) });
			}
		);

		actions.cue_jump = cueEditAction(
			'Cue Jump Target',
			[
				{
					type: 'dropdown',
					label: 'Jump to',
					id: 'mode',
					default: 1,
					disableAutoExpression: true,
					choices: [
						{ id: 1, label: 'Time' },
						{ id: 2, label: 'Cue' },
						{ id: 0, label: 'None (no jump)' },
					],
				},
				Object.assign(secondsOption('seconds', 'Time (seconds)', 'The time the timeline jumps to.', '0'), {
					isVisibleExpression: '$(options:mode) == 1',
				}),
				{
					type: 'textinput',
					label: 'Goal cue name',
					id: 'goal',
					default: '',
					useVariables: true,
					isVisibleExpression: '$(options:mode) == 2',
				},
			],
			async (cue, opt, timeline) => {
				let mode = parseInt(opt.mode) || 0;
				if (mode !== 0) send('Pixera.Timelines.Cue.setOperation', { handle: cue, operation: 4 });
				send('Pixera.Timelines.Cue.setJumpMode', { handle: cue, jumpMode: mode });
				if (mode === 1) {
					let frames = (optionalSeconds(opt.seconds) || 0) * (await fpsOf(timeline));
					send('Pixera.Timelines.Cue.setJumpGoalTime', { handle: cue, time: frames });
				} else if (mode === 2) {
					let goal = text(opt.goal);
					if (!goal) throw new Error('No goal cue');
					send('Pixera.Timelines.Cue.setJumpGoalLabel', { handle: cue, jumpGoalLabel: goal });
				}
			}
		);

		actions.cue_wait = cueEditAction(
			'Cue Wait',
			[secondsOption('seconds', 'Wait (seconds)', 'How long the timeline waits at the cue before it is applied.', '1')],
			async (cue, opt, timeline) => {
				let frames = (optionalSeconds(opt.seconds) || 0) * (await fpsOf(timeline));
				send('Pixera.Timelines.Cue.setWaitDuration', { handle: cue, time: frames });
			}
		);

		actions.cue_remove = cueEditAction('Remove Cue', [], async (cue) => {
			send('Pixera.Timelines.Cue.removeThis', { handle: cue });
		});

		// ---------- layers and clips ----------
		actions.layer_opacity_fade = {
			name: 'Layer Opacity',
			description: 'Sets the opacity of a layer, with an optional fade.',
			options: [
				layerOption,
				{ type: 'number', label: 'Opacity (0 to 1)', id: 'opacity', default: 1, min: 0, max: 1, step: 0.01 },
				secondsOption('seconds', 'Fade (seconds)', 'Empty changes it at once.'),
			],
			callback: run('Layer Opacity', async (opt) => {
				let layer = await layerHandle(text(opt.layer));
				send('Pixera.Timelines.Layer.setOpacity', {
					handle: layer,
					value: number(opt.opacity, 'Opacity'),
					fadeTimeMs: Math.round((optionalSeconds(opt.seconds) || 0) * 1000),
				});
			}),
		};

		actions.layer_volume = {
			name: 'Layer Volume',
			description: 'Sets the volume of a layer, with an optional fade.',
			options: [
				layerOption,
				{ type: 'number', label: 'Volume (0 to 1)', id: 'volume', default: 1, min: 0, max: 1, step: 0.01 },
				secondsOption('seconds', 'Fade (seconds)', 'Empty changes it at once.'),
			],
			callback: run('Layer Volume', async (opt) => {
				let layer = await layerHandle(text(opt.layer));
				send('Pixera.Timelines.Layer.setVolume', {
					handle: layer,
					value: number(opt.volume, 'Volume'),
					fadeTimeMs: Math.round((optionalSeconds(opt.seconds) || 0) * 1000),
				});
			}),
		};

		actions.clip_resource = {
			name: 'Resource on Clip',
			description: 'Puts a resource on the clip under the playhead of a layer.',
			options: [
				layerOption,
				resourceOption,
				{ type: 'checkbox', label: 'Set the clip length to the resource', id: 'fit', default: false },
			],
			callback: run('Resource on Clip', async (opt) => {
				let path = text(opt.resource);
				let [layer, resource] = await Promise.all([
					layerHandle(text(opt.layer)),
					request('Pixera.Resources.Resource.getInst', { instancePath: path }),
				]);
				if (!resource) throw new Error('No resource at "' + path + '"');
				let [clip, resId] = await Promise.all([
					request('Pixera.Timelines.Layer.getClipCurrent', { handle: layer }),
					request('Pixera.Resources.Resource.getId', { handle: resource }),
				]);
				if (!clip) throw new Error('No clip under the playhead on "' + opt.layer + '"');
				send('Pixera.Timelines.Clip.assignResource', {
					handle: clip,
					resId: resId,
					setToResourceDuration: !!opt.fit,
				});
			}),
		};

		actions.clip_place = {
			name: 'Place Clip',
			description: 'Creates a clip with a resource on a layer, at the playhead or at a time.',
			options: [
				layerOption,
				resourceOption,
				{
					type: 'checkbox',
					label: 'At the playhead',
					id: 'at_playhead',
					default: true,
					disableAutoExpression: true,
				},
				Object.assign(secondsOption('seconds', 'Time (seconds)', 'Where the clip starts.', '0'), {
					isVisibleExpression: '!$(options:at_playhead)',
				}),
			],
			callback: run('Place Clip', async (opt) => {
				let path = text(opt.layer);
				let layer = await layerHandle(path);
				let time;
				if (opt.at_playhead) {
					let timeline = await request('Pixera.Timelines.Layer.getTimeline', { handle: layer });
					time = await request('Pixera.Timelines.Timeline.getCurrentTime', { handle: timeline });
				} else {
					time = (optionalSeconds(opt.seconds) || 0) * (await layerFps(layer));
				}
				send('Pixera.Compound.createClipOnLayerAtTimeWithResource', {
					layerPath: path,
					time: Number(time),
					resourcePath: text(opt.resource),
				});
			}),
		};

		actions.clip_duration = {
			name: 'Clip Duration',
			description: 'Changes the length of the clip under the playhead of a layer.',
			options: [
				layerOption,
				{
					type: 'dropdown',
					label: 'Change',
					id: 'mode',
					default: 'set',
					disableAutoExpression: true,
					choices: [
						{ id: 'set', label: 'Set length (seconds)' },
						{ id: 'add', label: 'Add frames' },
					],
				},
				Object.assign(secondsOption('seconds', 'Length (seconds)', 'The new length of the clip.', '10'), {
					isVisibleExpression: "$(options:mode) == 'set'",
				}),
				{
					type: 'number',
					label: 'Frames to add',
					id: 'frames',
					default: 0,
					min: -1000000,
					max: 1000000,
					tooltip: 'Negative shortens the clip.',
					isVisibleExpression: "$(options:mode) == 'add'",
				},
			],
			callback: run('Clip Duration', async (opt) => {
				let layer = await layerHandle(text(opt.layer));
				let clip = await request('Pixera.Timelines.Layer.getClipCurrent', { handle: layer });
				if (!clip) throw new Error('No clip under the playhead on "' + opt.layer + '"');
				let frames;
				if (opt.mode === 'add') {
					let current = await request('Pixera.Timelines.Clip.getDuration', { handle: clip });
					frames = Number(current) + number(opt.frames, 'Frames');
				} else {
					frames = (optionalSeconds(opt.seconds) || 0) * (await layerFps(layer));
				}
				if (frames < 1) throw new Error('A clip needs to be at least 1 frame long');
				send('Pixera.Timelines.Clip.setDuration', { handle: clip, duration: frames });
			}),
		};

		// ---------- workspace and preview ----------
		actions.workspace = {
			name: 'Workspace',
			description: 'Switches the Pixera workspace.',
			options: [
				{
					type: 'dropdown',
					label: 'Workspace',
					id: 'mode',
					default: 'toggle',
					choices: [
						{ id: 'toggle', label: 'Toggle inner / outer compositing' },
						{ id: '3', label: 'Compositing (outer)' },
						{ id: '4', label: 'Compositing (inner)' },
						{ id: '1', label: 'Screens' },
						{ id: '2', label: 'Mapping' },
					],
				},
			],
			callback: run('Workspace', async (opt) => {
				let mode = opt.mode;
				if (mode === 'toggle') {
					let current = await request('Pixera.Ui.getAppMode');
					mode = Number(current) === 3 ? 4 : 3;
				}
				send('Pixera.Ui.setAppMode', { mode: parseInt(mode) });
			}),
		};

		actions.preview_camera = {
			name: 'Preview Camera',
			description: 'Selects one of the first five preview cameras, like keys 1 to 5.',
			options: [
				{
					type: 'dropdown',
					label: 'Camera',
					id: 'camera',
					default: 0,
					choices: [0, 1, 2, 3, 4].map((i) => ({ id: i, label: String(i + 1) })),
				},
			],
			callback: run('Preview Camera', async (opt) => {
				send('Pixera.Ui.PreviewCameras.selectPreviewCameraByIndex', { index: parseInt(opt.camera) || 0 });
			}),
		};

		actions.preview_edit = {
			name: 'Preview Edit',
			description: 'Enters or leaves preview edit mode on a timeline.',
			options: [
				timelineOption,
				{
					type: 'dropdown',
					label: 'Action',
					id: 'what',
					default: 'enter',
					disableAutoExpression: true,
					choices: [
						{ id: 'enter', label: 'Enter edit mode at the playhead' },
						{ id: 'back', label: 'Leave, back to the playhead' },
						{ id: 'take', label: 'Leave, playhead fades to the edit time' },
					],
				},
				Object.assign(secondsOption('seconds', 'Fade (seconds)', 'Empty uses the fade set in Pixera.'), {
					isVisibleExpression: "$(options:what) == 'take'",
				}),
			],
			callback: run('Preview Edit', async (opt) => {
				await forTimelines(opt.timeline, async (timeline) => {
					if (opt.what === 'enter') {
						let now = await request('Pixera.Timelines.Timeline.getCurrentTime', { handle: timeline });
						send('Pixera.Timelines.Timeline.startPreviewEdit', { handle: timeline, goalTime: Number(now) });
						return;
					}
					let params = { handle: timeline, moveToPreview: opt.what === 'take' };
					let seconds = opt.what === 'take' ? optionalSeconds(opt.seconds) : null;
					if (seconds !== null) params.blendDurationInMs = Math.round(seconds * 1000);
					send('Pixera.Timelines.Timeline.endPreviewEdit', params);
				});
			}),
		};

		// ---------- outputs ----------
		actions.outputs_active = {
			name: 'Outputs Active',
			description: 'Turns all assigned outputs on (F5) or off (Shift+Esc).',
			options: [
				{
					type: 'dropdown',
					label: 'Outputs',
					id: 'active',
					default: 'on',
					choices: [
						{ id: 'on', label: 'On (F5)' },
						{ id: 'off', label: 'Off (Shift+Esc)' },
					],
				},
			],
			callback: run('Outputs Active', async (opt) => {
				send('Pixera.Session.setAllAssignedOutputs', { active: opt.active === 'on' });
			}),
		};

		actions.testpattern = {
			name: 'Test Pattern',
			options: [{ type: 'checkbox', label: 'Show', id: 'show', default: true }],
			callback: run('Test Pattern', async (opt) => {
				send('Pixera.Ui.setDisplayTestpattern', { display: !!opt.show });
			}),
		};

		actions.on_screen_stats = {
			name: 'On-Screen Statistics (toggle)',
			options: [],
			callback: run('On-Screen Statistics', async () => {
				send('Pixera.Session.toggleOnScreenStats');
			}),
		};

		return actions;
	},
};
