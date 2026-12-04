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

Timelines also get **Dials (Stream Deck+)** and **Displays (Stream Deck+)** groups, see Stream Deck+ Dials below. The **Selected Layer (Stream Deck+)** section has dials and displays for the layer selected in Pixera, and the **Live Systems** section has a status button per live system.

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
* Timeline Opacity Adjust		(set, increase/decrease by step, toggle 0/100%)
* Layer Opacity Adjust			(pick Timeline, then Layer; set, increase/decrease by step, toggle 0/100%)
* Layer Position / Size (Scale) / Rotation Adjust	(pick Timeline, Layer and axis; set, increase/decrease by step; Size can change X and Y together keeping the aspect ratio)
* Dial Sensitivity			(switch a dial between its fine and coarse step)
* Layer dropdowns also offer Selected Layer(s), and the Timeline dropdown Selected Timeline(s): the action then works on whatever is selected in Pixera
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
* Button Style Timeline/Layer Opacity Level
* Button Style Dial Sensitivity is Coarse (used by the "Displays" presets, e.g. for the Stream Deck+ XL display strip)
* Button Text Dial Value: shows the value of the timeline/layer parameter picked on that button (name, value, fine/coarse), so every button shows its own value

** Stream Deck+ Dials
* Put an Adjust action with Decrease on rotate left and Increase on rotate right
* Put Dial Sensitivity on press to switch between the fine and coarse step; give the dial the same Dial Name in all its actions
* Turning moves a target value; Pixera gets a smooth fade towards it (updated every 20 ms), also while you keep turning. Set to Value and Toggle still jump right away
* Turning fast moves up to 3 steps per tick (fixed, no setting), from none at 250 ms or slower between ticks to the full 3x at 30 ms
* Presets: every Timeline section has a Dials (Stream Deck+) group with timeline opacity, and per layer opacity, position X/Y, size and rotation Z; the Selected Layer (Stream Deck+) section has a set of dials for the layer selected in Pixera
* Dial presets show their own value through the Dial Value feedback
* Every dial preset has a matching display preset for the button below it (e.g. the display strip of a Stream Deck+ XL), in the Displays (Stream Deck+) group next to it: same value text, orange on the coarse step, press switches fine/coarse
* Dial and display presets hide the top bar so the value has the whole button
* Display presets for the selected layer show the selected timeline, layer and its values
* Steps are applied from the module's own copy of the value, so fast turns stay smooth
* Position, size and rotation use the x/y/z parameters of the layer's Position, Scale (or Size) and Rotation nodes (API rev 481)
* Size is read and written through the node values (Node.getValues/setValues), which are in the pixels the Pixera UI shows; the log lists the Size parameters found per layer

** Dial variables
* `timeline_opacity_<timeline name>` in percent, for every timeline
* `layer_<timeline name>_<layer name>_opacity` in percent, for every layer
* `layer_<timeline name>_<layer name>_position_x` (and `_y`, `_z`, `scale_*`, `rotation_*`) for parameters used on a button
* `dial_<dial name>_sensitivity`: fine or coarse
* `selected_layer`, `selected_layer_count`: the layers selected in Pixera (`selected_timeline` above has the timelines)
* `selected_opacity`, `selected_position_x` (and the other position, scale and rotation axes): values of the first selected layer
* `dial_last_name` / `dial_last_value`: the last timeline or layer parameter changed from Companion (one for all buttons; use the Dial Value feedback for a value per button)
* Changes made in Pixera itself show up when polling is enabled

** Response
* API Commands returns Handles if available

* some commands are only workig in version 2.0