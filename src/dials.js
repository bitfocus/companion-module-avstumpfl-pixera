import { combineRgb } from '@companion-module/base';

// reply ids used by the dial requests, handled in Pixera.processReceivedData before its own ids;
// the dials use 100-119 (opacity 103/104, transform 105-110), Pixera.js stays below 100
const ID_TIMELINE_GETLAYERS = 100;
const ID_LAYER_GETNAME = 101;
const ID_TIMELINE_GETLAYERSSELECTED = 102;
// a selection request that got no reply by then is sent again
const SELECTION_RETRY = 1000;

// dropdown id for "whatever is selected in Pixera"
const SELECTED = -1;
// the selected timelines are polled every 100ms; their selected layers don't need to be asked that often
const SELECTION_POLL_INTERVAL = 250;
const DIAL_GROUP = 'Dials (Stream Deck+)';
const DISPLAY_GROUP = 'Displays (Stream Deck+)';
const COARSE_STYLE = { color: combineRgb(0, 0, 0), bgcolor: combineRgb(255, 140, 0) };

// a poll reply that left Pixera before our last set would snap the value back,
// so ignore replies for this long after we changed a value ourselves
const LOCAL_CHANGE_HOLD = 1000;
// polling can run every 50ms, dial values don't need to be asked that often
const POLL_MIN_INTERVAL = 250;

// fast turning multiplies the step by how quickly the ticks of a dial come in (the surface may drop
// ticks when turning fast, so the speed is taken from the time between them): ticks ACCEL_FAST
// apart get ACCEL_MAX, ACCEL_SLOW and slower none, with a curve in between that keeps slow
// turns precise
const ACCEL_FAST = 30;
const ACCEL_SLOW = 250;
const ACCEL_MAX = 3;

// a dial tick only moves the target; the value sent to Pixera follows it smoothly, FADE_FRAME ms
// per update, and trails a steady turn by about FADE_TIME seconds (critically damped, no overshoot)
const FADE_FRAME = 20;
const FADE_TIME = 0.08;

const SENSITIVITY_CHOICES = [
	{ id: 'toggle', label: 'Toggle fine/coarse' },
	{ id: 'fine', label: 'Fine' },
	{ id: 'coarse', label: 'Coarse' },
];

// what a dial_value feedback shows, and the dial action that changes it
const VALUE_TARGETS = [
	{ id: 'layer_opacity', label: 'Layer Opacity', short: 'Opacity', action: 'layer_opacity_adjust' },
	{ id: 'timeline_opacity', label: 'Timeline Opacity', short: 'Opacity', action: 'timeline_opacity_adjust' },
	{ id: 'position', label: 'Layer Position', short: 'Pos', action: 'layer_position_adjust' },
	{ id: 'scale', label: 'Layer Size (Scale)', short: 'Size', action: 'layer_scale_adjust' },
	{ id: 'rotation', label: 'Layer Rotation', short: 'Rot', action: 'layer_rotation_adjust' },
];

