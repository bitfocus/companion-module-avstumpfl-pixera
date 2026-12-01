import { Regex } from '@companion-module/base'
export default {
	getConfigFields() {
		return [
			{
				type: 'static-text',
				id: 'info',
				width: 12,
				label: 'Information',
				value: "AV Stumpfl Pixera JSON/TCP API",
			},
			{
				type: 'static-text',
				id: 'info_api',
				width: 12,
				label: 'API Function',
				value: "use API function at your own risk",
			},
			{
				type: 'textinput',
				id: 'host',
				label: 'Target IP',
				width: 6,
				regex: Regex.IP,
			},
			{
				type: 'number',
				id: 'port',
				width: 5,
				label: 'Port',
				default: 1400,
				min: 1,
				max: 65535,
			},
			{
				type: 'dropdown',
				id: 'monitoring_mode',
				label: 'State updates',
				tooltip:
					'Push: Pixera sends transport and cue changes the moment they happen. Poll only: the older behaviour, everything arrives with the polling below.',
				width: 6,
				default: 'onlyDiscrete',
				choices: [
					{ id: 'onlyDiscrete', label: 'Push transport/cue changes (recommended)' },
					{ id: 'none', label: 'Poll only (legacy)' },
				],
			},
			{
				type: 'checkbox',
				id: 'polling',
				label: 'Poll timecode and countdown (needed for timecode/countdown/cue variables and feedbacks)',
				width: 12,
				default: true,
			},
      		{
				type: 'dropdown',
				label: 'Polling Rate',
				id: 'polling_rate',
				isVisibleExpression: '$(options:polling)',
				width: 6,
				default: 100,
				choices: [
					{ id: 50, label: '50ms' },
					{ id: 100, label: '100ms' },
					{ id: 200, label: '200ms' },
					{ id: 500, label: '500ms' },
					{ id: 1000, label: '1000ms' },
				],
			},
		]
	},
}