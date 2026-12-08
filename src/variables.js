// Shared state helpers, variable definitions and live variable updates.
// Mixed into the instance like actions/feedbacks, so `this` is the instance.

const TRANSPORT_LABELS = { 1: 'Play', 2: 'Pause', 3: 'Stop' };
const REFRESH_DEBOUNCE = 250;

export default {
	// ---------- lookups ----------
	// real timelines only (the "Selected Timeline" pseudo entry -1 is never stored here)
	getTimelines() {
		return (this.CHOICES_TIMELINEFEEDBACK || []).filter((tl) => tl.handle != -1);
	},
	findTimelineByHandle(handle) {
		return this.getTimelines().find((tl) => tl.handle == handle);
	},
	findTimelineByName(name) {
		if (name === undefined || name === null || name === '') return undefined;
		return this.getTimelines().find((tl) => tl.name == name);
	},
	// feedback options hold either a timeline handle (rename-safe, current
	// dropdown) or a timeline name (typed by hand, or older buttons)
	findTimeline(value) {
		if (value === undefined || value === null || value === '') return undefined;
		return this.findTimelineByHandle(value) || this.findTimelineByName(value);
	},
	getTimelineChoices() {
		return this.getTimelines()
			.filter((tl) => tl.nameKnown)
			.map((tl) => ({ id: String(tl.handle), label: tl.name }));
	},
	getTimelineCues(tl) {
		if (!tl || !tl.cues) return [];
		return tl.cues.map((h) => this.CUES[h]).filter((c) => c !== undefined);
	},
	findCueByName(tl, cueName) {
		return this.getTimelineCues(tl).find((c) => c.name == cueName);
	},

	// ---------- formatting ----------
	slugify(name) {
		return String(name)
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '_')
			.replace(/^_+|_+$/g, '');
	},
	splitFrames(frames, fps) {
		let f = Math.max(0, Math.floor(Number(frames) || 0));
		let rate = Math.round(Number(fps) || 0);
		if (rate <= 0) rate = 60;
		let hours = Math.floor(f / (3600 * rate));
		let minutes = Math.floor(f / (60 * rate)) % 60;
		let seconds = Math.floor(f / rate) % 60;
		let rest = f % rate;
		return { hours, minutes, seconds, frames: rest };
	},
	formatTimecode(frames, fps) {
		const two = (v) => (v < 10 ? '0' : '') + v;
		let t = this.splitFrames(frames, fps);
		return two(t.hours) + ':' + two(t.minutes) + ':' + two(t.seconds) + ':' + two(t.frames);
	},
	// drops leading zero hours/minutes: 00:00:18:12 -> 18:12, 00:02:18:12 -> 02:18:12
	formatTimecodeShort(frames, fps) {
		const two = (v) => (v < 10 ? '0' : '') + v;
		let t = this.splitFrames(frames, fps);
		let tail = two(t.seconds) + ':' + two(t.frames);
		if (t.hours > 0) return t.hours + ':' + two(t.minutes) + ':' + tail;
		if (t.minutes > 0) return two(t.minutes) + ':' + tail;
		return tail;
	},
	transportLabel(value) {
		return TRANSPORT_LABELS[parseInt(value)] || '';
	},
	isLiveSystemConnected(handle) {
		if (this.PIXERA_LINK_UP !== true) return false;
		let state = this.LIVESYSTEM_STATE[handle];
		// normalize: lowercase, strip non-letters ("Engine Closed" -> "engineclosed")
		let normalized = typeof state === 'string' ? state.toLowerCase().replace(/[^a-z]/g, '') : '';
		// api rev 481 reports "Engine Opened"/"Engine Closed"; other revisions use Connected/NotConnected
		let offline = ['engineclosed', 'notconnected', 'disconnected', 'notavailable', 'offline', 'closed'];
		let online = ['engineopened', 'connected', 'opened', 'online', 'running'];
		return (
			!offline.some((m) => normalized.indexOf(m) !== -1) && online.some((m) => normalized.indexOf(m) !== -1)
		);
	},

	// ---------- cue state ----------
	// Works out the current and next cue of a timeline. With a known play position
	// (polling on) both come from the position; otherwise the last applied cue
	// (pushed by Pixera) is current and the one after it is next.
	recomputeCueState(tl) {
		if (!tl) return false;
		let cues = this.getTimelineCues(tl).filter((c) => typeof c.time === 'number');
		let current = tl.currentCue;
		let next = null;
		if (tl.positionKnown) {
			let pos = Number(tl.timelinePositions) || 0;
			let cur = null;
			for (let c of cues) {
				if (c.time <= pos + 0.001) cur = c;
				else if (next === null) next = c;
			}
			// a cue that was just applied wins until the position moves past it
			let applied = this.CUES[tl.currentCue];
			if (!(applied && applied.timeline == tl.handle && cur && applied.time == cur.time)) {
				current = cur ? cur.handle : null;
			}
			next = next ? next.handle : null;
		} else {
			let idx = cues.findIndex((c) => c.handle == current);
			if (idx !== -1 && idx + 1 < cues.length) next = cues[idx + 1].handle;
			else if (idx === -1 && cues.length > 0 && current == null) next = cues[0].handle;
		}
		let changed = tl.currentCue !== current || tl.nextCue !== next;
		tl.currentCue = current;
		tl.nextCue = next;
		return changed;
	},

	// ---------- variables ----------
	// assigns each timeline / live system a stable, unique variable prefix
	assignVariableIds() {
		let used = {};
		let unique = (base) => {
			let id = base;
			let n = 2;
			while (used[id]) id = base + '_' + n++;
			used[id] = true;
			return id;
		};
		for (let tl of this.getTimelines()) {
			if (!tl.nameKnown) {
				tl.varId = undefined;
				continue;
			}
			tl.varId = 'tl_' + unique(this.slugify(tl.name) || 'timeline');
			// fixed per timeline: survives renames and reordering
			tl.idVarId = 'tl_' + tl.handle;
		}
		this.LIVESYSTEM_VARIDS = {};
		for (let ls of this.CHOICES_LIVESYSTEMNAME || []) {
			if (!ls.label) continue;
			this.LIVESYSTEM_VARIDS[ls.id] = 'ls_' + unique(this.slugify(ls.label) || 'livesystem');
		}
	},
	initVariableDefinitions() {
		this.assignVariableIds();
		let defs = [
			{ variableId: 'connected', name: 'Connected to Pixera (true/false)' },
			{ variableId: 'api_revision', name: 'Pixera API revision' },
			{ variableId: 'timeline_count', name: 'Number of timelines' },
			{ variableId: 'selected_timeline', name: 'Name(s) of the selected timeline(s)' },
			{ variableId: 'workspace', name: 'Pixera workspace shown (Screens, Mapping, Compositing ...)' },
		];
		const timelineDefs = (prefix, n) => [
			{ variableId: prefix + '_name', name: n + ': name' },
			{ variableId: prefix + '_state', name: n + ': transport state (Play/Pause/Stop)' },
			{ variableId: prefix + '_state_id', name: n + ': transport state (1 Play, 2 Pause, 3 Stop)' },
			{ variableId: prefix + '_timecode', name: n + ': current timecode HH:MM:SS:FF' },
			{ variableId: prefix + '_timecode_short', name: n + ': current timecode without leading zero hours/minutes' },
			{ variableId: prefix + '_frames', name: n + ': current position in frames' },
			{ variableId: prefix + '_countdown', name: n + ': countdown HH:MM:SS:FF' },
			{ variableId: prefix + '_countdown_short', name: n + ': countdown without leading zero hours/minutes' },
			{ variableId: prefix + '_cue', name: n + ': current cue name' },
			{ variableId: prefix + '_cue_number', name: n + ': current cue number' },
			{ variableId: prefix + '_next_cue', name: n + ': next cue name' },
			{ variableId: prefix + '_next_cue_number', name: n + ': next cue number' },
			{ variableId: prefix + '_cue_count', name: n + ': number of cues' },
			{ variableId: prefix + '_opacity', name: n + ': opacity (0-1)' },
			{ variableId: prefix + '_fps', name: n + ': frames per second' },
			{ variableId: prefix + '_countdown_kind', name: n + ': what the countdown counts (to cue / cue wait)' },
			{ variableId: prefix + '_preview_edit', name: n + ': preview edit (Off / On (Play|Pause|Stop))' },
		];
		for (let tl of this.getTimelines()) {
			if (!tl.varId) continue;
			defs.push(...timelineDefs(tl.varId, tl.name));
		}
		for (let tl of this.getTimelines()) {
			if (!tl.idVarId) continue;
			defs.push(...timelineDefs(tl.idVarId, tl.name + ' (by ID)'));
		}
		defs.push(...timelineDefs('selected_timeline', 'Selected timeline'), {
			variableId: 'selected_timeline_zoom',
			name: 'Selected timeline: zoom factor',
		});
		defs.push({ variableId: 'selected_timeline_handle', name: 'Selected timeline: Pixera handle' });
		for (let ls of this.CHOICES_LIVESYSTEMNAME || []) {
			let varId = this.LIVESYSTEM_VARIDS[ls.id];
			if (!varId) continue;
			defs.push(
				{ variableId: varId + '_state', name: 'Live system ' + ls.label + ': state' },
				{ variableId: varId + '_connected', name: 'Live system ' + ls.label + ': connected (true/false)' }
			);
		}
		defs = defs.concat(this.dialVariableDefinitions());
		this.VARIABLE_CACHE = {};
		// base 2.x takes the definitions as an object keyed by variable id
		let definitions = {};
		for (let def of defs) definitions[def.variableId] = { name: def.name };
		this.setVariableDefinitions(definitions);
		this.updateAllVariables();
	},
	// only sends values that changed since the last call
	setVars(values) {
		if (!this.VARIABLE_CACHE) this.VARIABLE_CACHE = {};
		let changed = {};
		let any = false;
		for (let key in values) {
			let v = values[key] === undefined || values[key] === null ? '' : values[key];
			if (this.VARIABLE_CACHE[key] !== v) {
				this.VARIABLE_CACHE[key] = v;
				changed[key] = v;
				any = true;
			}
		}
		if (any) this.setVariableValues(changed);
	},
	timelineVariableValues(tl) {
		if (!tl || !tl.varId) return {};
		let values = this.timelineValuesFor(tl, tl.varId);
		if (tl.idVarId) Object.assign(values, this.timelineValuesFor(tl, tl.idVarId));
		return values;
	},
	timelineValuesFor(tl, p) {
		let cur = this.CUES[tl.currentCue];
		let next = this.CUES[tl.nextCue];
		let opacity = tl.opacity === undefined || tl.opacity === null ? '' : Math.round(Number(tl.opacity) * 1000) / 1000;
		let values = {};
		values[p + '_name'] = tl.name;
		values[p + '_state'] = this.transportLabel(tl.timelineTransport);
		values[p + '_state_id'] = parseInt(tl.timelineTransport) || 0;
		values[p + '_timecode'] = tl.positionKnown ? this.formatTimecode(tl.timelinePositions, tl.fps) : '';
		values[p + '_timecode_short'] = tl.positionKnown ? this.formatTimecodeShort(tl.timelinePositions, tl.fps) : '';
		values[p + '_countdown_short'] = tl.countdownKnown ? this.formatTimecodeShort(tl.timelineCountdowns, tl.fps) : '';
		values[p + '_frames'] = tl.positionKnown ? Math.floor(Number(tl.timelinePositions) || 0) : '';
		values[p + '_countdown'] = tl.countdownKnown ? this.formatTimecode(tl.timelineCountdowns, tl.fps) : '';
		values[p + '_cue'] = cur ? cur.name : '';
		values[p + '_cue_number'] = cur ? cur.numberFormatted : '';
		values[p + '_next_cue'] = next ? next.name : '';
		values[p + '_next_cue_number'] = next ? next.numberFormatted : '';
		values[p + '_cue_count'] = tl.cues ? tl.cues.length : 0;
		values[p + '_opacity'] = opacity;
		values[p + '_fps'] = tl.fps || '';
		values[p + '_countdown_kind'] = this.countdownKind(tl);
		values[p + '_preview_edit'] = this.previewEditLabel(tl);
		return values;
	},
	// the selected_timeline_* variables follow the first timeline selected in Pixera
	selectedTimelineValues() {
		let handle = (this.SELECTEDTIMELINES || [])[0];
		let tl = this.findTimelineByHandle(handle);
		let values = this.timelineValuesFor(tl || {}, 'selected_timeline');
		if (!tl) for (let key in values) values[key] = '';
		values.selected_timeline_handle = tl ? String(handle) : '';
		values.selected_timeline_zoom = tl ? this.displayValue('timeline:' + handle + ':zoom') : '';
		return values;
	},
	updateTimelineVariables(tl) {
		let values = this.timelineVariableValues(tl);
		if (tl && tl.handle == (this.SELECTEDTIMELINES || [])[0]) Object.assign(values, this.selectedTimelineValues());
		this.setVars(values);
	},
	updateLiveSystemVariables() {
		let values = {};
		for (let ls of this.CHOICES_LIVESYSTEMNAME || []) {
			let varId = (this.LIVESYSTEM_VARIDS || {})[ls.id];
			if (!varId) continue;
			let state = this.LIVESYSTEM_STATE[ls.id];
			values[varId + '_state'] = typeof state === 'string' ? state : '';
			values[varId + '_connected'] = this.isLiveSystemConnected(ls.id) ? 'true' : 'false';
		}
		this.setVars(values);
	},
	updateSelectedTimelineVariable() {
		let names = (this.SELECTEDTIMELINES || [])
			.map((h) => this.findTimelineByHandle(h))
			.filter((tl) => tl && tl.nameKnown)
			.map((tl) => tl.name);
		this.setVars(Object.assign({ selected_timeline: names.join(', ') }, this.selectedTimelineValues()));
	},
	updateAllVariables() {
		let values = {
			connected: this.PIXERA_LINK_UP === true ? 'true' : 'false',
			api_revision: this.VERSION !== undefined ? this.VERSION : '',
			timeline_count: this.getTimelines().length,
			workspace: this.workspaceLabel(this.APP_MODE),
		};
		for (let tl of this.getTimelines()) {
			Object.assign(values, this.timelineVariableValues(tl));
		}
		this.setVars(values);
		this.updateLiveSystemVariables();
		this.updateSelectedTimelineVariable();
		this.setVars(this.dialVariableValues());
	},

	// ---------- definition refresh ----------
	// discovery fires many small replies; rebuild actions/feedbacks/presets/variables once they settle
	scheduleRefresh() {
		if (this.refreshTimer) clearTimeout(this.refreshTimer);
		this.refreshTimer = setTimeout(() => {
			this.refreshTimer = undefined;
			this.refreshDefinitions();
		}, REFRESH_DEBOUNCE);
	},
	refreshDefinitions() {
		for (let tl of this.getTimelines()) this.recomputeCueState(tl);
		this.updateActions();
		this.initFeedbacks();
		this.initVariableDefinitions();
		this.initPresets();
		this.checkAllFeedbacks();
	},
	cancelRefresh() {
		if (this.refreshTimer) clearTimeout(this.refreshTimer);
		this.refreshTimer = undefined;
	},
};
