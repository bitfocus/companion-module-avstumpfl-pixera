import { InstanceStatus, TCPHelper } from '@companion-module/base';
import { isIP } from 'net';

// how often the watchdog checks the link, and how long without any reply before
// we treat the socket as dead (a killed Pixera can leave the TCP session half-open)
const WATCHDOG_INTERVAL = 2000;
const RX_TIMEOUT = 8000;
// a restarting engine accepts TCP well before it answers, so a socket that has
// never received anything gets a longer grace period than one that went quiet
const CONNECT_GRACE = 30000;
const REBUILD_BACKOFF_MAX = 60000;
const DISCOVERY_RETRY = 15000;
// Pixera does not announce renamed timelines, so names are re-read at this rate
const NAME_CHECK_INTERVAL = 5000;
const FRAME_HEADER = Buffer.from('pxr1');
// request() uses its own id range, so its replies never reach the numbered cases below
const REQUEST_ID_FIRST = 100000;
const REQUEST_ID_LAST = 999999;
const REQUEST_TIMEOUT = 5000;

class Pixera {
	constructor(instance, config) {
		this.instance = instance;
		let self = instance;
		//buffer for receive stream
		if (isIP(config.host) !== 4) {
			self.log('error', config.host + ' is not a valid IP');
			return;
		}
		this.config = config;
		this.rebuildCount = 0;
		this.nextRebuildAt = 0;
		this.discoveryPending = true;
		this.lastDiscovery = 0;
		this.createSocket();
		this.watchdog = setInterval(this.checkLink.bind(this), WATCHDOG_INTERVAL);
	}
	createSocket() {
		let self = this.instance;
		let config = this.config;
		if (config.host) {
			this.lastRx = Date.now();
			this.everReceived = false;
			this.socket = new TCPHelper(config.host, config.port, {
				reconnect: true,
				reconnect_interval: 2000,
			});
			this.socket.on('status_change', function (status, message) {
				self.updateStatus(status, message);
			});

			this.socket.on('error', function (err) {
				self.log('error', 'Network error: ' + err.message);
				this.markLinkDown('socket error');
			}.bind(this));

			// TCPHelper emits end (not disconnect/close) when the far side closes
			// cleanly; without this the watchdog is the only thing that notices
			this.socket.on('end', function () {
				self.log('debug', 'Close Connection.');
				this.markLinkDown('connection closed');
			}.bind(this));
			this.socket.on('connect', () => {
				this.onConnected();
			});
			// pxr1 framing: 4 header bytes, a little-endian uint32 body length, then a UTF-8 JSON body.
			// Replies can arrive split over several chunks or several in one chunk, so bytes are
			// collected until a whole frame is there.
			this.rxBuffer = Buffer.alloc(0);
			this.socket.on('data', (chunk) => {
				this.lastRx = Date.now();
				this.everReceived = true;
				this.rebuildCount = 0;
				this.rxBuffer = this.rxBuffer.length ? Buffer.concat([this.rxBuffer, chunk]) : chunk;
				while (this.rxBuffer.length >= 8) {
					if (this.rxBuffer.compare(FRAME_HEADER, 0, 4, 0, 4) !== 0) {
						self.log('warn', 'Dropping data without a pxr1 header');
						this.rxBuffer = Buffer.alloc(0);
						break;
					}
					let length = this.rxBuffer.readUInt32LE(4);
					if (this.rxBuffer.length < 8 + length) break;
					let body = this.rxBuffer.toString('utf8', 8, 8 + length);
					this.rxBuffer = this.rxBuffer.subarray(8 + length);
					this.processReceivedData(body);
				}
			});
		}
	}
	destroy() {
		let self = this.instance;
		clearInterval(self.retry_interval);
		clearInterval(self.getSelectedTimelines);
		clearInterval(this.watchdog);
		clearTimeout(this.timelineRefreshTimer);
		if (this.pending) {
			for (let job of this.pending.values()) {
				clearTimeout(job.timer);
				job.reject(new Error('connection closed'));
			}
			this.pending.clear();
		}
		if (this.socket) {
			this.socket.destroy();
			delete this.socket;
		}
	}
	onConnected() {
		let self = this.instance;
		let config = this.config;
		self.log('info', 'Pixera Connected');
		// guard against a connect without an intervening close leaving orphaned timers
		clearInterval(self.retry_interval);
		clearInterval(self.getSelectedTimelines);
		self.PIXERA_LINK_UP = true;
		this.lastRx = Date.now();
		self.updateStatus(InstanceStatus.Ok);
		//use version to filter commands
		this.send(1, 'Pixera.Utility.getApiRevision');
		//send message to get reply
		this.sendParams(99, 'Pixera.Utility.setShowContextInReplies', {
			doShow: true,
		});
		this.applyMonitoringMode();
		self.setVars({ connected: 'true' });
		self.scheduleRefresh();
		this.runDiscovery();
		if (self.config.polling) {
			//self.log('debug',config.polling_rate);
			self.retry_interval = setInterval(
				this.retry.bind(this),
				config.polling_rate
			); //ms for pool timelinestate
			this.retry();
		}
		self.getSelectedTimelines = setInterval(
			this.getSelectedTimeline.bind(this),
			100
		); //ms for pool selected Timelines
		this.getSelectedTimeline();
	}
	markLinkDown(reason) {
		let self = this.instance;
		clearInterval(self.retry_interval);
		clearInterval(self.getSelectedTimelines);
		if (self.PIXERA_LINK_UP === false) {
			return;
		}
		self.PIXERA_LINK_UP = false;
		// drop cached engine state so feedbacks can't keep reporting a dead system as connected
		self.LIVESYSTEM_STATE = {};
		self.updateStatus(InstanceStatus.Disconnected, reason);
		self.setVars({ connected: 'false' });
		self.updateLiveSystemVariables();
		self.checkFeedbacks('livesystem_state', 'livesystem_connected');
	}
	// push discrete changes (transport, cues applied, cues/timelines added/removed)
	// as events; continuous values (positions, countdowns) stay on pollMonitoring
	applyMonitoringMode() {
		let mode = this.config.monitoring_mode || 'onlyDiscrete';
		this.sendParams(62, 'Pixera.Utility.setMonitoringEventMode', { mode: mode });
	}
	// timelines were added/removed in Pixera: rebuild the timeline list from scratch
	refreshTimelines() {
		let self = this.instance;
		if (this.timelineRefreshTimer) clearTimeout(this.timelineRefreshTimer);
		this.timelineRefreshTimer = setTimeout(() => {
			this.timelineRefreshTimer = undefined;
			self.CHOICES_TIMELINENAME = [{ label: '', id: 0 }];
			self.CHOICES_TIMELINEHANDLE = [];
			self.CHOICES_TIMELINEFEEDBACK = [];
			self.CUES = {};
			this.initTimelines();
		}, 300);
	}
	// monitoring only reports positions that change, so a stopped or paused
	// timeline would never get a value: ask for it directly
	requestPosition(timelineHandle) {
		this.sendParams(75, 'Pixera.Timelines.Timeline.getCurrentTime', {
			handle: timelineHandle,
		});
	}
	requestCues(timelineHandle) {
		this.sendParams(70, 'Pixera.Timelines.Timeline.getCues', {
			handle: timelineHandle,
		});
	}
	requestCueDetails(cueHandle) {
		this.sendParams(71, 'Pixera.Timelines.Cue.getAttributes', {
			handle: cueHandle,
		});
		this.sendParams(72, 'Pixera.Timelines.Cue.getTime', { handle: cueHandle });
	}
	// one monitoring subject, from a pollMonitoring reply or a pushed monEvent
	handleMonitoringSubject(name, entries, touched) {
		let self = this.instance;
		if (!Array.isArray(entries)) return;
		let handlesOf = () => {
			let out = [];
			for (let e of entries) {
				if (e && Array.isArray(e.handles)) out = out.concat(e.handles);
			}
			return out;
		};
		switch (name) {
			case 'timelineTransport':
				for (let e of entries) {
					let tl = self.findTimelineByHandle(e.handle);
					if (!tl) continue;
					tl.timelineTransport = e.value;
					this.requestPosition(tl.handle);
					touched.timelines.add(tl);
					touched.feedbacks.add('timeline_state');
					touched.feedbacks.add('timeline_transport_is');
					touched.feedbacks.add('countdown_under');
				}
				break;
			case 'timelinePositions':
				for (let e of entries) {
					let tl = self.findTimelineByHandle(e.handle);
					if (!tl) continue;
					tl.timelinePositions = e.value;
					tl.positionKnown = true;
					touched.timelines.add(tl);
					touched.feedbacks.add('timeline_positions');
					if (self.recomputeCueState(tl)) touched.cues = true;
				}
				break;
			case 'timelineCountdowns':
				for (let e of entries) {
					let tl = self.findTimelineByHandle(e.handle);
					if (!tl) continue;
					tl.timelineCountdowns = e.value;
					tl.countdownFlag = e.flag;
					tl.countdownKnown = true;
					touched.timelines.add(tl);
					touched.feedbacks.add('timeline_countdowns');
					touched.feedbacks.add('countdown_under');
				}
				break;
			case 'cueApplied':
				for (let h of handlesOf()) {
					let cue = self.CUES[h];
					if (!cue) continue;
					let tl = self.findTimelineByHandle(cue.timeline);
					if (!tl) continue;
					tl.currentCue = h;
					self.recomputeCueState(tl);
					touched.timelines.add(tl);
					touched.cues = true;
				}
				break;
			case 'cueAdded':
			case 'cueChanged':
				for (let h of handlesOf()) {
					if (self.CUES[h]) {
						this.requestCueDetails(h);
					} else {
						// unknown cue: find its timeline, then reload that timeline's cue list
						this.sendParams(76, 'Pixera.Timelines.Cue.getTimeline', { handle: h });
					}
				}
				break;
			case 'cueRemoved':
				for (let h of handlesOf()) {
					let cue = self.CUES[h];
					if (!cue) continue;
					delete self.CUES[h];
					let tl = self.findTimelineByHandle(cue.timeline);
					if (tl) {
						tl.cues = tl.cues.filter((c) => c != h);
						if (tl.currentCue == h) tl.currentCue = null;
						self.recomputeCueState(tl);
						touched.timelines.add(tl);
					}
					touched.cues = true;
					touched.structure = true;
				}
				break;
			case 'timelineAdded':
			case 'timelineRemoved':
				this.refreshTimelines();
				break;
		}
	}
	// apply what a batch of monitoring subjects changed: variables, feedbacks, definitions
	flushMonitoring(touched) {
		let self = this.instance;
		for (let tl of touched.timelines) self.updateTimelineVariables(tl);
		if (touched.cues) {
			touched.feedbacks.add('cue_active');
			touched.feedbacks.add('cue_is_next');
		}
		if (touched.feedbacks.size > 0) self.checkFeedbacks(...touched.feedbacks);
		if (touched.structure) self.scheduleRefresh();
	}
	newTouched() {
		return { timelines: new Set(), feedbacks: new Set(), cues: false, structure: false };
	}
	runDiscovery() {
		this.discoveryPending = true;
		this.lastDiscovery = Date.now();
		this.initVariables();
		this.initLiveSystems();
		this.initOutputs();
		this.initStudioCameras();
		this.initProjectors();
		//don't get resources because it take to long
		//this.initResources();
		this.initResourceFolders();
		/*this.initTranscodingFolders();*/
		this.initTimelines();
		this.initScreens();
	}
	checkLink() {
		let self = this.instance;
		if (!this.socket || !this.socket.isConnected) {
			this.markLinkDown('not connected');
			return;
		}
		let now = Date.now();
		let timeout = this.everReceived ? RX_TIMEOUT : CONNECT_GRACE;
		if (now - this.lastRx > timeout && now >= this.nextRebuildAt) {
			this.rebuildCount += 1;
			this.nextRebuildAt =
				now +
				Math.min(
					REBUILD_BACKOFF_MAX,
					WATCHDOG_INTERVAL * Math.pow(2, this.rebuildCount)
				);
			self.log(
				'error',
				'No reply from Pixera for ' + timeout + 'ms, rebuilding connection'
			);
			this.markLinkDown('no reply from Pixera');
			this.rebuildSocket();
			return;
		}
		// keeps traffic flowing so lastRx stays meaningful even when polling is off
		this.send(1, 'Pixera.Utility.getApiRevision');
		// values monitoring does not report: refresh them at the watchdog rate
		for (let tl of self.getTimelines()) {
			this.sendParams(74, 'Pixera.Timelines.Timeline.getOpacity', {
				handle: tl.handle,
			});
			if (parseInt(tl.timelineTransport) !== 1) this.requestPosition(tl.handle);
		}
		if (now - (this.lastNameCheck || 0) >= NAME_CHECK_INTERVAL) {
			this.lastNameCheck = now;
			for (let tl of self.getTimelines()) {
				this.sendParams(77, 'Pixera.Timelines.Timeline.getAttributes', {
					handle: tl.handle,
				});
			}
		}
		if (!self.config.polling) {
			for (let i = 0; i < self.CHOICES_LIVESYSTEMHANDLE.length; i++) {
				this.sendParams(61, 'Pixera.LiveSystems.LiveSystem.getState', {
					handle: self.CHOICES_LIVESYSTEMHANDLE[i],
				});
			}
		}
		// discovery runs on connect, which can land before the engine is ready to
		// answer; without this the dropdowns stay empty until a manual reconnect
		if (this.discoveryPending && now - this.lastDiscovery > DISCOVERY_RETRY) {
			self.log('info', 'No live systems yet, retrying discovery');
			this.runDiscovery();
		}
	}
	rebuildSocket() {
		if (this.socket) {
			this.socket.destroy();
			delete this.socket;
		}
		this.createSocket();
	}
	generateCommand(id, method, params) {
		let self = this.instance;
		if (id == undefined || !method) {
			self.log('error', 'missing method or id in generate');
			return;
		}
		let command = {
			jsonrpc: '2.0',
			id: id,
			method: method,
		};
		if (params) {
			command.params = params;
		}
		return command;
	}
	send(id, method) {
		if (id == undefined || !method) {
			self.log('error', 'missing id,method or param in send');
			return;
		}
		this.sendParams(id, method, null);
	}
	sendParams(id, method, params) {
		let self = this.instance;
		if (id == undefined || !method) {
			self.log('error', 'missing id,method or param in sendParams');
			self.log('debug', id + ' - ' + method + ' - ' + params);
			return;
		}
		let msg = this.generateCommand(id, method, params);
		let sendBuffer = this.prependHeader(JSON.stringify(msg));
		if (sendBuffer) {
			this.sendBuffer(sendBuffer);
		}
	}
	// Sends a command and resolves with its result. Each call gets its own id, so
	// several requests can be in flight at once without sharing state.
	request(method, params) {
		return new Promise((resolve, reject) => {
			if (!this.socket || !this.socket.isConnected) {
				reject(new Error('Pixera not connected'));
				return;
			}
			if (!this.pending) this.pending = new Map();
			if (!this.nextRequestId || this.nextRequestId >= REQUEST_ID_LAST) this.nextRequestId = REQUEST_ID_FIRST;
			else this.nextRequestId++;
			let id = this.nextRequestId;
			let timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(method + ' got no reply'));
			}, REQUEST_TIMEOUT);
			this.pending.set(id, { resolve, reject, timer, method });
			this.sendParams(id, method, params);
		});
	}
	settleRequest(jsonData) {
		let job = this.pending && this.pending.get(jsonData.id);
		if (!job) return false;
		this.pending.delete(jsonData.id);
		clearTimeout(job.timer);
		if (jsonData.error) {
			let message = jsonData.error.message || JSON.stringify(jsonData.error);
			job.reject(new Error(job.method + ': ' + message));
		} else {
			job.resolve(jsonData.result);
		}
		return true;
	}
	prependHeader(body) {
		let payload = Buffer.from(body, 'utf8');
		let header = Buffer.alloc(8);
		FRAME_HEADER.copy(header, 0);
		header.writeUInt32LE(payload.length, 4);
		return Buffer.concat([header, payload]);
	}
	sendBuffer(cmd) {
		let self = this.instance;
		//enable this for debugging to see send out commands
		//self.log('debug', cmd.toString('utf8'));
		if (this.socket && this.socket.isConnected) {
			this.socket.send(cmd);
		} else {
			self.log('error', 'Pixera not connected. Can not send command');
		}
	}
	pool() {
		let self = this.instance;
		this.send(10000, 'Pixera.Utility.pollMonitoring');
	}
	getSelectedTimeline() {
		let self = this.instance;
		this.send(10001, 'Pixera.Timelines.getTimelinesSelected');
	}
	retry() {
		let self = this.instance;
		this.pool();
		for (let i = 0; i < self.CHOICES_LIVESYSTEMHANDLE.length; i++) {
			this.sendParams(61, 'Pixera.LiveSystems.LiveSystem.getState', {
				handle: self.CHOICES_LIVESYSTEMHANDLE[i],
			});
		}
	}
	initLiveSystems() {
		let self = this.instance;
		this.send(15, 'Pixera.LiveSystems.getLiveSystems');
	}
	initOutputs() {
		let self = this.instance;
		this.send(21, 'Pixera.LiveSystems.getLiveSystems');
	}
	initStudioCameras() {
		let self = this.instance;
		this.send(17, 'Pixera.Screens.getStudioCameras');
	}
	initProjectors() {
		let self = this.instance;
		this.send(19, 'Pixera.Projectors.getProjectors');
		this.send(20, 'Pixera.Projectors.getProjectorNames');
	}
	initResources() {
		let self = this.instance;
		this.send(35, 'Pixera.Resources.getResources');
	}
	initResourceFolders() {
		let self = this.instance;
		this.send(48, 'Pixera.Resources.getResourceFolders');
	} /*
  initTranscodingFolders(){
    let self = this.instance;
		this.send(51,'Pixera.Resources.getTranscodingFolders');
  }*/
	initTimelines() {
		let self = this.instance;
		this.send(11, 'Pixera.Timelines.getTimelines');
	}
	initVariables() {
		let self = this.instance;

		self.CHOICES_LIVESYSTEMNAME = [{ label: '', id: 0 }];
		self.CHOICES_LIVESYSTEMHANDLE = '';
		self.LIVESYSTEM_STATE = {};
		self.CHOICES_OUTPUTNAME = [{ label: '', id: 0 }];
		self.CHOICES_OUTPUTHANDLE = [];
		self.CHOICES_STUDIOCAMERANAME = [{ label: '', id: 0 }];
		self.CHOICES_STUDIOCAMERAHANDLE = [];
		self.CHOICES_PROJECTORNAME = [{ label: '', id: 0 }];
		self.CHOICES_PROJECTORHANDLE = [];
		self.CHOICES_RESOURCENAME = [{ label: '', id: 0 }];
		self.CHOICES_RESOURCEHANDLE = [];
		self.CHOICES_RESOURCEFOLDERNAME = [{ label: '', id: 0 }];
		self.CHOICES_RESOURCEFOLDERHANDLE = [];
		/*
    self.CHOICES_TRANSCODEFOLDERNAME = [{label: '',id:0}]
    */
		self.CHOICES_TIMELINENAME = [{ label: '', id: 0 }];
		self.CHOICES_TIMELINEHANDLE = [];
		self.CHOICES_TIMELINEFEEDBACK = [];
		self.CHOICES_SCREENNAME = [{ label: '', id: 0 }];
		self.CHOICES_SCREENHANDLE = [];
		self.CHOICES_CUENAME = [];
		self.CHOICES_CUEHANDLE = [];
		self.CHOICES_FADELIST = [];
		self.SELECTEDTIMELINES = [];
		self.CUES = {};

		self.INDEX_LIVESYSTEM = 0;
		self.INDEX_STUDIOCAMERA = 0;
		self.INDEX_OUTPUT = 0;
		self.INDEX_RESOURCE = 0;
		self.INDEX_RESOURCEFOLDER = 0;
		self.resetDials();
		self.resetStatus();
	}
	initScreens() {
		let self = this.instance;
		this.send(13, 'Pixera.Screens.getScreens');
		this.send(14, 'Pixera.Screens.getScreenNames');
	}
	processReceivedData(data) {
		let self = this.instance;
		try {
			let jsonData = JSON.parse(data);
			// pushed monitoring event (setMonitoringEventMode)
			if (jsonData.type === 'monEvent') {
				let touched = this.newTouched();
				this.handleMonitoringSubject(jsonData.name, jsonData.entries, touched);
				this.flushMonitoring(touched);
				return;
			}
			if (jsonData.id == undefined) {
				self.log('debug', 'id is missing in rec data: ' + data);
				return;
			}
			if (this.settleRequest(jsonData)) return;
			switch (jsonData.id) {
				case 0: //none
					break;

				case 1: //set version
					{
						let result = jsonData.result;
						if (self.VERSION !== result) {
							self.VERSION = result;
							self.setVars({ api_revision: result });
						}
					}
					break;

				case 11: //get timeline list
					{
						let result = Array.isArray(jsonData.result) ? jsonData.result : [];
						self.CHOICES_TIMELINEHANDLE = result.slice();
						// -1 stands for "whatever timelines are selected in Pixera"
						self.CHOICES_TIMELINEHANDLE.push(-1);
						self.CHOICES_TIMELINENAME = [
							{ label: '', id: 0 },
							{ label: 'Selected Timeline', id: -1 },
						];
						self.CHOICES_TIMELINEFEEDBACK = [];
						self.CUES = {};
						for (let i = 0; i < result.length; i++) {
							//set feedback timeline array
							self.CHOICES_TIMELINEFEEDBACK.push({
								handle: result[i],
								index: i,
								timelineTransport: '0',
								timelinePositions: '0',
								timelineCountdowns: '0',
								name: '0',
								nameKnown: false,
								fps: '0',
								cues: [],
								currentCue: null,
								nextCue: null,
								positionKnown: false,
								countdownKnown: false,
							}); //set timeline variable for feedback
							//get attributes for each timeline
							this.sendParams(12, 'Pixera.Timelines.Timeline.getAttributes', {
								handle: result[i],
							});
							// monitoring only reports changes, so ask for the starting values
							this.sendParams(73, 'Pixera.Timelines.Timeline.getTransportMode', {
								handle: result[i],
							});
							this.sendParams(74, 'Pixera.Timelines.Timeline.getOpacity', {
								handle: result[i],
							});
							this.requestPosition(result[i]);
							this.requestCues(result[i]);
						}
						self.scheduleRefresh();
					}
					break;
				case 12: //get timeline attributes
					{
						//self.log('debug', 'timeline infos: ' + data);

						let result = jsonData.result;
						let context = jsonData.context;
						let handle = context['handle'];
						if (result == null) break;
						for (var i = 0; i < self.CHOICES_TIMELINEHANDLE.length; i++) {
							if (self.CHOICES_TIMELINEHANDLE[i] == handle && handle != -1) {
								self.CHOICES_TIMELINENAME.push({
									label: result['name'],
									id: self.CHOICES_TIMELINEHANDLE[i],
								}); //set timeline name for dropdown menu
								break;
							}
						}
						for (var k = 0; k < self.CHOICES_TIMELINEFEEDBACK.length; k++) {
							if (self.CHOICES_TIMELINEFEEDBACK[k]['handle'] == handle) {
								self.CHOICES_TIMELINEFEEDBACK[k]['name'] = result['name']; //set timeline name for feedback
								self.CHOICES_TIMELINEFEEDBACK[k]['nameKnown'] = true;
								self.CHOICES_TIMELINEFEEDBACK[k]['fps'] = result['fps']; //set timeline fps for feedback
							}
						}
						// the layer dropdowns of the dial actions
						self.refreshLayers(handle).catch((e) => self.log('debug', 'Layers: ' + e.message));
						self.scheduleRefresh();
					}
					break;
				case 13: //Pixera.Screens.getScreens
					{
						let result = jsonData.result;
						if (result != null) {
							self.CHOICES_SCREENHANDLE = result;
						}
						self.scheduleRefresh();
					}
					break;
				case 14: //Pixera.Screens.getScreenNames
					{
						let result = jsonData.result;
						if (result != null) {
							for (var i = 0; i < result.length; i++) {
								self.CHOICES_SCREENNAME.push({
									label: result[i],
									id: self.CHOICES_SCREENHANDLE[i],
								});
							}
						}
						self.scheduleRefresh();
					}
					break;
				case 15: //Pixera.LiveSystems.getLiveSystems
					{
						let result = jsonData.result;
						self.INDEX_LIVESYSTEM = 0;
						if (result != null) {
							if (result.length > 0) {
								this.discoveryPending = false;
							}
							self.CHOICES_LIVESYSTEMHANDLE = result;
							for (let i = 0; i < result.length; i++) {
								this.sendParams(16, 'Pixera.LiveSystems.LiveSystem.getName', {
									handle: result[i],
								});
								this.sendParams(61, 'Pixera.LiveSystems.LiveSystem.getState', {
									handle: result[i],
								});
							}
						}
						self.scheduleRefresh();
					}
					break;
				case 16: //Pixera.LiveSystems.LiveSystem.getName
					{
						let result = jsonData.result;
						if (result != null) {
							self.CHOICES_LIVESYSTEMNAME.push({
								label: result,
								id: self.CHOICES_LIVESYSTEMHANDLE[self.INDEX_LIVESYSTEM],
							});
							self.INDEX_LIVESYSTEM += 1;
						}
						// refresh re-registers feedbacks so dropdowns in the UI pick up the discovered names
						// (feedback definitions are captured at connect, before live systems are known)
						self.scheduleRefresh();
					}
					break;
				case 17: //Pixera.Screens.getStudioCameras
					{
						let result = jsonData.result;
						self.INDEX_STUDIOCAMERA = 0;
						if (result != null) {
							self.CHOICES_STUDIOCAMERAHANDLE = result;
							for (let i = 0; i < result.length; i++) {
								this.sendParams(18, 'Pixera.Screens.StudioCamera.getName', {
									handle: result[i],
								});
							}
						}
						self.scheduleRefresh();
					}
					break;
				case 18: //Pixera.Screens.StudioCamera.getName
					{
						let result = jsonData.result;
						if (result != null) {
							self.CHOICES_STUDIOCAMERANAME.push({
								label: result,
								id: self.CHOICES_STUDIOCAMERAHANDLE[self.INDEX_STUDIOCAMERA],
							});
							self.INDEX_STUDIOCAMERA += 1;
						}
						self.scheduleRefresh();
					}
					break;
				case 19: //Pixera.Projectors.getProjectors
					{
						let result = jsonData.result;
						if (result != null) {
							self.CHOICES_PROJECTORHANDLE = result;
						}
						self.scheduleRefresh();
					}
					break;
				case 20: //Pixera.Projectors.getProjectorNames
					{
						let result = jsonData.result;
						if (result != null) {
							for (var i = 0; i < result.length; i++) {
								self.CHOICES_PROJECTORNAME.push({
									label: result[i],
									id: self.CHOICES_PROJECTORHANDLE[i],
								});
							}
						}
						self.scheduleRefresh();
					}
					break;
				case 21: //Pixera.LiveSystems.getLiveSystems
					{
						let result = jsonData.result;
						if (result != null) {
							for (let i = 0; i < result.length; i++) {
								this.sendParams(
									22,
									'Pixera.LiveSystems.LiveSystem.getEnabledOutputs',
									{ handle: result[i] }
								);
							}
						}
						self.scheduleRefresh();
					}
					break;
				case 22: //Pixera.LiveSystems.LiveSystem.getEnabledOutputs
					{
						let result = jsonData.result;
						self.INDEX_OUTPUT = 0;
						if (result != null) {
							for (let i = 0; i < result.length; i++) {
								self.CHOICES_OUTPUTHANDLE.push(result[i]);
								this.sendParams(23, 'Pixera.LiveSystems.Output.getName', {
									handle: result[i],
								});
							}
						}
						self.scheduleRefresh();
					}
					break;
				case 23: //Pixera.LiveSystems.Output.getName
					{
						let result = jsonData.result;
						if (result != null) {
							self.CHOICES_OUTPUTNAME.push({
								label: result,
								id: self.CHOICES_OUTPUTHANDLE[self.INDEX_OUTPUT],
							});
							self.INDEX_OUTPUT += 1;
						}
						self.scheduleRefresh();
					}
					break;
				case 24: //Pixera.LiveSystems.LiveSystem.getAudioMasterMute
					{
						let result = jsonData.result;
						if (result != null) {
							this.sendParams(
								0,
								'Pixera.LiveSystems.LiveSystem.setAudioMasterMute',
								{
									handle: self.LIVESYSTEM_SETAUDIOMASTER_MUTE_LIVESYSTEM,
									channel: self.LIVESYSTEM_SETAUDIOMASTER_MUTE_CHANNEL,
									state: !result,
								}
							);
						}
					}
					break;
				case 25: //Pixera.LiveSystems.Output.getActive
					{
						let result = jsonData.result;
						if (result != null) {
							this.sendParams(0, 'Pixera.LiveSystems.Output.setActive', {
								handle: self.OUTPUT_STATUS_OUTPUT,
								active: !result,
							});
						}
					}
					break;
				case 26: //Pixera.LiveSystems.Output.getIdentify
					{
						let result = jsonData.result;
						if (result != null) {
							this.sendParams(0, 'Pixera.LiveSystems.Output.setIdentify', {
								handle: self.OUTPUT_STATUS_OUTPUT,
								state: !result,
							});
						}
					}
					break;
				case 27: //Pixera.LiveSystems.Output.getIsOutputAggregate
					{
						let result = jsonData.result;
						if (result != null) {
							this.sendParams(
								0,
								'Pixera.LiveSystems.Output.setIsOutputAggregate',
								{ handle: self.OUTPUT_STATUS_OUTPUT, state: !result }
							);
						}
					}
					break;
				case 28: //Pixera.Screens.StudioCamera.getTrackingInputPause
					{
						let result = jsonData.result;
						if (result != null) {
							this.sendParams(
								0,
								'Pixera.Screens.StudioCamera.setTrackingInputPause',
								{
									handle: self.SCREEN_STUDIOCAMERA_TRACKING_STUDIOCAMERA,
									pause: !result,
								}
							);
						}
					}
					break;
				case 29: //Pixera.Screens.StudioCamera.getUsePositionPropertiesFromTracking
					{
						let result = jsonData.result;
						if (result != null) {
							this.sendParams(
								0,
								'Pixera.Screens.StudioCamera.setUsePositionPropertiesFromTracking',
								{
									handle: self.SCREEN_STUDIOCAMERA_TRACKING_STUDIOCAMERA,
									pause: !result,
								}
							);
						}
					}
					break;
				case 30: //Pixera.Screens.StudioCamera.getUseRotationPropertiesFromTracking
					{
						let result = jsonData.result;
						if (result != null) {
							this.sendParams(
								0,
								'Pixera.Screens.StudioCamera.setUseRotationPropertiesFromTracking',
								{
									handle: self.SCREEN_STUDIOCAMERA_TRACKING_STUDIOCAMERA,
									pause: !result,
								}
							);
						}
					}
					break;
				case 31: //Pixera.Projectors.Projector.getBlackout
					{
						let result = jsonData.result;
						if (result != null) {
							this.sendParams(0, 'Pixera.Projectors.Projector.setBlackout', {
								handle: self.PROJECTOR_BLACKOUT_PROJECTOR,
								isActive: !result,
							});
						}
					}
					break;
				case 32: //Pixera.Timelines.Timeline.createLayer
					{
						let result = jsonData.result;
						if (result != null) {
							this.sendParams(0, 'Pixera.Timelines.Layer.setName', {
								handle: result,
								name: self.CREATE_LAYER_NAME,
							});
						}
					}
					break;
				case 33: //Pixera.Timelines.Timeline.CueHandle -> Pixera.Timelines.Cue.blendToThis
					{
						let result = jsonData.result;
						let context = jsonData.context;
						let handleTimeline = context['handle'];
						let fps = 60;
						if (result != null) {
							for (let k = 0; k < self.CHOICES_TIMELINEFEEDBACK.length; k++) {
								if (
									self.CHOICES_TIMELINEFEEDBACK[k]['handle'] ==
										handleTimeline &&
									self.CHOICES_TIMELINEFEEDBACK[k]['fps'] != 0
								) {
									fps = self.CHOICES_TIMELINEFEEDBACK[k]['fps'];
									break;
								}
							}
							let time = self.CHOICES_BLENDNAME_FRAMES / fps;
							/*this.sendParams(0,'Pixera.Timelines.Cue.blendToThis',{'handle':result,'blendDurationInSeconds':time});*/
							this.sendParams(0, 'Pixera.Timelines.Cue.blendToThis', {
								handle: result,
								blendDuration: time,
							});
						}
					}
					break;
				case 34: //Pixera.Timelines.Timeline.getCurrentTime
					{
						let result = jsonData.result;
						if (result != null) {
							let name = self.TIMELINE_CREATE_CUE_NAME;
							let operation = self.TIMELINE_CREATE_CUE_CUEOPERATION;

							this.sendParams(0, 'Pixera.Timelines.Timeline.createCue', {
								handle: jsonData.context.handle,
								name: name,
								timeInFrames: result,
								operation: operation,
							});
						}
					}
					break;
				case 35: //Pixera.Resources.getResources
					{
						let result = jsonData.result;
						self.INDEX_RESOURCE = 0;
						if (result != null) {
							for (let i = 0; i < result.length; i++) {
								self.CHOICES_RESOURCEHANDLE.push(result[i]);
								this.sendParams(36, 'Pixera.Resources.Resource.getName', {
									handle: result[i],
								});
							}
						}
						self.scheduleRefresh();
					}
					break;
				case 36: //Pixera.Resources.Resource.getName()
					{
						let result = jsonData.result;
						if (result != null) {
							self.CHOICES_RESOURCENAME.push({
								label: result,
								id: self.CHOICES_RESOURCEHANDLE[self.INDEX_RESOURCE],
							});
							self.INDEX_RESOURCE += 1;
						}
						self.scheduleRefresh();
					}
					break;
				case 37: //Pixera.Resources.Resource.getUseGradient
					{
						let result = jsonData.result;
						if (result != null) {
							self.log('warn', 'Result: ' + result);
							this.sendParams(0, 'Pixera.Resources.Resource.setUseGradient', {
								handle: self.RESOURCE_SETTINGS_COLOR_RESOURCE,
								useGradient: !result,
							});
						}
					}
					break;
				case 39: //Pixera.Timelines.Layer.getInst -> Pixera.Timelines.Layer.muteLayer
				case 40: //Pixera.Timelines.Layer.getInst -> Pixera.Timelines.Layer.unMuteLayer
				case 41: //Pixera.Timelines.Layer.getInst -> Pixera.Timelines.Layer.muteAudio
				case 42: //Pixera.Timelines.Layer.getInst -> Pixera.Timelines.Layer.unMuteAudio
					{
						let result = jsonData.result;
						let muteMethod = 'Pixera.Timelines.Layer.muteLayer';
						if (jsonData.id == 40) {
							muteMethod = 'Pixera.Timelines.Layer.unMuteLayer';
						} else if (jsonData.id == 41) {
							muteMethod = 'Pixera.Timelines.Layer.muteAudio';
						} else if (jsonData.id == 42) {
							muteMethod = 'Pixera.Timelines.Layer.unMuteAudio';
						}
						this.sendParams(0, muteMethod, { handle: result });
					}
					break;
				case 43: //Pixera.Timelines.Layer.getInst -> Pixera.Timelines.Layer.resetLayer
					{
						let result = jsonData.result;
						if (result != null) {
							this.sendParams(0, 'Pixera.Timelines.Layer.resetLayer', {
								handle: result,
							});
						}
					}
					break;
				case 44: //Pixera.Timelines.Layer.getInst
				case 45: //Pixera.Timelines.Layer.getInst
					{
						self.MUTE_TOGGLE_LAYER = jsonData.result;
						if (jsonData.id == 45) {
							this.sendParams(47, 'Pixera.Timelines.Layer.getIsAudioMuted', {
								handle: self.MUTE_TOGGLE_LAYER,
							});
						} else {
							this.sendParams(46, 'Pixera.Timelines.Layer.getIsLayerMuted', {
								handle: self.MUTE_TOGGLE_LAYER,
							});
						}
					}
					break;
				case 46: //Pixera.Timelines.Layer.getIsLayerMuted
				case 47: //Pixera.Timelines.Layer.getIsAudioMuted
					{
						let result = jsonData.result;
						if (result == true) {
							if (jsonData.id == 46) {
								this.sendParams(0, 'Pixera.Timelines.Layer.unMuteLayer', {
									handle: self.MUTE_TOGGLE_LAYER,
								});
							} else {
								this.sendParams(0, 'Pixera.Timelines.Layer.unMuteAudio', {
									handle: self.MUTE_TOGGLE_LAYER,
								});
							}
						} else {
							if (jsonData.id == 46) {
								this.sendParams(0, 'Pixera.Timelines.Layer.muteLayer', {
									handle: self.MUTE_TOGGLE_LAYER,
								});
							} else {
								this.sendParams(0, 'Pixera.Timelines.Layer.muteAudio', {
									handle: self.MUTE_TOGGLE_LAYER,
								});
							}
						}
					}
					break;
				case 48: //Pixera.Resources.getResourceFolders
					{
						let result = jsonData.result;
						self.INDEX_RESOURCEFOLDER = 0;
						if (result != null) {
							for (let i = 0; i < result.length; i++) {
								this.sendParams(
									49,
									'Pixera.Resources.ResourceFolder.getResourceFolders',
									{ handle: result[i] }
								);
							}
						}
						self.scheduleRefresh();
					}
					break;
				case 49: //Pixera.Resources.ResourceFolder.getResourceFolders
					{
						let result = jsonData.result;
						self.INDEX_RESOURCEFOLDER = 0;
						if (result != null) {
							for (let i = 0; i < result.length; i++) {
								self.CHOICES_RESOURCEFOLDERHANDLE.push(result[i]);
								this.sendParams(50, 'Pixera.Resources.ResourceFolder.getName', {
									handle: result[i],
								});
							}
						}
						self.scheduleRefresh();
					}
					break;
				case 50: //Pixera.Resources.ResourceFolder.getName()
					{
						let result = jsonData.result;
						if (result != null) {
							self.CHOICES_RESOURCEFOLDERNAME.push({
								label: result,
								id: self.CHOICES_RESOURCEFOLDERHANDLE[
									self.INDEX_RESOURCEFOLDER
								],
							});
							self.INDEX_RESOURCEFOLDER += 1;
						}
						self.scheduleRefresh();
					}
					break;
					//---------resources start ----------
				case 51:
					this.sendParams(0, 'Pixera.Resources.Resource.removeThis', {
						handle: parseInt(jsonData.result),
					});
					break;
				case 52:
					this.sendParams(
						0,
						'Pixera.Resources.Resource.removeThisIncludingAssets',
						{ handle: parseInt(jsonData.result) }
					);
					break;
				case 53:
					this.sendParams(
						0,
						'Pixera.Resources.Resource.deleteFilesOnSystems',
						{ handle: parseInt(jsonData.result) }
					);
					break;
				case 54:
					this.sendParams(
						0,
						'Pixera.Resources.Resource.deleteAssetFromLiveSystem',
						{
							handle: parseInt(jsonData.result),
							apEntityLiveSystemHandle: self.RESOURCEREMOVE_LIVESYSTEM,
						}
					);
					break;
				case 55:
					this.sendParams(0, 'Pixera.Resources.Resource.replace', {
						handle: parseInt(jsonData.result),
						path: self.RESOURCE_REPLACE,
					});
					break;
				case 56:
					this.sendParams(0, 'Pixera.Resources.Resource.refresh', {
						handle: parseInt(jsonData.result),
						text: '',
					});
					break;
				case 58:
					this.sendParams(
						0,
						'Pixera.Resources.Resource.resetDistributionTargets',
						{ handle: parseInt(jsonData.result) }
					);
					break;
				case 59:
					this.sendParams(
						0,
						'Pixera.Resources.Resource.changeDistributionTarget',
						{
							handle: parseInt(jsonData.result),
							apEntityLiveSystemHandle: self.RESOURCECHANGEDIST[0],
							shouldDistribute: self.RESOURCECHANGEDIST[1],
						}
					);
					break;
				case 60:
					this.sendParams(0, 'Pixera.Resources.Resource.distribute', {
						handle: parseInt(jsonData.result),
					});
					break;
				case 61: //Pixera.LiveSystems.LiveSystem.getState
					{
						let result = jsonData.result;
						let handle = jsonData.context ? jsonData.context.handle : null;
						if (handle != null) {
							if (self.LIVESYSTEM_STATE[handle] !== result) {
								self.LIVESYSTEM_STATE[handle] = result;
								self.updateLiveSystemVariables();
								self.checkFeedbacks('livesystem_state', 'livesystem_connected');
							}
						}
					}
					break;


				/*
        case 51: //Pixera.Resources.getTranscodingFolders
        {
          let result = jsonData.result;
          if(result != null){
            for(let i = 0; i < result.length; i++){
              self.CHOICES_TRANSCODEFOLDERNAME.push({label: "TanscodingFolder " + (i + 1), id:result[i]});
            }
          }
          self.scheduleRefresh();
        }
        break;
        */

				case 62: //Pixera.Utility.setMonitoringEventMode
					if (jsonData.error) {
						self.log(
							'warn',
							'Pixera did not accept monitoring event mode, falling back to polling: ' +
								JSON.stringify(jsonData.error)
						);
					}
					break;
				case 70: //Pixera.Timelines.Timeline.getCues
					{
						let result = jsonData.result;
						let tlHandle = jsonData.context ? jsonData.context.handle : null;
						let tl = self.findTimelineByHandle(tlHandle);
						if (!tl || !Array.isArray(result)) break;
						for (let h of tl.cues) {
							if (result.indexOf(h) === -1) delete self.CUES[h];
						}
						tl.cues = result.slice();
						for (let h of result) {
							if (!self.CUES[h]) {
								self.CUES[h] = {
									handle: h,
									timeline: tl.handle,
									name: '',
									numberFormatted: '',
									time: undefined,
								};
							}
							this.requestCueDetails(h);
						}
						self.scheduleRefresh();
					}
					break;
				case 71: //Pixera.Timelines.Cue.getAttributes
					{
						let result = jsonData.result;
						let cue = self.CUES[jsonData.context ? jsonData.context.handle : null];
						if (!cue || result == null) break;
						cue.name = result.name;
						cue.index = result.index;
						cue.number = result.number;
						cue.numberFormatted =
							result.numberFormatted !== undefined ? result.numberFormatted : result.number;
						cue.operation = result.operation;
						self.scheduleRefresh();
					}
					break;
				case 72: //Pixera.Timelines.Cue.getTime
					{
						let result = jsonData.result;
						let cue = self.CUES[jsonData.context ? jsonData.context.handle : null];
						if (!cue || typeof result !== 'number') break;
						cue.time = result;
						let tl = self.findTimelineByHandle(cue.timeline);
						if (tl) {
							// keep cues in chronological order after edits
							tl.cues.sort((a, b) => {
								let ta = self.CUES[a] ? self.CUES[a].time : 0;
								let tb = self.CUES[b] ? self.CUES[b].time : 0;
								return (ta || 0) - (tb || 0);
							});
						}
						self.scheduleRefresh();
					}
					break;
				case 73: //Pixera.Timelines.Timeline.getTransportMode
					{
						let tl = self.findTimelineByHandle(jsonData.context ? jsonData.context.handle : null);
						if (!tl || jsonData.result == null) break;
						tl.timelineTransport = jsonData.result;
						this.requestPosition(tl.handle);
						self.updateTimelineVariables(tl);
						self.checkFeedbacks('timeline_state', 'timeline_transport_is');
					}
					break;
				case 74: //Pixera.Timelines.Timeline.getOpacity
					{
						let tl = self.findTimelineByHandle(jsonData.context ? jsonData.context.handle : null);
						if (!tl || typeof jsonData.result !== 'number') break;
						// a reply sent before a dial turn would undo it
						if (Date.now() - (tl.opacityLocalAt || 0) < 1000) break;
						if (tl.opacity !== jsonData.result) {
							tl.opacity = jsonData.result;
							self.updateTimelineVariables(tl);
						}
					}
					break;
				case 75: //Pixera.Timelines.Timeline.getCurrentTime
					{
						let tl = self.findTimelineByHandle(jsonData.context ? jsonData.context.handle : null);
						if (!tl || typeof jsonData.result !== 'number') break;
						if (tl.positionKnown && tl.timelinePositions == jsonData.result) break;
						tl.timelinePositions = jsonData.result;
						tl.positionKnown = true;
						let cuesChanged = self.recomputeCueState(tl);
						self.updateTimelineVariables(tl);
						self.checkFeedbacks('timeline_positions');
						if (cuesChanged) self.checkFeedbacks('cue_active', 'cue_is_next');
					}
					break;
				case 77: //Pixera.Timelines.Timeline.getAttributes (rename check)
					{
						let result = jsonData.result;
						let tl = self.findTimelineByHandle(jsonData.context ? jsonData.context.handle : null);
						if (!tl || result == null || result.name === undefined) break;
						if (tl.name === result.name && tl.fps == result.fps) break;
						tl.name = result.name;
						tl.fps = result.fps;
						tl.nameKnown = true;
						for (let choice of self.CHOICES_TIMELINENAME) {
							if (choice.id == tl.handle) choice.label = result.name;
						}
						self.updateTimelineVariables(tl);
						self.scheduleRefresh();
					}
					break;
				case 76: //Pixera.Timelines.Cue.getTimeline -> reload that timeline's cues
					if (jsonData.result != null) {
						this.requestCues(jsonData.result);
					}
					break;
				case 9999: //API
					{
						var result = jsonData.result;
						if (result != null) {
							self.log('info', result);
						}
					}
					break;
				case 10000: //monitoring
					{
						let result = jsonData.result;
						if (Array.isArray(result)) {
							let touched = this.newTouched();
							for (let subject of result) {
								this.handleMonitoringSubject(subject['name'], subject['entries'], touched);
							}
							this.flushMonitoring(touched);
						}
					}
					break;
				case 10001:
					{
						var result = jsonData.result;
						if (result != null) {
							self.SELECTEDTIMELINES = result;
							self.updateSelectedTimelineVariable();
						}
						self.pollDials();
						self.pollStatus();
					}
					break;
			}
		} catch (e) {
			self.log('error', 'error in rec data: ' + (e && e.message));
			self.log('error', data);
		}
	}
}

export default Pixera;
