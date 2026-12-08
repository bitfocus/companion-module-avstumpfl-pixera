// Workspace, preview edit and countdown feedbacks (from #53 by desertdognl).
//
// The workspace (Pixera.Ui.getAppMode) and each timeline's preview edit transport are not in
// Pixera's monitoring, so they are read twice a second along with the timeline selection. A call
// this Pixera version doesn't know is not asked again until the next reconnect.
// The countdown feedback uses the countdowns monitoring already delivers.

import { combineRgb } from '@companion-module/base'

const STATUS_POLL_INTERVAL = 500
const SELECTED = '-1'

// Pixera.Ui.setAppMode / getAppMode
const WORKSPACES = [
	{ id: '1', label: 'Screens' },
	{ id: '2', label: 'Mapping' },
	{ id: '3', label: 'Compositing (outer)' },
	{ id: '4', label: 'Compositing (inner)' },
	{ id: '5', label: 'Settings' },
	{ id: '6', label: 'Mapping Screens Feedarea' },
	{ id: '7', label: 'Control' },
]
// getPreviewEditTransportMode: 0 when preview edit is off
const PREVIEW_STATES = { 1: 'Play', 2: 'Pause', 3: 'Stop' }
// the flag of a timelineCountdowns entry
const COUNTDOWN_KINDS = { 1: 'to cue', 2: 'cue wait' }

export default {
	resetStatus() {
		this.APP_MODE = null
		this.STATUS_UNSUPPORTED = {}
		this.STATUS_LAST_POLL = 0
		this.STATUS_SELECTION = ''
	},
	workspaceLabel(mode) {
		let w = WORKSPACES.find((x) => x.id === String(mode))
		return w ? w.label : ''
	},
	previewEditLabel(tl) {
		if (!tl || tl.previewEdit === undefined) return ''
		return PREVIEW_STATES[tl.previewEdit] ? 'On (' + PREVIEW_STATES[tl.previewEdit] + ')' : 'Off'
	},
	countdownKind(tl) {
		return tl && tl.countdownKnown ? COUNTDOWN_KINDS[tl.countdownFlag] || '' : ''
	},
	// a timeline option value: a handle, a typed name, or -1 for the (first) selected timeline
	statusTimeline(value) {
		if (String(value) === SELECTED) {
			let handle = (this.SELECTEDTIMELINES || [])[0]
			return handle === undefined ? undefined : this.findTimelineByHandle(handle)
		}
		return this.findTimeline(value)
	},

	// ---------- polling (called with the selection poll) ----------
	pollStatus() {
		let now = Date.now()
		if (!this.pixera || now - this.STATUS_LAST_POLL < STATUS_POLL_INTERVAL) return
		this.STATUS_LAST_POLL = now
		// feedbacks that follow the selected timeline
		let selection = (this.SELECTEDTIMELINES || []).join(',')
		if (selection !== this.STATUS_SELECTION) {
			this.STATUS_SELECTION = selection
			this.checkFeedbacks('preview_edit_active', 'countdown_under', 'timeline_transport_is')
		}
		this.statusRead('Pixera.Ui.getAppMode', null, (mode) => {
			if (mode === this.APP_MODE) return
			this.APP_MODE = mode
			this.setVars({ workspace: this.workspaceLabel(mode) })
			this.checkFeedbacks('workspace_is')
		})
		for (let tl of this.getTimelines()) {
			this.statusRead('Pixera.Timelines.Timeline.getPreviewEditTransportMode', { handle: tl.handle }, (mode) => {
				let value = parseInt(mode) || 0
				if (value === tl.previewEdit) return
				tl.previewEdit = value
				this.updateTimelineVariables(tl)
				this.checkFeedbacks('preview_edit_active')
			})
		}
	},
	statusRead(method, params, apply) {
		if (this.STATUS_UNSUPPORTED[method]) return
		this.pixera
			.request(method, params)
			.then(apply)
			.catch((e) => {
				// a missing reply is a busy or lost connection; an error reply means Pixera doesn't know the call
				if (/got no reply|not connected|connection closed/.test(e.message)) return
				this.STATUS_UNSUPPORTED[method] = true
				this.log('info', 'Not available in this Pixera version, not asking again: ' + e.message)
			})
	},

	// ---------- feedbacks ----------
	statusFeedbacks(timelineOption) {
		let self = this
		const withSelected = (option) =>
			Object.assign({}, option, {
				choices: option.choices.concat([{ id: SELECTED, label: 'Selected timeline' }]),
				default: option.choices.length > 0 ? option.default : SELECTED,
			})
		return {
			workspace_is: {
				type: 'boolean',
				name: 'Pixera: workspace is',
				description: 'True while Pixera shows the chosen workspace',
				defaultStyle: { color: combineRgb(255, 255, 255), bgcolor: combineRgb(0, 80, 140) },
				options: [{ type: 'dropdown', label: 'Workspace', id: 'mode', default: '3', choices: WORKSPACES }],
				callback: (feedback) => self.APP_MODE !== null && String(self.APP_MODE) === String(feedback.options.mode),
			},
			preview_edit_active: {
				type: 'boolean',
				name: 'Timeline: preview edit is on',
				description: 'True while the timeline is in preview edit, optionally only in one transport state',
				defaultStyle: { color: combineRgb(0, 0, 0), bgcolor: combineRgb(255, 180, 0) },
				options: [
					withSelected(timelineOption('timeline')),
					{
						type: 'dropdown',
						label: 'Preview transport',
						id: 'state',
						default: 'any',
						choices: [
							{ id: 'any', label: 'Any' },
							{ id: '1', label: 'Play' },
							{ id: '2', label: 'Pause' },
							{ id: '3', label: 'Stop' },
						],
					},
				],
				callback: (feedback) => {
					let tl = self.statusTimeline(feedback.options.timeline)
					if (!tl || !PREVIEW_STATES[tl.previewEdit]) return false
					return feedback.options.state === 'any' || String(tl.previewEdit) === String(feedback.options.state)
				},
			},
			countdown_under: {
				type: 'boolean',
				name: 'Timeline: countdown under N seconds',
				description:
					'True while the timeline counts down to its next cue, or through a cue wait, and less than the given time is left',
				defaultStyle: { color: combineRgb(0, 0, 0), bgcolor: combineRgb(255, 140, 0) },
				options: [
					withSelected(timelineOption('timeline')),
					{ type: 'number', label: 'Seconds', id: 'seconds', default: 5, min: 0, max: 86400, step: 0.1 },
					{
						type: 'dropdown',
						label: 'Countdown',
						id: 'kind',
						default: 'any',
						choices: [
							{ id: 'any', label: 'Any' },
							{ id: '1', label: 'To the next cue' },
							{ id: '2', label: 'Cue wait' },
						],
					},
				],
				callback: (feedback) => {
					let tl = self.statusTimeline(feedback.options.timeline)
					if (!tl || !tl.countdownKnown || !COUNTDOWN_KINDS[tl.countdownFlag]) return false
					// a stopped timeline keeps its last countdown entry
					if (parseInt(tl.timelineTransport) === 3) return false
					if (feedback.options.kind !== 'any' && String(tl.countdownFlag) !== String(feedback.options.kind))
						return false
					let fps = parseFloat(tl.fps)
					let frames = parseFloat(tl.timelineCountdowns)
					let limit = parseFloat(feedback.options.seconds)
					if (!(fps > 0) || isNaN(frames) || isNaN(limit) || frames <= 0) return false
					return frames / fps < limit
				},
			},
		}
	},
}