function safeId(name) {
	return (name + '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '_')
		.replace(/^_+|_+$/g, '');
}

// shared by the opacity and transform dials: discovery of timelines and layers,
// fine/coarse sensitivity, value caching, variables and Stream Deck+ presets
export default {
	LOCAL_CHANGE_HOLD: LOCAL_CHANGE_HOLD,

	safeId: safeId,

	initDialSensitivity() {
		let self = this;
		//dial name -> 'fine' | 'coarse', kept across reconnects
		self.DIAL_SENSITIVITY = {};
	},

	resetDialState() {
		let self = this;
		//timeline handle -> layer handles, filled from Pixera.Timelines.Timeline.getLayers
		self.TIMELINE_LAYERS = {};
		//layer handle -> {name, timeline}
		self.LAYER_INFO = {};
		self.DIAL_LAST_POLL = 0;
		//timeline handle -> {waiting: [fn], sentAt}
		self.LAYER_SELECTION = {};
		//timeline handle -> layer handles last reported as selected, for the selection variables
		self.SELECTED_LAYERS_BY_TIMELINE = {};
		//first selected layer, its values are shown in the selected_* variables
		self.SELECTED_FIRST = null;
		self.SELECTION_LAST_POLL = 0;
		self.SELECTION_LAST_TIMELINES = null;
		self.stopFades();
		self.resetOpacityState();
		self.resetTransformState();
	},

	getDialActions() {
		let self = this;
		let actions = {};
		actions.dial_sensitivity = {
			name: 'Dial Sensitivity (Fine/Coarse)',
			description:
				'Put this on the press of a Stream Deck+ dial to switch its steps between fine and coarse',
			options: [
				{
					type: 'textinput',
					label: 'Dial Name (same as in the dial actions)',
					id: 'dial',
					default: 'dial1',
				},
				{
					type: 'dropdown',
					label: 'Sensitivity',
					id: 'sensitivity',
					default: 'toggle',
					choices: SENSITIVITY_CHOICES,
				},
			],
			subscribe: (action) => self.registerDial(action.options.dial),
			callback: async (event) => {
				let dial = (event.options.dial + '').trim();
				if (!dial) return;
				let current = self.DIAL_SENSITIVITY[dial] || 'fine';
				let next = event.options.sensitivity;
				if (next == 'toggle') next = current == 'fine' ? 'coarse' : 'fine';
				self.registerDial(dial);
				self.DIAL_SENSITIVITY[dial] = next;
				let values = {};
				values[self.dialVariableId(dial)] = next;
				self.setVariableValues(values);
				self.checkFeedbacks('dial_coarse', 'dial_value');
			},
		};
		Object.assign(actions, self.getOpacityActions(), self.getTransformActions());
		return actions;
	},

	getDialFeedbacks() {
		let self = this;
		return Object.assign(
			{
				dial_coarse: {
					type: 'boolean',
					name: 'Dial Sensitivity is Coarse',
					description: 'Change the button style while a dial uses its coarse step',
					defaultStyle: COARSE_STYLE,
					options: [
						{
							type: 'textinput',
							label: 'Dial Name (same as in the dial actions)',
							id: 'dial',
							default: 'dial1',
						},
					],
					callback: (feedback) => self.DIAL_SENSITIVITY[(feedback.options.dial + '').trim()] == 'coarse',
				},
				dial_value: {
					type: 'advanced',
					name: 'Dial Value (text for this button)',
					description:
						'Shows the current value of one timeline/layer parameter on this button, with the fine/coarse step of its dial',
					options: [
						{
							type: 'dropdown',
							label: 'Value',
							id: 'target',
							default: 'layer_opacity',
							choices: VALUE_TARGETS.map((target) => ({ id: target.id, label: target.label })),
							// the fields below show or hide by it
							disableAutoExpression: true,
						},
						...self.timelineLayerOptions("$(options:target) != 'timeline_opacity'"),
						{
							type: 'dropdown',
							label: 'Axis',
							id: 'axis',
							default: 'X',
							choices: [
								{ id: 'X', label: 'X' },
								{ id: 'Y', label: 'Y' },
								{ id: 'Z', label: 'Z' },
								{ id: 'all', label: 'X and Y (size)' },
							],
							isVisibleExpression:
								"$(options:target) == 'position' || $(options:target) == 'scale' || $(options:target) == 'rotation'",
						},
						{
							type: 'textinput',
							label: 'First Line (empty: layer or timeline name)',
							id: 'label',
							default: '',
						},
						{
							type: 'textinput',
							label: 'Dial Name (shows fine/coarse, empty: hide)',
							id: 'dial',
							default: 'dial1',
						},
					],
					callback: (feedback) => ({ text: self.dialValueText(feedback.options) }),
				},
			},
			self.getOpacityFeedbacks()
		);
	},

	// options for increase/decrease: one step for fine, one for coarse, and the dial they follow
	// (the action's mode dropdown needs disableAutoExpression for this)
	stepOptions(unit, fineDefault, coarseDefault) {
		let isStep = "$(options:mode) == 'increase' || $(options:mode) == 'decrease'";
		return [
			{
				type: 'number',
				label: 'Fine Step' + unit,
				id: 'step_fine',
				default: fineDefault,
				min: 0,
				max: 100000,
				step: 0.001,
				isVisibleExpression: isStep,
			},
			{
				type: 'number',
				label: 'Coarse Step' + unit,
				id: 'step_coarse',
				default: coarseDefault,
				min: 0,
				max: 100000,
				step: 0.001,
				isVisibleExpression: isStep,
			},
			{
				type: 'textinput',
				label: 'Dial Name (for Fine/Coarse switching)',
				id: 'dial',
				default: 'dial1',
				isVisibleExpression: isStep,
			},
		];
	},

	// the step for the dial's current sensitivity, fine unless switched to coarse
	currentStep(opt) {
		let self = this;
		let dial = (opt.dial + '').trim();
		let coarse = dial && self.DIAL_SENSITIVITY[dial] == 'coarse';
		let step = parseFloat(coarse ? opt.step_coarse : opt.step_fine);
		if (isNaN(step)) step = parseFloat(opt.step); //actions saved before fine/coarse existed
		return (Math.abs(step) || 0) * self.accelerationFactor(opt);
	},

	// how many steps one tick is worth right now
	accelerationFactor(opt) {
		let self = this;
		if (!self.DIAL_ACCEL) self.DIAL_ACCEL = {};
		let key = (opt.dial + '').trim() || 'default';
		let now = Date.now();
		let state = self.DIAL_ACCEL[key];
		let gap = state ? now - state.at : Infinity;
		if (!state || state.mode != opt.mode || gap >= ACCEL_SLOW) {
			// first tick, a pause or a change of direction starts slow again
			state = self.DIAL_ACCEL[key] = { mode: opt.mode, gap: ACCEL_SLOW };
		} else {
			// smoothed over the last ticks so the speed doesn't jump around
			state.gap = (state.gap + gap) / 2;
		}
		state.at = now;
		let speed = Math.min(1, Math.max(0, (ACCEL_SLOW - state.gap) / (ACCEL_SLOW - ACCEL_FAST)));
		// whole multiples keep pixel and degree steps on whole numbers
		return Math.round(1 + (ACCEL_MAX - 1) * speed * speed);
	},

	// moves what Pixera gets from `from` towards `target`; a fade already running for this key keeps
	// its current value and speed and just heads for the new target, so ticks that come in while
	// turning blend into one movement. apply(value) sends one value, flush (optional, called once
	// per frame for all fades sharing it) sends what apply collected. precision: when it is done.
	fadeTo(key, from, target, precision, apply, flush) {
		let self = this;
		let fade = self.DIAL_FADES[key];
		if (!fade) {
			if (from == null || Math.abs(target - from) <= precision) {
				// nothing to fade: send the value right away
				apply(target);
				if (flush) flush();
				return;
			}
			fade = self.DIAL_FADES[key] = { value: from, velocity: 0 };
		}
		fade.target = target;
		fade.precision = precision;
		fade.apply = apply;
		fade.flush = flush;
		if (!self.DIAL_FADE_TIMER) {
			self.DIAL_FADE_LAST = Date.now();
			self.DIAL_FADE_TIMER = setInterval(() => self.fadeFrame(), FADE_FRAME);
			// the first step goes out right after this tick (and its x/y partner) instead of a frame later
			setImmediate(() => {
				if (self.DIAL_FADE_TIMER) self.fadeFrame(FADE_FRAME / 1000);
			});
		}
	},

	// a set value replaces whatever the dial was fading to
	cancelFade(key) {
		let self = this;
		delete self.DIAL_FADES[key];
	},

	stopFades() {
		let self = this;
		clearInterval(self.DIAL_FADE_TIMER);
		self.DIAL_FADE_TIMER = null;
		self.DIAL_FADES = {};
	},

	fadeFrame(dt) {
		let self = this;
		let now = Date.now();
		if (dt == null) dt = Math.min(0.1, Math.max(0.001, (now - self.DIAL_FADE_LAST) / 1000));
		self.DIAL_FADE_LAST = now;
		let omega = 2 / FADE_TIME;
		let x = omega * dt;
		let decay = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
		let flushes = [];
		for (let key in self.DIAL_FADES) {
			let fade = self.DIAL_FADES[key];
			// critically damped spring towards the target, the speed carries over when the target moves
			let change = fade.value - fade.target;
			let temp = (fade.velocity + omega * change) * dt;
			fade.velocity = (fade.velocity - omega * temp) * decay;
			let value = fade.target + (change + temp) * decay;
			let passed = change < 0 ? value > fade.target : value < fade.target;
			if (passed || Math.abs(value - fade.target) <= fade.precision) {
				value = fade.target;
				delete self.DIAL_FADES[key];
			}
			fade.value = value;
			fade.apply(value);
			if (fade.flush && !flushes.includes(fade.flush)) flushes.push(fade.flush);
		}
		for (let i = 0; i < flushes.length; i++) flushes[i]();
		if (Object.keys(self.DIAL_FADES).length == 0) {
			clearInterval(self.DIAL_FADE_TIMER);
			self.DIAL_FADE_TIMER = null;
		}
	},

	registerDial(dial) {
		let self = this;
		dial = (dial + '').trim();
		if (!dial || self.DIAL_SENSITIVITY[dial]) return;
		self.DIAL_SENSITIVITY[dial] = 'fine';
		self.scheduleDialRefresh();
	},

	dialVariableId(dial) {
		return 'dial_' + safeId(dial) + '_sensitivity';
	},

	// timelines whose name is known, without the "Selected Timeline" entry
	dialTimelineChoices() {
		let self = this;
		return self
			.getTimelines()
			.filter((timeline) => timeline.nameKnown)
			.map((timeline) => ({ id: timeline.handle, label: timeline.name }));
	},

	layerChoices(timelineHandle) {
		let self = this;
		let layers = self.TIMELINE_LAYERS[timelineHandle] || [];
		return layers.map((handle) => ({
			id: handle,
			label: self.LAYER_INFO[handle] ? self.LAYER_INFO[handle].name : 'Layer ' + handle,
		}));
	},

	// a Timeline dropdown, then one Layer dropdown per timeline of which only the chosen one shows;
	// visibleWhen: an extra expression the layer dropdowns need to show (fields it uses need disableAutoExpression)
	timelineLayerOptions(visibleWhen) {
		let self = this;
		let timelines = self.dialTimelineChoices();
		let options = [
			{
				type: 'dropdown',
				label: 'Timeline Name',
				id: 'timeline',
				default: timelines.length > 0 ? timelines[0].id : SELECTED,
				choices: timelines.concat([{ id: SELECTED, label: 'Selected Timeline(s)' }]),
				// picks which Layer dropdown shows
				disableAutoExpression: true,
			},
		];
		let selectedLayer = { id: SELECTED, label: 'Selected Layer(s)' };
		timelines = timelines.concat([{ id: SELECTED }]);
		for (let i = 0; i < timelines.length; i++) {
			let choices = [selectedLayer].concat(timelines[i].id == SELECTED ? [] : self.layerChoices(timelines[i].id));
			options.push({
				type: 'dropdown',
				label: 'Layer',
				id: 'layer_' + timelines[i].id,
				default: choices.length > 1 ? choices[1].id : SELECTED,
				choices: choices,
				isVisibleExpression:
					'$(options:timeline) == ' + timelines[i].id + (visibleWhen ? ' && (' + visibleWhen + ')' : ''),
			});
		}
		return options;
	},

	// the one layer picked in the dropdowns, null for none or for "selected"
	selectedLayer(opt) {
		let layer = parseInt(opt['layer_' + opt.timeline]);
		return isNaN(layer) || layer < 0 ? null : layer;
	},

	// runs fn for the picked layer, or for every layer selected in Pixera
	forEachTargetLayer(opt, fn) {
		let self = this;
		let timeline = parseInt(opt.timeline);
		let layer = parseInt(opt['layer_' + opt.timeline]);
		if (isNaN(timeline) || isNaN(layer)) return false;
		if (timeline != SELECTED && layer != SELECTED) {
			fn(layer);
			return true;
		}
		let timelines = timeline == SELECTED ? self.SELECTEDTIMELINES || [] : [timeline];
		for (let i = 0; i < timelines.length; i++) {
			self.withSelectedLayers(timelines[i], fn);
		}
		return true;
	},

	// the selection changes in Pixera at any time, so ask for it on every use; turns that come
	// in while the request is out are applied together, in order, when the reply arrives
	withSelectedLayers(timeline, fn) {
		let self = this;
		if (!self.pixera) return;
		let selection = self.LAYER_SELECTION[timeline];
		if (!selection) {
			selection = self.LAYER_SELECTION[timeline] = { waiting: [], sentAt: 0 };
		}
		selection.waiting.push(fn);
		if (selection.sentAt && Date.now() - selection.sentAt < SELECTION_RETRY) return;
		selection.sentAt = Date.now();
		self.pixera.sendParams(ID_TIMELINE_GETLAYERSSELECTED, 'Pixera.Timelines.Timeline.getLayersSelected', {
			handle: timeline,
		});
	},

	// keeps the selected_* variables following the selection in Pixera
	selectionPolled() {
		let self = this;
		let now = Date.now();
		if (!self.pixera || now - self.SELECTION_LAST_POLL < SELECTION_POLL_INTERVAL) return;
		self.SELECTION_LAST_POLL = now;
		let timelines = self.SELECTEDTIMELINES || [];
		for (let i = 0; i < timelines.length; i++) {
			let selection = self.LAYER_SELECTION[timelines[i]];
			if (!selection) {
				selection = self.LAYER_SELECTION[timelines[i]] = { waiting: [], sentAt: 0 };
			}
			if (selection.sentAt && now - selection.sentAt < SELECTION_RETRY) continue;
			selection.sentAt = now;
			self.pixera.sendParams(ID_TIMELINE_GETLAYERSSELECTED, 'Pixera.Timelines.Timeline.getLayersSelected', {
				handle: timelines[i],
			});
		}
		if (timelines.join(',') !== self.SELECTION_LAST_TIMELINES) {
			self.SELECTION_LAST_TIMELINES = timelines.join(',');
			self.updateSelectionVariables();
		}
	},

	selectedLayerList() {
		let self = this;
		let list = [];
		let timelines = self.SELECTEDTIMELINES || [];
		for (let i = 0; i < timelines.length; i++) {
			list = list.concat(self.SELECTED_LAYERS_BY_TIMELINE[timelines[i]] || []);
		}
		return list;
	},

	// the selected_* variables of the dials; selected_timeline is kept by variables.js
	selectionVariables() {
		let self = this;
		let layers = self.selectedLayerList();
		return Object.assign(
			{
				selected_layer:
					layers.length > 0
						? layers.map((l) => (self.LAYER_INFO[l] ? self.LAYER_INFO[l].name : 'Layer ' + l)).join(', ')
						: '-',
				selected_layer_count: layers.length,
			},
			self.selectedValueVariables()
		);
	},

	updateSelectionVariables() {
		let self = this;
		let layers = self.selectedLayerList();
		let first = layers.length > 0 ? layers[0] : null;
		if (first !== self.SELECTED_FIRST) {
			self.SELECTED_FIRST = first;
			// read the new layer's values right away instead of waiting for the next poll
			if (first != null) self.requestSelectedValues();
		}
		self.setVariableValues(self.selectionVariables());
		self.checkFeedbacks('dial_value');
	},

	requestSelectedValues() {
		let self = this;
		if (self.SELECTED_FIRST == null) return;
		self.requestLayerOpacity(self.SELECTED_FIRST);
		self.requestSelectedTransforms(self.SELECTED_FIRST);
	},

	// called when a layer value changed, so the selected_* variables stay current
	selectedLayerValueChanged(layer) {
		let self = this;
		if (layer == null || layer !== self.SELECTED_FIRST) return;
		self.setVariableValues(self.selectedValueVariables());
		self.checkFeedbacks('dial_value');
	},

	selectedValueVariables() {
		let self = this;
		return Object.assign(
			self.selectedOpacityVariables(self.SELECTED_FIRST),
			self.selectedTransformVariables(self.SELECTED_FIRST)
		);
	},

	// a layer from the selection that discovery hasn't seen yet still needs its name
	ensureLayerInfo(layer, timeline) {
		let self = this;
		if (self.LAYER_INFO[layer]) return;
		self.LAYER_INFO[layer] = { name: 'Layer ' + layer, timeline: timeline };
		self.pixera.sendParams(ID_LAYER_GETNAME, 'Pixera.Timelines.Layer.getName', { handle: layer });
	},

	requestTimelineLayers(timelineHandle) {
		let self = this;
		if (!self.pixera || timelineHandle == null || timelineHandle < 0) return;
		self.pixera.sendParams(ID_TIMELINE_GETLAYERS, 'Pixera.Timelines.Timeline.getLayers', {
			handle: timelineHandle,
		});
	},

	// layers can be added or renamed in Pixera at any time
	refreshTimelineLayers() {
		let self = this;
		for (let timeline of self.getTimelines()) {
			self.requestTimelineLayers(timeline.handle);
		}
	},

	// discovery replies arrive one by one; variables.js rebuilds all definitions once they settle
	scheduleDialRefresh() {
		let self = this;
		self.scheduleRefresh();
	},

	pollDials() {
		let self = this;
		let now = Date.now();
		if (now - self.DIAL_LAST_POLL < POLL_MIN_INTERVAL) return;
		self.DIAL_LAST_POLL = now;
		self.pollOpacity();
		self.pollTransforms();
		// the selected layer is shown in the selected_* variables even when no button controls it
		self.requestSelectedValues();
	},

	// returns true when the reply id belongs to the dial requests
	handleDialReply(jsonData) {
		let self = this;
		let context = jsonData.context || {};
		let result = jsonData.result;
		switch (jsonData.id) {
			case ID_TIMELINE_GETLAYERS: //Pixera.Timelines.Timeline.getLayers
				{
					let timeline = context['handle'];
					if (timeline == null || !Array.isArray(result)) return true;
					let previous = self.TIMELINE_LAYERS[timeline] || [];
					self.TIMELINE_LAYERS[timeline] = result;
					for (let i = 0; i < result.length; i++) {
						let isNew = !self.LAYER_INFO[result[i]];
						if (isNew) {
							self.LAYER_INFO[result[i]] = { name: 'Layer ' + (i + 1), timeline: timeline };
						}
						self.pixera.sendParams(ID_LAYER_GETNAME, 'Pixera.Timelines.Layer.getName', {
							handle: result[i],
						});
						// fill the variables once, after that only layers in use are polled
						if (isNew) self.requestLayerOpacity(result[i]);
					}
					if (previous.join(',') !== result.join(',')) {
						self.scheduleDialRefresh();
					}
				}
				return true;
			case ID_TIMELINE_GETLAYERSSELECTED: //Pixera.Timelines.Timeline.getLayersSelected
				{
					let timeline = context['handle'];
					let selection = self.LAYER_SELECTION[timeline];
					if (!selection) return true;
					let waiting = selection.waiting;
					selection.waiting = [];
					selection.sentAt = 0;
					if (!Array.isArray(result)) return true;
					for (let i = 0; i < result.length; i++) {
						self.ensureLayerInfo(result[i], timeline);
					}
					let previous = self.SELECTED_LAYERS_BY_TIMELINE[timeline] || [];
					self.SELECTED_LAYERS_BY_TIMELINE[timeline] = result;
					if (previous.join(',') !== result.join(',')) self.updateSelectionVariables();
					for (let k = 0; k < waiting.length; k++) {
						for (let i = 0; i < result.length; i++) {
							waiting[k](result[i]);
						}
					}
				}
				return true;
			case ID_LAYER_GETNAME: //Pixera.Timelines.Layer.getName
				{
					let info = self.LAYER_INFO[context['handle']];
					if (!info || result == null || info.name === result) return true;
					info.name = result;
					self.scheduleDialRefresh();
					self.updateSelectionVariables();
				}
				return true;
		}
		return self.handleOpacityReply(jsonData) || self.handleTransformReply(jsonData);
	},

	// what a dial last touched, so one encoder display can show any target
	dialValueChanged(variableId, name, value, fromPoll) {
		let self = this;
		let values = {};
		if (variableId) {
			values[variableId] = value;
		}
		if (!fromPoll) {
			values['dial_last_name'] = name;
			values['dial_last_value'] = value;
		}
		self.setVariableValues(values);
		self.checkFeedbacks('dial_value');
	},

	// the layer a button shows: the chosen one, or the first selected one
	displayLayer(opt) {
		let self = this;
		let layer = self.selectedLayer(opt);
		if (layer != null) return layer;
		let timeline = parseInt(opt.timeline);
		let layers =
			isNaN(timeline) || timeline == SELECTED
				? self.selectedLayerList()
				: self.SELECTED_LAYERS_BY_TIMELINE[timeline] || [];
		return layers.length > 0 ? layers[0] : null;
	},

	// text of a dial_value feedback: name, value, fine/coarse; each button shows its own target
	dialValueText(opt) {
		let self = this;
		let target = VALUE_TARGETS.find((entry) => entry.id == opt.target) || VALUE_TARGETS[0];
		let name;
		let value;
		if (target.id == 'timeline_opacity') {
			let timeline = parseInt(opt.timeline);
			if (timeline == SELECTED) timeline = (self.SELECTEDTIMELINES || [])[0];
			if (timeline == null || isNaN(timeline)) {
				name = 'no timeline';
				value = '-';
			} else {
				name = self.timelineName(timeline);
				value = self.timelineOpacityText(timeline);
			}
		} else {
			let layer = self.displayLayer(opt);
			// a fixed layer keeps being polled, the selected one is polled anyway
			let keep = self.selectedLayer(opt) != null;
			if (layer == null) {
				name = 'no layer';
				value = '-';
			} else {
				name = self.LAYER_INFO[layer] ? self.LAYER_INFO[layer].name : 'Layer ' + layer;
				value =
					target.id == 'layer_opacity'
						? self.layerOpacityText(layer, keep)
						: self.transformText(layer, target.id, opt.axis, keep);
			}
		}
		let label = (opt.label + '').trim();
		let short = target.short;
		if (['position', 'rotation'].includes(target.id) || (target.id == 'scale' && opt.axis != 'all')) {
			short += ' ' + opt.axis;
		}
		let lines = [label || name, short + ' ' + value];
		let dial = (opt.dial + '').trim();
		if (dial) lines.push(self.DIAL_SENSITIVITY[dial] || 'fine');
		return lines.join('\n');
	},

	// dial_value options that show what a dial action changes
	dialValueOptions(actionId, options, dial) {
		let target = VALUE_TARGETS.find((entry) => entry.action == actionId);
		if (!target) return null;
		return Object.assign({ axis: 'X', label: '' }, options, { target: target.id, dial: dial });
	},

	timelineName(handle) {
		let self = this;
		let timeline = self.findTimelineByHandle(handle);
		return timeline && timeline.nameKnown ? timeline.name : 'Timeline ' + handle;
	},

	layerName(handle) {
		let self = this;
		let info = self.LAYER_INFO[handle];
		if (!info) return 'Layer ' + handle;
		return self.timelineName(info.timeline) + ' / ' + info.name;
	},

	layerVariablePrefix(handle) {
		let self = this;
		let info = self.LAYER_INFO[handle];
		if (!info) return null;
		return 'layer_' + safeId(self.timelineName(info.timeline)) + '_' + safeId(info.name);
	},

	// [{variableId, name}] and their current values, added to the definitions by variables.js
	dialVariableDefinitions() {
		let self = this;
		let definitions = [
			{ variableId: 'dial_last_name', name: 'Dial: last changed timeline/layer parameter' },
			{ variableId: 'dial_last_value', name: 'Dial: last changed value' },
			{ variableId: 'selected_layer', name: 'Selected layer(s) in Pixera' },
			{ variableId: 'selected_layer_count', name: 'Number of selected layers' },
			...self.selectedOpacityDefinitions(),
			...self.selectedTransformDefinitions(),
		];
		let values = self.selectionVariables();
		for (let dial in self.DIAL_SENSITIVITY) {
			let id = self.dialVariableId(dial);
			definitions.push({ variableId: id, name: 'Dial Sensitivity: ' + dial });
			values[id] = self.DIAL_SENSITIVITY[dial];
		}
		let seen = {};
		let add = (list) => {
			for (let i = 0; i < list.length; i++) {
				let entry = list[i];
				if (!entry.variableId || seen[entry.variableId]) continue;
				seen[entry.variableId] = true;
				definitions.push({ variableId: entry.variableId, name: entry.name });
				if (entry.value != null) values[entry.variableId] = entry.value;
			}
		};
		add(self.opacityVariables());
		add(self.transformVariables());
		return { definitions: definitions, values: values };
	},

	SELECTED: SELECTED,

	// title: first line on the display, defaults to the preset name
	dialPreset(name, variable, unit, dial, actionId, options, fine, coarse, title) {
		let self = this;
		let step = (mode) => [
			{
				actionId: actionId,
				options: Object.assign(
					{ mode: mode, value: 0, step_fine: fine, step_coarse: coarse, dial: dial },
					options
				),
			},
		];
		let valueOptions = self.dialValueOptions(actionId, options, dial);
		return {
			type: 'simple',
			name: name,
			style: {
				text:
					(title || name) +
					'\n$(' + self.label + ':' + variable + ')' + unit +
					'\n$(' + self.label + ':' + self.dialVariableId(dial) + ')',
				size: 'auto',
				color: combineRgb(255, 255, 255),
				bgcolor: combineRgb(0, 0, 0),
				show_topbar: false,
			},
			// Companion turns on the rotary actions because the steps have rotate_left/rotate_right
			// per button value text; the style text above is only the fallback
			feedbacks: valueOptions ? [{ feedbackId: 'dial_value', options: valueOptions }] : [],
			steps: [
				{
					// press switches between fine and coarse steps, turning changes the value
					down: [{ actionId: 'dial_sensitivity', options: { dial: dial, sensitivity: 'toggle' } }],
					up: [],
					rotate_left: step('decrease'),
					rotate_right: step('increase'),
				},
			],
		};
	},

	selectedLayerPresets() {
		let self = this;
		let presets = {};
		let options = { timeline: SELECTED };
		options['layer_' + SELECTED] = SELECTED;
		presets['selected_opacity_dial'] = self.dialPreset(
			'Selected Opacity',
			'selected_opacity',
			'%',
			'selected_opacity',
			'layer_opacity_adjust',
			options,
			1,
			10,
			'$(' + self.label + ':selected_layer) Opacity'
		);
		return Object.assign(presets, self.selectedTransformPresets());
	},

	// a plain button showing what the dial shows, orange on the coarse step; pressing it switches too
	dialDisplayPreset(id, dial) {
		let toggle = dial.steps[0].down;
		let result = {};
		result[id + '_display'] = {
			type: 'simple',
			name: dial.name + ' (display below dial)',
			style: Object.assign({}, dial.style),
			feedbacks: dial.feedbacks.concat([
				{ feedbackId: 'dial_coarse', options: { dial: toggle[0].options.dial }, style: COARSE_STYLE },
			]),
			steps: [{ down: toggle, up: [] }],
		};
		return result;
	},

	// buttons that only show things, e.g. for the display strip of a Stream Deck+ XL
	displayPresets() {
		let self = this;
		let v = (id) => '$(' + self.label + ':' + id + ')';
		let display = (name, text, feedbacks, down) => ({
			type: 'simple',
			name: name,
			style: {
				text: text,
				size: 'auto',
				color: combineRgb(255, 255, 255),
				bgcolor: combineRgb(0, 0, 0),
				show_topbar: false,
			},
			feedbacks: feedbacks || [],
			steps: [{ down: down || [], up: [] }],
		});
		let presets = {};
		presets['display_selected_layer'] = display(
			'Selected timeline and layer',
			v('selected_timeline') + '\n' + v('selected_layer')
		);
		presets['display_selected_values'] = display(
			'Selected layer values',
			v('selected_layer') +
				'\nOp ' + v('selected_opacity') + '%' +
				'\nX ' + v('selected_position_x') + ' Y ' + v('selected_position_y') +
				'\nSize ' + v('selected_scale_x') + ' Rot ' + v('selected_rotation_z')
		);
		presets['display_sensitivity_custom'] = display(
			'Fine/coarse of any dial (set its Dial Name)',
			'dial1\n' + v(self.dialVariableId('dial1')),
			[{ feedbackId: 'dial_coarse', options: { dial: 'dial1' }, style: COARSE_STYLE }],
			[{ actionId: 'dial_sensitivity', options: { dial: 'dial1', sensitivity: 'toggle' } }]
		);
		return presets;
	},

	// the dial presets, for presets.js to put into its structure: a Dials and a Displays group per
	// timeline (timelineGroups, by timeline handle) and a section for the layer selected in Pixera
	dialPresetDefinitions() {
		let self = this;
		let presets = {};
		// every dial gets a display button to put below it (e.g. the display strip of a Stream Deck+ XL)
		let groups = (key, dials) => {
			let dialIds = [];
			let displayIds = [];
			for (let id in dials) {
				presets[id] = dials[id];
				dialIds.push(id);
				Object.assign(presets, self.dialDisplayPreset(id, dials[id]));
				displayIds.push(id + '_display');
			}
			return [
				{ id: key + '_dials', type: 'simple', name: DIAL_GROUP, presets: dialIds },
				{ id: key + '_displays', type: 'simple', name: DISPLAY_GROUP, presets: displayIds },
			];
		};
		let timelineGroups = {};
		let timelines = self.dialTimelineChoices();
		for (let i = 0; i < timelines.length; i++) {
			let timeline = timelines[i].id;
			let dials = self.opacityPresets(timeline);
			let layers = self.TIMELINE_LAYERS[timeline] || [];
			for (let k = 0; k < layers.length; k++) {
				Object.assign(dials, self.transformPresets(timeline, layers[k]));
			}
			timelineGroups[timeline] = groups('tl_' + timeline, dials);
		}
		// whatever is selected in Pixera
		let selected = groups('selected_layer', self.selectedLayerPresets());
		let displays = self.displayPresets();
		Object.assign(presets, displays);
		selected[1].presets.push(...Object.keys(displays));
		let sections = [{ id: 'selected_layer', name: 'Selected Layer (Stream Deck+)', definitions: selected }];
		return { presets: presets, timelineGroups: timelineGroups, sections: sections };
	},
};
