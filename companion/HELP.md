## AV Stumpfl Pixera (JSON/TCP API)

Native implementation of the Pixera JSON/TCP API (default port 1400). Tested against the PIXERA 26.x API.

Version 5 needs Companion 4.3 or newer. On older Companion versions, use version 4.0.0 of this module.

Numeric and text fields that accepted variables before (blend frames, timecode fields, cue names, API method and arguments) still accept `$(...)` variables. Any other field can be switched to an expression with the button next to it.

** Connection settings
* **State updates**: *Push* (recommended) lets Pixera send transport changes, applied cues and added/removed cues or timelines the moment they happen. *Poll only* is the old behaviour.
* **Poll timecode and countdown**: needed for the timecode, countdown and current/next cue variables and feedbacks. 100 ms is a good rate.

** Variables
Per timeline (the name is turned into lowercase with `_`, e.g. timeline "Main Show" becomes `tl_main_show`):
* `$(pixera:tl_main_show_state)`: Play / Pause / Stop (`_state_id`: 1 / 2 / 3)
* `$(pixera:tl_main_show_timecode)`: current time HH:MM:SS:FF (`_frames`: in frames)
* `$(pixera:tl_main_show_countdown)`: countdown HH:MM:SS:FF
* `$(pixera:tl_main_show_cue)` / `_cue_number`: current cue
* `$(pixera:tl_main_show_next_cue)` / `_next_cue_number`: next cue
* `_cue_count`, `_opacity` (refreshed every 2 s), `_fps`, `_name`

Every timeline variable also exists with the timeline's Pixera ID (handle) instead of its name, e.g. `$(pixera:tl_6511533668781846_timecode_short)`. These keep working when the timeline is renamed or reordered, and the presets use them. Renames are picked up within 5 seconds. The handle is shown in Pixera via right-click > Copy Handle to Clipboard.

Per live system (e.g. "Server A" becomes `ls_server_a`): `_state`, `_connected`.

General: `connected`, `api_revision`, `timeline_count`, `selected_timeline`.

** Presets
Generated from the connected project and rebuilt when timelines or cues change. Each timeline gets its own section, **Timeline: <name>**, with two groups:
* **Transport, cues and displays**: Play, Pause, Stop, Play/Pause toggle, Previous/Next cue, timecode, countdown and current/next cue displays
* **GoTo Cues**: a Next Cue button (blends over 50 frames), then one "go to cue" button per cue, blue while it is the current cue and amber while it is next

The **Live Systems** section has a status button per live system.

** Implemented Commands
* Timeline Transport Mode
* Timeline NextCue
* Timeline PerviusCue
* Timeline IgnoreNextCueW
* Timeline Store
* Visible Screen On/Off
* Screen is Projectable On/Off
* Screen Trigger Mapping		
* Goto Timecode
* Goto Cue by Name
* Goto Cue by Index
* Blend to Timecode
* Blend to Cue by Name
* Blend to Next Cue
* Blend to Prev Cue
* Timeline Opacity				
* Timeline SMPTE Mode				
* Timeline Fade Opacity			(StartOpacityAnimation)
* Layer Reset
* Layer Mute/VolumeMute
* Layer Paramter
* Control Action
* API (e.g. {"jsonrpc":"2.0", "id":9, "method":"Pixera.Compound.startFirstTimeline"})

** Implemented Feedback
* Timeline: transport is Play / Pause / Stop (boolean)
* Cue: is the current cue (boolean)
* Cue: is the next cue (boolean)
* Live System: is connected (boolean)
* Button Color Timeline State
* Button Text Timeline Timecode (hour, minute, second, frame or full timecode)
* Button Text Timeline Remain
* Button Color Live System State

** Response
* API Commands returns Handles if available

* some commands are only workig in version 2.0