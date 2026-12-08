// Stream Deck+ dials: timeline and layer opacity, timeline zoom, layer position, size and rotation,
// each with a fine and a coarse step. Based on the work by MrZapp-LM in PR #56.
//
// Turning a dial changes a value the module keeps itself, so fast turns never wait for Pixera.
// A value is read once (through pixera.request), the turns that came in meanwhile are applied
// together, and from then on only writes go out. Values in use are re-read twice a second along
// with the timeline selection; for a second after a local change those reads are ignored, so a
// reply that left Pixera before the change cannot make the value jump back.
//
// Layers come from Timeline.getLayers. Position, size and rotation are parameters below the
// layer's nodes: Layer.getNodes -> Node.getName -> Node.getParameters -> Param.getName.
// Size goes through Node.getValues/setValues, which are in the pixels the Pixera UI shows;
// Param.setValue on the size parameter takes a scale factor instead.

import { combineRgb } from '@companion-module/base'

const SELECTED = -1
// layers can be added or renamed in Pixera at any time
const LAYER_REFRESH = 10000
// dial values and the layer selection don't need to be read faster than this
const POLL_MIN_INTERVAL = 500
const LOCAL_CHANGE_HOLD = 1000
// a layer's parameter lookup that failed is tried again after this
const PARAM_RETRY = 5000
// the zoom range Pixera accepts
const MIN_ZOOM = 0.01
const MAX_ZOOM = 60

const WHITE = combineRgb(255, 255, 255)
const BLACK = combineRgb(0, 0, 0)
const COARSE_STYLE = { color: BLACK, bgcolor: combineRgb(255, 140, 0) }

// the layer nodes as named in the timeline UI ("Size" instead of "Scale" depends on a setting)
const TRANSFORMS = {
	position: { label: 'Position', nodes: ['position'], fine: 1, coarse: 10 },
	scale: { label: 'Size', nodes: ['scale', 'size'], fine: 1, coarse: 10 },
	rotation: { label: 'Rotation', nodes: ['rotation'], fine: 1, coarse: 10 },
}
const AXES = ['X', 'Y', 'Z']
// parameter names as Pixera may show them below a node
const AXIS_NAMES = { X: 'X', Y: 'Y', Z: 'Z', W: 'X', H: 'Y', D: 'Z', WIDTH: 'X', HEIGHT: 'Y', DEPTH: 'Z' }

const STEP_MODES = [
	{ id: 'increase', label: 'Increase by step' },
	{ id: 'decrease', label: 'Decrease by step' },
	{ id: 'set', label: 'Set to value' },
]

// what a Dial Value feedback shows
const VALUE_TARGETS = [
	{ id: 'layer_opacity', label: 'Layer Opacity', short: 'Opacity' },
	{ id: 'timeline_opacity', label: 'Timeline Opacity', short: 'Opacity' },
	{ id: 'timeline_zoom', label: 'Timeline Zoom', short: 'Zoom' },
	{ id: 'position', label: 'Layer Position', short: 'Pos' },
	{ id: 'scale', label: 'Layer Size', short: 'Size' },
	{ id: 'rotation', label: 'Layer Rotation', short: 'Rot' },
]

const clamp01 = (value) => Math.min(1, Math.max(0, Math.round(value * 1e6) / 1e6))
const percent = (value) => Math.round(value * 1000) / 10
const round = (value) => Math.round(value * 1000) / 1000
// Pixera shows two decimals
const clampZoom = (value) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(value * 100) / 100))
// Same behaviour as the zoom module in Pixera Control: a full step above a zoom of 1.0, tenths as
// soon as the step would take the factor below it, so the range under 1.0 stays reachable.
const stepZoom = (current, step) => clampZoom(current + step / (current - Math.abs(step) < 1 ? 10 : 1))
const layerOptionId = (timeline) => (timeline === SELECTED ? 'layer_selected' : 'layer_' + timeline)

