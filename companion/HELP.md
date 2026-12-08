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
* `$(pixera:tl_main_show_countdown_kind)`: what the countdown counts: `to cue` or `cue wait`
* `$(pixera:tl_main_show_preview_edit)`: `Off`, or `On (Play)` / `On (Pause)` / `On (Stop)`
* `_cue_count`, `_opacity` (refreshed every 2 s), `_fps`, `_name`

Every timeline variable also exists with the timeline's Pixera ID (handle) instead of its name, e.g. `$(pixera:tl_6511533668781846_timecode_short)`. These keep working when the timeline is renamed or reordered, and the presets use them. Renames are picked up within 5 seconds. The handle is shown in Pixera via right-click > Copy Handle to Clipboard.

Per live system (e.g. "Server A" becomes `ls_server_a`): `_state`, `_connected`.

`$(pixera:workspace)`: the workspace Pixera shows (Screens, Mapping, Compositing (outer) / (inner), Settings, ...).

General: `connected`, `api_revision`, `timeline_count`, `selected_timeline`.

Selected timeline: every timeline variable also exists as `selected_timeline_...` (e.g. `$(pixera:selected_timeline_timecode_short)`), plus `selected_timeline_zoom` and `selected_timeline_handle`. They follow the first timeline selected in Pixera.

** Presets
Generated from the connected project and rebuilt when timelines or cues change. A **Selected Timeline** section has transport, cue and display buttons that follow the selection in Pixera. Each timeline gets its own section, **Timeline: <name>**, with two groups:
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
* Selected Timeline Zoom Adjust
* Timeline Opacity				
* Timeline SMPTE Mode				
* Timeline Fade Opacity			(StartOpacityAnimation)
* Layer Reset
* Layer Mute/VolumeMute
* Layer Paramter
* Control Action
* API (e.g. {"jsonrpc":"2.0", "id":9, "method":"Pixera.Compound.startFirstTimeline"})

** Programming actions (PIXERA 25 and newer)
All times are in seconds. Where a fade can be left empty, Pixera's own fade is used: the one stored on the cue, or the default fade time. Timeline actions also work on "Selected Timeline".
* Fade to Cue, Go to Cue Number (1, 1.2 or 1.2.3), Fade to Timecode, Timeline Fade (in/out)
* Default Fade Time: the fade Pixera uses when none is given
* Cue editing: Rename Cue, Recolor Cue, Move Cue (to the playhead or a time), Cue Jump Target (time, cue or none), Cue Wait, Remove Cue. Pick the cue from the list or type its name.
* Layer Opacity and Layer Volume, with an optional fade. The layer is a path like `Timeline 1.Layer 1`, or `Timeline 1.Group.Layer 1` from PIXERA 25.2.
* Resource on Clip (the clip under the playhead), Place Clip (at the playhead or a time), Clip Duration (set the length or add frames). Resources are paths like `Media/Folder/file.mov`.
* Workspace (screens, mapping, outer/inner compositing or toggle), Preview Camera 1 to 5, Preview Edit (enter, back to the playhead, or take the edit time)
* Outputs Active (on/off), Test Pattern, On-Screen Statistics

** Stream Deck+ dials
Presets in the "Stream Deck+ dials" sections are ready for the dials: turning changes the value, pressing switches between a fine and a coarse step. There is a section per timeline (its opacity, and per layer opacity, position X/Y, size and rotation) and one for whatever layer is selected in Pixera. The "Displays" presets show the same value on a normal button, orange while the dial is on its coarse step.
* Timeline Opacity Adjust, Layer Opacity Adjust (increase, decrease, set, toggle 0/100%)
* Layer Position / Size / Rotation Adjust, per axis. Size "X and Y" keeps the aspect ratio. Size is in pixels, as in the Pixera timeline.
* Pick a layer from the list, or "Selected Layer(s)" for the layers selected in Pixera. The layer lists update every 10 seconds.
* Dial Sensitivity: switches a named dial between fine and coarse; the dial actions with the same dial name follow it.
* Feedbacks: Dial value text, Dial sensitivity is coarse, Opacity level (timeline or layer)
* Variables: layer opacity per layer, the selected layer and its values, the last changed value, and the fine/coarse state per dial

** Implemented Feedback
* Timeline: transport is Play / Pause / Stop (boolean)
* Cue: is the current cue (boolean)
* Cue: is the next cue (boolean)
* Live System: is connected (boolean)
* Pixera: workspace is (boolean)
* Timeline: preview edit is on, optionally in one transport state (boolean)
* Timeline: countdown under N seconds, to the next cue and/or a cue wait (boolean)
* Button Color Timeline State
* Button Text Timeline Timecode (hour, minute, second, frame or full timecode)
* Button Text Timeline Remain
* Button Color Live System State

** Response
* API Commands returns Handles if available

* some commands are only workig in version 2.0