export default {
	// ---------- state ----------
	initDials() {
		// dial name -> 'fine' | 'coarse', kept across reconnects
		this.DIAL_SENSITIVITY = this.DIAL_SENSITIVITY || {}
		this.resetDials()
	},
	resetDials() {
		// timeline handle -> layer handles; layer handle -> { name, timeline }
		this.TIMELINE_LAYERS = {}
		this.LAYER_INFO = {}
		// value key -> { value, pending, running, localAt, active }
		this.DIAL_VALUES = {}
		// layer handle -> Promise of its parameter handles
		this.LAYER_PARAMS = {}
		// timeline handle -> selected layer handles, and the read in flight
		this.SELECTED_LAYERS = {}
		this.SELECTION_READS = {}
		this.DIAL_LAST_POLL = 0
		this.DIAL_LAYER_REFRESH = 0
		this.SELECTED_FIRST = null
		this.DIAL_SELECTION = ''
		// variable ids that have a definition
		this.DIAL_DEFINED = {}
	},

	// ---------- small helpers ----------
	dialRequest(method, params) {
		if (!this.pixera) return Promise.reject(new Error('Pixera not connected'))
		return this.pixera.request(method, params)
	},
	dialSend(method, params) {
		if (this.pixera) this.pixera.sendParams(0, method, params)
	},
	dialTimelineName(handle) {
		let tl = this.findTimelineByHandle(handle)
		return tl && tl.nameKnown ? tl.name : 'Timeline ' + handle
	},
	dialLayerName(handle) {
		let info = this.LAYER_INFO[handle]
		return info ? info.name : 'Layer ' + handle
	},
	dialVariableId(dial) {
		return 'dial_' + this.slugify(dial) + '_sensitivity'
	},
	dialStep(opt) {
		let dial = String(opt.dial || '').trim()
		let coarse = dial && this.DIAL_SENSITIVITY[dial] === 'coarse'
		return Math.abs(parseFloat(coarse ? opt.step_coarse : opt.step_fine)) || 0
	},
	registerDial(dial) {
		dial = String(dial || '').trim()
		if (!dial || this.DIAL_SENSITIVITY[dial]) return
		this.DIAL_SENSITIVITY[dial] = 'fine'
		this.scheduleRefresh()
	},

	// ---------- layers and selection ----------
	async refreshLayers(timelineHandle) {
		let layers = await this.dialRequest('Pixera.Timelines.Timeline.getLayers', { handle: timelineHandle })
		if (!Array.isArray(layers)) return
		let names = await Promise.all(
			layers.map((h) => this.dialRequest('Pixera.Timelines.Layer.getName', { handle: h }).catch(() => null)),
		)
		let changed = (this.TIMELINE_LAYERS[timelineHandle] || []).join(',') !== layers.join(',')
		this.TIMELINE_LAYERS[timelineHandle] = layers
		layers.forEach((h, i) => {
			let name = names[i] || 'Layer ' + (i + 1)
			let info = this.LAYER_INFO[h]
			if (!info || info.name !== name || info.timeline !== timelineHandle) changed = true
			this.LAYER_INFO[h] = { name: name, timeline: timelineHandle }
		})
		if (changed) this.scheduleRefresh()
	},
	refreshAllLayers() {
		this.DIAL_LAYER_REFRESH = Date.now()
		for (let tl of this.getTimelines()) {
			this.refreshLayers(tl.handle).catch((e) => this.log('debug', 'Layers of ' + tl.name + ': ' + e.message))
		}
	},
	// the selection changes in Pixera at any time, so it is read on use; one read per timeline at a time
	selectedLayersOf(timeline) {
		if (!this.SELECTION_READS[timeline]) {
			this.SELECTION_READS[timeline] = this.dialRequest('Pixera.Timelines.Timeline.getLayersSelected', {
				handle: timeline,
			})
				.then((result) => {
					let layers = Array.isArray(result) ? result : []
					let previous = (this.SELECTED_LAYERS[timeline] || []).join(',')
					this.SELECTED_LAYERS[timeline] = layers
					if (previous !== layers.join(',')) this.updateSelectionVariables()
					return layers
				})
				.finally(() => {
					delete this.SELECTION_READS[timeline]
				})
		}
		return this.SELECTION_READS[timeline]
	},
	selectedLayerList() {
		let list = []
		for (let t of this.SELECTEDTIMELINES || []) list = list.concat(this.SELECTED_LAYERS[t] || [])
		return list
	},
	// the layers an action works on: the one picked, or every layer selected in Pixera
	async targetLayers(opt) {
		let timeline = parseInt(opt.timeline)
		if (isNaN(timeline)) return []
		let layer = parseInt(opt[layerOptionId(timeline)])
		if (timeline !== SELECTED && layer > 0) return [layer]
		let timelines = timeline === SELECTED ? this.SELECTEDTIMELINES || [] : [timeline]
		let lists = await Promise.all(timelines.map((t) => this.selectedLayersOf(t)))
		return [].concat(...lists)
	},
	// the layer a display shows: the one picked, or the first selected one
	displayLayer(opt) {
		let timeline = parseInt(opt.timeline)
		let layer = parseInt(opt[layerOptionId(timeline)])
		if (timeline !== SELECTED && layer > 0) return layer
		let layers =
			timeline === SELECTED || isNaN(timeline) ? this.selectedLayerList() : this.SELECTED_LAYERS[timeline] || []
		return layers.length > 0 ? layers[0] : null
	},

	// ---------- values ----------
	dialState(key) {
		if (!this.DIAL_VALUES[key]) {
			this.DIAL_VALUES[key] = { value: null, pending: [], running: false, localAt: 0, active: false, reading: null }
		}
		return this.DIAL_VALUES[key]
	},
	// marks a value as in use: it is polled, and position/size/rotation get their variable
	activate(key) {
		let state = this.dialState(key)
		if (!state.active) {
			state.active = true
			let id = this.valueVariableId(key)
			if (id && !this.DIAL_DEFINED[id]) this.scheduleRefresh()
		}
		return state
	},
	// key: 'timeline:<h>:opacity', 'timeline:<h>:zoom', 'layer:<h>:opacity' or 'layer:<h>:<position|scale|rotation>:<axis>'
	parseKey(key) {
		let [scope, handle, kind, axis] = key.split(':')
		return { scope: scope, handle: parseInt(handle), kind: kind, axis: axis }
	},
	async readValue(key) {
		let k = this.parseKey(key)
		if (k.kind === 'zoom') {
			let result = await this.dialRequest('Pixera.Timelines.Timeline.getZoomFactor', { handle: k.handle })
			// Pixera can report 0 for a timeline that is no longer selected; the last known factor stays then
			if (typeof result !== 'number' || result <= 0) {
				throw new Error('no zoom factor for ' + this.dialTimelineName(k.handle))
			}
			return round(result)
		}
		if (k.kind === 'opacity') {
			let method = k.scope === 'timeline' ? 'Pixera.Timelines.Timeline.getOpacity' : 'Pixera.Timelines.Layer.getOpacity'
			let result = await this.dialRequest(method, { handle: k.handle })
			if (typeof result !== 'number') throw new Error('no opacity for ' + key)
			return clamp01(result)
		}
		let params = await this.layerParams(k.handle)
		let id = k.kind + ':' + k.axis
		if (k.kind === 'scale' && params.sizeNode && params.index[id] !== undefined) {
			let values = await this.dialRequest('Pixera.Timelines.Node.getValues', { handle: params.sizeNode })
			if (Array.isArray(values) && values[params.index[id]] !== undefined) {
				params.sizeValues = values.map(Number)
				return round(params.sizeValues[params.index[id]])
			}
		}
		if (!params.params[id])
			throw new Error(this.dialLayerName(k.handle) + ' has no ' + TRANSFORMS[k.kind].label + ' ' + k.axis)
		let result = await this.dialRequest('Pixera.Timelines.Param.getValue', { handle: params.params[id] })
		if (isNaN(parseFloat(result))) throw new Error('no value for ' + key)
		return round(parseFloat(result))
	},
	async writeValue(key, value) {
		let k = this.parseKey(key)
		if (k.kind === 'zoom') {
			this.log('debug', 'Timeline Zoom: ' + this.dialTimelineName(k.handle) + ' -> ' + value)
			this.dialSend('Pixera.Timelines.Timeline.setZoomFactor', { handle: k.handle, zoomFactor: value })
			return
		}
		if (k.kind === 'opacity') {
			let method = k.scope === 'timeline' ? 'Pixera.Timelines.Timeline.setOpacity' : 'Pixera.Timelines.Layer.setOpacity'
			this.dialSend(method, { handle: k.handle, value: value })
			if (k.scope === 'timeline') {
				// keep the module's timeline variables in step, and its 2 s opacity read from undoing the change
				let tl = this.findTimelineByHandle(k.handle)
				if (tl) {
					tl.opacity = value
					tl.opacityLocalAt = Date.now()
					this.updateTimelineVariables(tl)
				}
			}
			return
		}
		let params = await this.layerParams(k.handle)
		let id = k.kind + ':' + k.axis
		if (k.kind === 'scale' && params.sizeNode && Array.isArray(params.sizeValues) && params.index[id] !== undefined) {
			params.sizeValues[params.index[id]] = value
			this.dialSend('Pixera.Timelines.Node.setValues', { handle: params.sizeNode, values: params.sizeValues.slice() })
			return
		}
		if (!params.params[id])
			throw new Error(this.dialLayerName(k.handle) + ' has no ' + TRANSFORMS[k.kind].label + ' ' + k.axis)
		this.dialSend('Pixera.Timelines.Param.setValue', { handle: params.params[id], value: value })
	},
	// applies operations to a value: reads it first when it is not known, turns that come in while
	// the read is out are applied together afterwards
	async adjustValue(key, op) {
		let state = this.activate(key)
		state.pending.push(op)
		if (state.running) return
		state.running = true
		try {
			if (state.value === null && state.pending.some((p) => p.mode !== 'set')) {
				state.value = await this.readValue(key)
			}
			while (state.pending.length > 0) {
				let ops = state.pending.splice(0)
				let value = state.value
				for (let o of ops) value = this.applyOperation(key, value, o)
				state.value = value
				state.localAt = Date.now()
				await this.writeValue(key, value)
				this.dialValueChanged(key, false)
			}
		} catch (e) {
			state.pending = []
			this.log('warn', 'Dial: ' + e.message)
		} finally {
			state.running = false
		}
	},
	applyOperation(key, current, op) {
		if (key.endsWith(':zoom')) return op.mode === 'set' ? clampZoom(op.value) : stepZoom(current, op.value)
		let opacity = key.endsWith(':opacity')
		let value
		if (op.mode === 'set') value = op.value
		else if (op.mode === 'toggle') value = current > 0 ? 0 : 1
		else value = current + op.value
		return opacity ? clamp01(value) : round(value)
	},
	// size of both axes: the step goes on X and Y follows by the same factor, so the aspect ratio stays
	async adjustUniformSize(layer, op) {
		let keys = ['X', 'Y'].map((a) => 'layer:' + layer + ':scale:' + a)
		let states = keys.map((k) => this.activate(k))
		try {
			for (let i = 0; i < keys.length; i++) {
				if (states[i].value === null) states[i].value = await this.readValue(keys[i])
			}
			let x = states[0].value
			let target = op.mode === 'set' ? op.value : x + op.value
			let factor = x !== 0 ? target / x : null
			for (let i = 0; i < keys.length; i++) {
				let value = factor !== null ? round(states[i].value * factor) : target
				states[i].value = value
				states[i].localAt = Date.now()
				await this.writeValue(keys[i], value)
				this.dialValueChanged(keys[i], false)
			}
		} catch (e) {
			this.log('warn', 'Dial: ' + e.message)
		}
	},
	// reads a value for a display or a poll; ignored right after a local change
	refreshValue(key) {
		let state = this.dialState(key)
		if (state.running || state.reading || !this.pixera) return
		state.reading = this.readValue(key)
			.then((value) => {
				if (state.running || Date.now() - state.localAt < LOCAL_CHANGE_HOLD) return
				if (state.value !== value) {
					state.value = value
					this.dialValueChanged(key, true)
				}
			})
			.catch(() => {})
			.finally(() => {
				state.reading = null
			})
	},
	// the x/y/z parameter handles of the Position, Size and Rotation nodes of a layer
	layerParams(layer) {
		let cached = this.LAYER_PARAMS[layer]
		if (cached && (cached.ok || Date.now() - cached.at < PARAM_RETRY)) return cached.promise
		let entry = { at: Date.now(), ok: false }
		entry.promise = (async () => {
			let result = { params: {}, index: {}, sizeNode: null, sizeValues: null }
			let nodes = await this.dialRequest('Pixera.Timelines.Layer.getNodes', { handle: layer })
			if (!Array.isArray(nodes)) throw new Error(this.dialLayerName(layer) + ' has no nodes')
			let names = await Promise.all(nodes.map((n) => this.dialRequest('Pixera.Timelines.Node.getName', { handle: n })))
			for (let kind in TRANSFORMS) {
				// the first matching node wins, e.g. "Size" before a later "Size Offset"
				let i = names.findIndex((name) =>
					TRANSFORMS[kind].nodes.some((n) => String(name).trim().toLowerCase().includes(n)),
				)
				if (i < 0) continue
				let paramHandles = await this.dialRequest('Pixera.Timelines.Node.getParameters', { handle: nodes[i] })
				if (!Array.isArray(paramHandles)) continue
				let paramNames = await Promise.all(
					paramHandles.map((p) => this.dialRequest('Pixera.Timelines.Param.getName', { handle: p })),
				)
				paramNames.forEach((name, index) => {
					let axis = AXIS_NAMES[String(name).trim().toUpperCase()]
					if (!axis || result.params[kind + ':' + axis]) return
					result.params[kind + ':' + axis] = paramHandles[index]
					result.index[kind + ':' + axis] = index
				})
				if (kind === 'scale') result.sizeNode = nodes[i]
			}
			entry.ok = true
			return result
		})()
		entry.promise.catch(() => {})
		this.LAYER_PARAMS[layer] = entry
		return entry.promise
	},

	// ---------- polling (called from the module's poll loop) ----------
	pollDials() {
		let now = Date.now()
		// displays that follow the selected timeline must redraw even when no value changed
		let selection = (this.SELECTEDTIMELINES || []).join(',')
		if (selection !== this.DIAL_SELECTION) {
			this.DIAL_SELECTION = selection
			this.checkFeedbacks('dial_value', 'opacity_level')
		}
		// the zoom of the selected timeline is always read, for its variable
		let first = (this.SELECTEDTIMELINES || [])[0]
		if (first > 0) this.activate('timeline:' + first + ':zoom')
		if (now - this.DIAL_LAYER_REFRESH > LAYER_REFRESH) this.refreshAllLayers()
		if (now - this.DIAL_LAST_POLL < POLL_MIN_INTERVAL) return
		this.DIAL_LAST_POLL = now
		for (let key in this.DIAL_VALUES) {
			if (this.DIAL_VALUES[key].active) this.refreshValue(key)
		}
		for (let t of this.SELECTEDTIMELINES || []) this.selectedLayersOf(t).catch(() => {})
		if (this.SELECTED_FIRST !== null) this.refreshSelectedValues(this.SELECTED_FIRST)
	},
	refreshSelectedValues(layer) {
		this.refreshValue('layer:' + layer + ':opacity')
		for (let kind in TRANSFORMS) for (let axis of AXES) this.refreshValue('layer:' + layer + ':' + kind + ':' + axis)
	},

	// ---------- variables ----------
	layerVariablePrefix(layer) {
		return this.LAYER_INFO[layer] ? this.LAYER_INFO[layer].varId : null
	},
	assignLayerVariableIds() {
		let used = {}
		for (let tl of this.getTimelines()) {
			for (let h of this.TIMELINE_LAYERS[tl.handle] || []) {
				let info = this.LAYER_INFO[h]
				if (!info) continue
				let base = 'layer_' + (this.slugify(tl.name) || 'timeline') + '_' + (this.slugify(info.name) || 'layer')
				let id = base
				for (let n = 2; used[id]; n++) id = base + '_' + n
				used[id] = true
				info.varId = id
			}
		}
	},
	dialVariableDefinitions() {
		this.assignLayerVariableIds()
		let defs = [
			{ variableId: 'dial_last_name', name: 'Dial: last changed timeline/layer value' },
			{ variableId: 'dial_last_value', name: 'Dial: last changed value' },
			{ variableId: 'selected_layer', name: 'Selected layer(s) in Pixera' },
			{ variableId: 'selected_layer_count', name: 'Number of selected layers' },
			{ variableId: 'selected_opacity', name: 'Selected layer opacity (%)' },
		]
		for (let kind in TRANSFORMS) {
			for (let axis of AXES) {
				defs.push({
					variableId: 'selected_' + kind + '_' + axis.toLowerCase(),
					name: 'Selected layer ' + TRANSFORMS[kind].label.toLowerCase() + ' ' + axis,
				})
			}
		}
		for (let dial in this.DIAL_SENSITIVITY) {
			defs.push({ variableId: this.dialVariableId(dial), name: 'Dial sensitivity: ' + dial })
		}
		for (let tl of this.getTimelines()) {
			for (let h of this.TIMELINE_LAYERS[tl.handle] || []) {
				let prefix = this.layerVariablePrefix(h)
				if (prefix)
					defs.push({
						variableId: prefix + '_opacity',
						name: 'Layer opacity (%): ' + tl.name + ' / ' + this.dialLayerName(h),
					})
			}
		}
		// position, size and rotation only for the values in use, 9 per layer would flood the list
		for (let key in this.DIAL_VALUES) {
			let id = this.valueVariableId(key)
			let k = this.parseKey(key)
			if (id && k.kind !== 'opacity' && this.DIAL_VALUES[key].active) {
				defs.push({
					variableId: id,
					name: 'Layer ' + TRANSFORMS[k.kind].label.toLowerCase() + ' ' + k.axis + ': ' + this.dialLayerName(k.handle),
				})
			}
		}
		this.DIAL_DEFINED = {}
		for (let def of defs) this.DIAL_DEFINED[def.variableId] = true
		return defs
	},
	dialVariableValues() {
		let values = {}
		for (let dial in this.DIAL_SENSITIVITY) values[this.dialVariableId(dial)] = this.DIAL_SENSITIVITY[dial]
		for (let key in this.DIAL_VALUES) {
			let id = this.valueVariableId(key)
			if (id && this.DIAL_DEFINED[id] && this.DIAL_VALUES[key].value !== null) values[id] = this.displayValue(key)
		}
		return Object.assign(values, this.selectionValues())
	},
	valueVariableId(key) {
		let k = this.parseKey(key)
		if (k.scope !== 'layer') return null
		let prefix = this.layerVariablePrefix(k.handle)
		if (!prefix) return null
		return k.kind === 'opacity' ? prefix + '_opacity' : prefix + '_' + k.kind + '_' + k.axis.toLowerCase()
	},
	displayValue(key) {
		let state = this.DIAL_VALUES[key]
		if (!state || state.value === null) return '-'
		return key.endsWith(':opacity') ? percent(state.value) : state.value
	},
	selectionValues() {
		let layers = this.selectedLayerList()
		let first = layers.length > 0 ? layers[0] : null
		let values = {
			selected_layer: layers.length > 0 ? layers.map((l) => this.dialLayerName(l)).join(', ') : '-',
			selected_layer_count: layers.length,
			selected_opacity: first !== null ? this.displayValue('layer:' + first + ':opacity') : '-',
		}
		for (let kind in TRANSFORMS) {
			for (let axis of AXES) {
				values['selected_' + kind + '_' + axis.toLowerCase()] =
					first !== null ? this.displayValue('layer:' + first + ':' + kind + ':' + axis) : '-'
			}
		}
		return values
	},
	updateSelectionVariables() {
		let layers = this.selectedLayerList()
		let first = layers.length > 0 ? layers[0] : null
		if (first !== this.SELECTED_FIRST) {
			this.SELECTED_FIRST = first
			// read the new layer's values right away instead of waiting for the next poll
			if (first !== null) this.refreshSelectedValues(first)
		}
		this.setVars(this.selectionValues())
		this.checkFeedbacks('dial_value')
	},
	dialValueChanged(key, fromPoll) {
		let values = {}
		let id = this.valueVariableId(key)
		if (id && this.DIAL_DEFINED[id]) values[id] = this.displayValue(key)
		if (!fromPoll) {
			let k = this.parseKey(key)
			let name = k.scope === 'timeline' ? this.dialTimelineName(k.handle) : this.dialLayerName(k.handle)
			let what = k.kind === 'opacity' ? 'Opacity' : k.kind === 'zoom' ? 'Zoom' : TRANSFORMS[k.kind].label + ' ' + k.axis
			values.dial_last_name = name + ' ' + what
			values.dial_last_value = this.displayValue(key)
		}
		let k = this.parseKey(key)
		if (k.kind === 'zoom' && k.handle === (this.SELECTEDTIMELINES || [])[0]) {
			values.selected_timeline_zoom = this.displayValue(key)
		}
		if (k.scope === 'layer' && k.handle === this.SELECTED_FIRST) Object.assign(values, this.selectionValues())
		this.setVars(values)
		this.checkFeedbacks('dial_value', 'opacity_level')
	},

	// ---------- options ----------
	dialTimelineChoices() {
		return this.getTimelines()
			.filter((tl) => tl.nameKnown)
			.map((tl) => ({ id: tl.handle, label: tl.name }))
	},
	// a Timeline dropdown, then one Layer dropdown per timeline of which only the chosen one shows
	timelineLayerOptions(extraCondition) {
		let timelines = this.dialTimelineChoices()
		let options = [
			{
				type: 'dropdown',
				label: 'Timeline',
				id: 'timeline',
				default: timelines.length > 0 ? timelines[0].id : SELECTED,
				choices: timelines.concat([{ id: SELECTED, label: 'Selected Timeline(s)' }]),
				disableAutoExpression: true,
			},
		]
		let selectedLayer = { id: SELECTED, label: 'Selected Layer(s)' }
		for (let t of timelines.map((c) => c.id).concat([SELECTED])) {
			let layers =
				t === SELECTED ? [] : (this.TIMELINE_LAYERS[t] || []).map((h) => ({ id: h, label: this.dialLayerName(h) }))
			let choices = [selectedLayer].concat(layers)
			options.push({
				type: 'dropdown',
				label: 'Layer',
				id: layerOptionId(t),
				default: layers.length > 0 ? layers[0].id : SELECTED,
				choices: choices,
				isVisibleExpression: (extraCondition ? extraCondition + ' && ' : '') + '$(options:timeline) == ' + t,
			})
		}
		return options
	},
	stepOptions(unit, fine, coarse) {
		let isStep = "$(options:mode) != 'set' && $(options:mode) != 'toggle'"
		return [
			{
				type: 'number',
				label: 'Fine step' + unit,
				id: 'step_fine',
				default: fine,
				min: 0,
				max: 100000,
				step: 0.001,
				isVisibleExpression: isStep,
			},
			{
				type: 'number',
				label: 'Coarse step' + unit,
				id: 'step_coarse',
				default: coarse,
				min: 0,
				max: 100000,
				step: 0.001,
				isVisibleExpression: isStep,
			},
			{
				type: 'textinput',
				label: 'Dial name (for fine/coarse switching)',
				id: 'dial',
				default: 'dial1',
				isVisibleExpression: isStep,
				tooltip: 'Dial Sensitivity with the same name switches this dial between its fine and coarse step.',
			},
		]
	},
	modeOption(choices) {
		return {
			type: 'dropdown',
			label: 'Mode',
			id: 'mode',
			default: 'increase',
			choices: choices,
			disableAutoExpression: true,
		}
	},

	// ---------- actions ----------
	dialActions() {
		let self = this
		let actions = {}
		const register = (action) => self.registerDial(action.options.dial)
		const opacityMode = STEP_MODES.concat([{ id: 'toggle', label: 'Toggle between 0% and 100%' }])
		const opacityOp = (opt) => {
			if (opt.mode === 'set') return { mode: 'set', value: clamp01(parseFloat(opt.value) / 100) }
			if (opt.mode === 'toggle') return { mode: 'toggle' }
			let step = self.dialStep(opt) / 100
			return { mode: 'step', value: opt.mode === 'decrease' ? -step : step }
		}
		const percentOption = {
			type: 'number',
			label: 'Opacity (%)',
			id: 'value',
			default: 100,
			min: 0,
			max: 100,
			step: 0.1,
			isVisibleExpression: "$(options:mode) == 'set'",
		}

		actions.dial_sensitivity = {
			name: 'Dial Sensitivity (Fine/Coarse)',
			description: 'Put this on the press of a Stream Deck+ dial to switch its steps between fine and coarse',
			options: [
				{ type: 'textinput', label: 'Dial name (same as in the dial actions)', id: 'dial', default: 'dial1' },
				{
					type: 'dropdown',
					label: 'Sensitivity',
					id: 'sensitivity',
					default: 'toggle',
					choices: [
						{ id: 'toggle', label: 'Toggle fine/coarse' },
						{ id: 'fine', label: 'Fine' },
						{ id: 'coarse', label: 'Coarse' },
					],
				},
			],
			subscribe: register,
			callback: async (event) => {
				let dial = String(event.options.dial || '').trim()
				if (!dial) return
				let next = event.options.sensitivity
				if (next === 'toggle') next = self.DIAL_SENSITIVITY[dial] === 'coarse' ? 'fine' : 'coarse'
				let known = !!self.DIAL_SENSITIVITY[dial]
				self.DIAL_SENSITIVITY[dial] = next
				// a new dial gets its variable with the next definition refresh, which also sets its value
				if (!known) self.scheduleRefresh()
				else self.setVars({ [self.dialVariableId(dial)]: next })
				self.checkFeedbacks('dial_coarse', 'dial_value')
			},
		}

		actions.timeline_opacity_adjust = {
			name: 'Timeline Opacity Adjust (Set/Step)',
			description: 'For a Stream Deck+ dial: Increase on rotate right, Decrease on rotate left',
			options: [
				{
					type: 'dropdown',
					label: 'Timeline',
					id: 'timeline',
					default: self.dialTimelineChoices().length > 0 ? self.dialTimelineChoices()[0].id : SELECTED,
					choices: self.dialTimelineChoices().concat([{ id: SELECTED, label: 'Selected Timeline(s)' }]),
				},
				self.modeOption(opacityMode),
				percentOption,
				...self.stepOptions(' (%)', 1, 10),
			],
			subscribe: register,
			callback: async (event) => {
				let opt = event.options
				let timeline = parseInt(opt.timeline)
				let handles = timeline === SELECTED ? self.SELECTEDTIMELINES || [] : [timeline]
				let op = opacityOp(opt)
				await Promise.all(handles.filter((h) => h > 0).map((h) => self.adjustValue('timeline:' + h + ':opacity', op)))
			},
		}

		actions.layer_opacity_adjust = {
			name: 'Layer Opacity Adjust (Set/Step)',
			description: 'For a Stream Deck+ dial: Increase on rotate right, Decrease on rotate left',
			options: [
				...self.timelineLayerOptions(),
				self.modeOption(opacityMode),
				percentOption,
				...self.stepOptions(' (%)', 1, 10),
			],
			subscribe: register,
			callback: async (event) => {
				let opt = event.options
				let layers = await self.targetLayers(opt)
				if (layers.length === 0) self.log('warn', 'Layer Opacity: no layer selected')
				let op = opacityOp(opt)
				await Promise.all(layers.map((l) => self.adjustValue('layer:' + l + ':opacity', op)))
			},
		}

		actions.timeline_zoom_adjust = {
			name: 'Selected Timeline Zoom Adjust (Set/Step)',
			description: 'Zooms the timeline selected in Pixera.',
			options: [
				self.modeOption(STEP_MODES),
				{
					type: 'number',
					label: 'Zoom factor (0.1 - 60.0)',
					id: 'value',
					default: 1,
					min: MIN_ZOOM,
					max: MAX_ZOOM,
					step: 0.01,
					isVisibleExpression: "$(options:mode) == 'set'",
				},
				...self.stepOptions('', 1, 5),
			],
			subscribe: register,
			callback: async (event) => {
				let opt = event.options
				// Pixera only keeps the zoom of a timeline while it is selected
				let handles = (self.SELECTEDTIMELINES || []).filter((h) => h > 0)
				if (handles.length === 0) self.log('warn', 'Timeline Zoom: no timeline selected')
				let step = self.dialStep(opt)
				let op =
					opt.mode === 'set'
						? { mode: 'set', value: parseFloat(opt.value) || 1 }
						: { mode: 'step', value: opt.mode === 'decrease' ? -step : step }
				await Promise.all(handles.map((h) => self.adjustValue('timeline:' + h + ':zoom', op)))
			},
		}

		for (let kind in TRANSFORMS) {
			let transform = TRANSFORMS[kind]
			let axes = AXES.map((a) => ({ id: a, label: a }))
			if (kind === 'scale') axes.push({ id: 'all', label: 'X and Y (keep aspect ratio)' })
			actions['layer_' + kind + '_adjust'] = {
				name: 'Layer ' + transform.label + ' Adjust (Set/Step)',
				description: 'For a Stream Deck+ dial: Increase on rotate right, Decrease on rotate left',
				options: [
					...self.timelineLayerOptions(),
					{ type: 'dropdown', label: 'Axis', id: 'axis', default: kind === 'scale' ? 'all' : 'X', choices: axes },
					self.modeOption(STEP_MODES),
					{
						type: 'number',
						label: 'Value',
						id: 'value',
						default: kind === 'scale' ? 100 : 0,
						min: -100000,
						max: 100000,
						step: 0.001,
						isVisibleExpression: "$(options:mode) == 'set'",
					},
					...self.stepOptions('', transform.fine, transform.coarse),
				],
				subscribe: (action) => {
					register(action)
					// show the value as soon as the action is on a button
					let layer = parseInt(action.options[layerOptionId(parseInt(action.options.timeline))])
					if (!(layer > 0) || parseInt(action.options.timeline) === SELECTED) return
					let axesInUse = action.options.axis === 'all' ? ['X', 'Y'] : [action.options.axis]
					for (let axis of axesInUse) {
						let key = 'layer:' + layer + ':' + kind + ':' + axis
						self.activate(key)
						self.refreshValue(key)
					}
				},
				callback: async (event) => {
					let opt = event.options
					let step = self.dialStep(opt)
					let op =
						opt.mode === 'set'
							? { mode: 'set', value: parseFloat(opt.value) || 0 }
							: { mode: 'step', value: opt.mode === 'decrease' ? -step : step }
					let layers = await self.targetLayers(opt)
					if (layers.length === 0) self.log('warn', 'Layer ' + transform.label + ': no layer selected')
					await Promise.all(
						layers.map((l) =>
							opt.axis === 'all'
								? self.adjustUniformSize(l, op)
								: self.adjustValue('layer:' + l + ':' + kind + ':' + opt.axis, op),
						),
					)
				},
			}
		}
		return actions
	},

	// ---------- feedbacks ----------
	dialFeedbacks() {
		let self = this
		return {
			dial_coarse: {
				type: 'boolean',
				name: 'Dial: sensitivity is coarse',
				description: 'Changes the button style while a dial uses its coarse step',
				defaultStyle: COARSE_STYLE,
				options: [
					{ type: 'textinput', label: 'Dial name (same as in the dial actions)', id: 'dial', default: 'dial1' },
				],
				callback: (feedback) => self.DIAL_SENSITIVITY[String(feedback.options.dial || '').trim()] === 'coarse',
			},
			dial_value: {
				type: 'advanced',
				name: 'Dial: value text for this button',
				description:
					'Shows the value of one timeline or layer parameter on this button, with the fine/coarse state of its dial',
				options: [
					{
						type: 'dropdown',
						label: 'Value',
						id: 'target',
						default: 'layer_opacity',
						choices: VALUE_TARGETS.map((t) => ({ id: t.id, label: t.label })),
						disableAutoExpression: true,
					},
					// zoom always shows the selected timeline, so it has no timeline to pick
					...self
						.timelineLayerOptions("$(options:target) != 'timeline_opacity' && $(options:target) != 'timeline_zoom'")
						.map((o) =>
							o.id === 'timeline'
								? Object.assign(o, { isVisibleExpression: "$(options:target) != 'timeline_zoom'" })
								: o,
						),
					{
						type: 'dropdown',
						label: 'Axis',
						id: 'axis',
						default: 'X',
						choices: AXES.map((a) => ({ id: a, label: a })).concat([{ id: 'all', label: 'X and Y (size)' }]),
						isVisibleExpression:
							"$(options:target) == 'position' || $(options:target) == 'scale' || $(options:target) == 'rotation'",
					},
					{ type: 'textinput', label: 'First line (empty: layer or timeline name)', id: 'label', default: '' },
					{ type: 'textinput', label: 'Dial name (shows fine/coarse, empty: hide)', id: 'dial', default: 'dial1' },
				],
				callback: (feedback) => ({ text: self.dialValueText(feedback.options) }),
			},
			opacity_level: {
				type: 'boolean',
				name: 'Opacity: timeline or layer opacity level',
				description: 'Changes the button style when a timeline or layer opacity matches the condition',
				defaultStyle: { color: BLACK, bgcolor: combineRgb(255, 255, 0) },
				options: [
					{
						type: 'dropdown',
						label: 'Target',
						id: 'target',
						default: 'timeline',
						choices: [
							{ id: 'timeline', label: 'Timeline' },
							{ id: 'layer', label: 'Layer' },
						],
						disableAutoExpression: true,
					},
					...self.timelineLayerOptions("$(options:target) == 'layer'"),
					{
						type: 'dropdown',
						label: 'Condition',
						id: 'compare',
						default: 'gt',
						choices: [
							{ id: 'gt', label: 'Greater than' },
							{ id: 'gte', label: 'Greater than or equal' },
							{ id: 'eq', label: 'Equal' },
							{ id: 'lte', label: 'Less than or equal' },
							{ id: 'lt', label: 'Less than' },
						],
					},
					{ type: 'number', label: 'Opacity (%)', id: 'value', default: 0, min: 0, max: 100, step: 0.1 },
				],
				callback: (feedback) => {
					let opt = feedback.options
					let opacity = self.opacityFor(opt.target, opt)
					if (opacity === null) return false
					let pct = percent(opacity)
					let value = parseFloat(opt.value)
					switch (opt.compare) {
						case 'gte':
							return pct >= value
						case 'eq':
							return pct === value
						case 'lte':
							return pct <= value
						case 'lt':
							return pct < value
						default:
							return pct > value
					}
				},
			},
		}
	},
	// opacity for a feedback; asks Pixera when it is not known yet
	opacityFor(target, opt) {
		if (target === 'timeline' || target === 'timeline_opacity') {
			let timeline = parseInt(opt.timeline)
			if (timeline === SELECTED) timeline = (this.SELECTEDTIMELINES || [])[0]
			let tl = this.findTimelineByHandle(timeline)
			let state = this.DIAL_VALUES['timeline:' + timeline + ':opacity']
			if (state && state.value !== null && Date.now() - state.localAt < LOCAL_CHANGE_HOLD) return state.value
			if (tl && typeof tl.opacity === 'number') return tl.opacity
			if (timeline > 0) this.refreshValue('timeline:' + timeline + ':opacity')
			return null
		}
		let layer = this.displayLayer(opt)
		if (layer === null) return null
		let key = 'layer:' + layer + ':opacity'
		let state = this.activate(key)
		if (state.value === null) this.refreshValue(key)
		return state.value
	},
	dialValueText(opt) {
		let target = VALUE_TARGETS.find((t) => t.id === opt.target) || VALUE_TARGETS[0]
		let name
		let value
		if (target.id === 'timeline_opacity') {
			let timeline = parseInt(opt.timeline)
			if (timeline === SELECTED) timeline = (this.SELECTEDTIMELINES || [])[0]
			name = timeline > 0 ? this.dialTimelineName(timeline) : 'no timeline'
			let opacity = timeline > 0 ? this.opacityFor('timeline', { timeline: timeline }) : null
			value = opacity === null ? '-' : percent(opacity) + '%'
		} else if (target.id === 'timeline_zoom') {
			let timeline = (this.SELECTEDTIMELINES || [])[0]
			name = timeline > 0 ? this.dialTimelineName(timeline) : 'no timeline'
			value = '-'
			if (timeline > 0) {
				let key = 'timeline:' + timeline + ':zoom'
				if (this.activate(key).value === null) this.refreshValue(key)
				value = this.displayValue(key)
			}
		} else {
			let layer = this.displayLayer(opt)
			if (layer === null) {
				name = 'no layer'
				value = '-'
			} else {
				name = this.dialLayerName(layer)
				if (target.id === 'layer_opacity') {
					let opacity = this.opacityFor('layer', opt)
					value = opacity === null ? '-' : percent(opacity) + '%'
				} else {
					let axes = opt.axis === 'all' ? ['X', 'Y'] : AXES.includes(opt.axis) ? [opt.axis] : ['X']
					value = axes
						.map((axis) => {
							let key = 'layer:' + layer + ':' + target.id + ':' + axis
							let state = this.activate(key)
							if (state.value === null) this.refreshValue(key)
							return this.displayValue(key)
						})
						.join(' x ')
				}
			}
		}
		let short = target.short
		if (target.id === 'position' || target.id === 'rotation' || (target.id === 'scale' && opt.axis !== 'all'))
			short += ' ' + opt.axis
		let lines = [String(opt.label || '').trim() || name, short + ' ' + value]
		let dial = String(opt.dial || '').trim()
		if (dial) lines.push(this.DIAL_SENSITIVITY[dial] || 'fine')
		return lines.join('\n')
	},

	// ---------- presets ----------
	// adds a section per timeline with its dials and matching display buttons, plus the selected layer
	addDialPresets(presets, structure) {
		let self = this
		const dialPreset = (name, title, valueOptions, dial, actionId, options, fine, coarse) => {
			let step = (mode) => [
				{
					actionId: actionId,
					options: Object.assign({ mode: mode, value: 0, step_fine: fine, step_coarse: coarse, dial: dial }, options),
				},
			]
			return {
				type: 'simple',
				name: name,
				style: {
					text: title + '\\n$(pixera:' + self.dialVariableId(dial) + ')',
					size: 'auto',
					color: WHITE,
					bgcolor: BLACK,
					show_topbar: false,
				},
				// the value text comes from the dial_value feedback; the style text is only the fallback
				feedbacks: [
					{ feedbackId: 'dial_value', options: Object.assign({ axis: 'X', label: '', dial: dial }, valueOptions) },
				],
				steps: [
					{
						// pressing switches between fine and coarse, turning changes the value
						down: [{ actionId: 'dial_sensitivity', options: { dial: dial, sensitivity: 'toggle' } }],
						up: [],
						rotate_left: step('decrease'),
						rotate_right: step('increase'),
					},
				],
			}
		}
		// a plain button showing what the dial shows, orange on the coarse step; pressing it switches too
		const displayOf = (preset) => ({
			type: 'simple',
			name: preset.name + ' (display)',
			style: Object.assign({}, preset.style),
			feedbacks: preset.feedbacks.concat([
				{ feedbackId: 'dial_coarse', options: { dial: preset.steps[0].down[0].options.dial }, style: COARSE_STYLE },
			]),
			steps: [{ down: preset.steps[0].down, up: [] }],
		})
		const addSection = (id, name, list) => {
			let dials = { id: id + '_dials', type: 'simple', name: 'Dials', presets: [] }
			let displays = {
				id: id + '_displays',
				type: 'simple',
				name: 'Displays (e.g. the strip below the dials)',
				presets: [],
			}
			for (let [presetId, preset] of list) {
				presets[presetId] = preset
				dials.presets.push(presetId)
				presets[presetId + '_display'] = displayOf(preset)
				displays.presets.push(presetId + '_display')
			}
			if (list.length > 0) structure.push({ id: id, name: name, definitions: [dials, displays] })
		}
		const transformDials = [
			{ kind: 'position', axis: 'X' },
			{ kind: 'position', axis: 'Y' },
			{ kind: 'scale', axis: 'all' },
			{ kind: 'rotation', axis: 'Z' },
		]

		for (let tl of self.getTimelines()) {
			if (!tl.nameKnown) continue
			let list = []
			list.push([
				'dial_timeline_' + tl.handle + '_opacity',
				dialPreset(
					tl.name + ' Opacity',
					tl.name + '\\nOpacity',
					{ target: 'timeline_opacity', timeline: tl.handle },
					'timeline_' + tl.handle + '_opacity',
					'timeline_opacity_adjust',
					{ timeline: tl.handle },
					1,
					10,
				),
			])
			for (let layer of self.TIMELINE_LAYERS[tl.handle] || []) {
				let layerName = self.dialLayerName(layer)
				let pick = { timeline: tl.handle, [layerOptionId(tl.handle)]: layer }
				list.push([
					'dial_layer_' + layer + '_opacity',
					dialPreset(
						layerName + ' Opacity',
						layerName + '\\nOpacity',
						Object.assign({ target: 'layer_opacity' }, pick),
						'layer_' + layer + '_opacity',
						'layer_opacity_adjust',
						pick,
						1,
						10,
					),
				])
				for (let d of transformDials) {
					let t = TRANSFORMS[d.kind]
					let axisLabel = d.axis === 'all' ? '' : ' ' + d.axis
					list.push([
						'dial_layer_' + layer + '_' + d.kind + '_' + d.axis.toLowerCase(),
						dialPreset(
							layerName + ' ' + t.label + axisLabel,
							layerName + '\\n' + t.label + axisLabel,
							Object.assign({ target: d.kind, axis: d.axis }, pick),
							'layer_' + layer + '_' + d.kind + '_' + d.axis.toLowerCase(),
							'layer_' + d.kind + '_adjust',
							Object.assign({ axis: d.axis }, pick),
							t.fine,
							t.coarse,
						),
					])
				}
			}
			addSection('dials_' + tl.handle, 'Stream Deck+ dials: ' + tl.name, list)
		}

		// whatever is selected in Pixera
		addSection('dials_selected_timeline', 'Stream Deck+ dials: Selected Timeline', [
			[
				'dial_selected_zoom',
				dialPreset(
					'Selected Timeline Zoom',
					'$(pixera:selected_timeline)\\nZoom',
					{ target: 'timeline_zoom' },
					'selected_zoom',
					'timeline_zoom_adjust',
					{},
					1,
					5,
				),
			],
			[
				'dial_selected_timeline_opacity',
				dialPreset(
					'Selected Timeline Opacity',
					'$(pixera:selected_timeline)\\nOpacity',
					{ target: 'timeline_opacity', timeline: SELECTED },
					'selected_timeline_opacity',
					'timeline_opacity_adjust',
					{ timeline: SELECTED },
					1,
					10,
				),
			],
		])
		let pick = { timeline: SELECTED, layer_selected: SELECTED }
		let selected = [
			[
				'dial_selected_opacity',
				dialPreset(
					'Selected Opacity',
					'$(pixera:selected_layer)\\nOpacity',
					Object.assign({ target: 'layer_opacity' }, pick),
					'selected_opacity',
					'layer_opacity_adjust',
					pick,
					1,
					10,
				),
			],
		]
		for (let d of transformDials) {
			let t = TRANSFORMS[d.kind]
			let axisLabel = d.axis === 'all' ? '' : ' ' + d.axis
			selected.push([
				'dial_selected_' + d.kind + '_' + d.axis.toLowerCase(),
				dialPreset(
					'Selected ' + t.label + axisLabel,
					'$(pixera:selected_layer)\\n' + t.label + axisLabel,
					Object.assign({ target: d.kind, axis: d.axis }, pick),
					'selected_' + d.kind + '_' + d.axis.toLowerCase(),
					'layer_' + d.kind + '_adjust',
					Object.assign({ axis: d.axis }, pick),
					t.fine,
					t.coarse,
				),
			])
		}
		addSection('dials_selected', 'Stream Deck+ dials: Selected Layer', selected)
		let info = { id: 'dials_selected_info', type: 'simple', name: 'Selection info', presets: [] }
		const infoButton = (id, name, text) => {
			presets[id] = {
				type: 'simple',
				name: name,
				style: { text: text, size: 'auto', color: WHITE, bgcolor: BLACK, show_topbar: false },
				feedbacks: [],
				steps: [{ down: [], up: [] }],
			}
			info.presets.push(id)
		}
		infoButton(
			'display_selected_layer',
			'Selected timeline and layer',
			'$(pixera:selected_timeline)\\n$(pixera:selected_layer)',
		)
		infoButton(
			'display_selected_values',
			'Selected layer values',
			'$(pixera:selected_layer)\\nOp $(pixera:selected_opacity)%\\nX $(pixera:selected_position_x) Y $(pixera:selected_position_y)\\nSize $(pixera:selected_scale_x) Rot $(pixera:selected_rotation_z)',
		)
		structure[structure.length - 1].definitions.push(info)
	},
}
