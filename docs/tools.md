# Tools

What Claude and ChatGPT can call:

| Tool | What it does |
|---|---|
| `vacuum_status` | version of the program, model and its support level, robot state, battery, faults, automation settings, Xiaomi login state, latest events |
| `start_cleaning` | `mode`: `dry`, `wet`, `mop_only`, `dry_then_wet`. Optional, for this clean only: `rooms`, `suction`, `carpets: avoid`, `water` (not with `dry`), `passes` (1 to 3) |
| `vacuum_command` | `stop`, `pause`, `resume`, `dock`, `locate`, `empty_dust`, `wash_mop`, `stop_wash`, `dry_mop`, `stop_dry`. Dock commands are sent only when the robot's state fits. After `stop`, `pause` and `dock` the answer says whether the robot was seen to obey (`obeyed`: yes, no, or not known) |
| `vacuum_consumables` | what is left of each part, in percent and hours. A value the robot does not report is shown as unknown |
| `reset_consumable` | resets one counter after a replacement. The old value cannot be brought back |
| `list_rooms`, `name_room` | the robot's rooms, and names for voice commands |
| `set_auto_dry` | times and days of the scheduled wet cleans, and when to start a dry clean instead |
| `vacuum_history` | what the Worker did, the faults it saw, and how each scheduled clean went |

With `carpets: avoid`, the Worker sets both carpet properties of the specification (2.21 and 2.73; `d102cn` has only the first) and reads them back. If the old values cannot be read, or the robot refuses the setting or does not show it, the clean does not start. Whether the robot then really goes around a carpet is untested on a real carpet.

The tools answer in English, and the program asks Claude and ChatGPT to speak your language. Rooms keep the names they have in Mi Home, in any language (without the cloud: [see here](home.md#directly-or-through-the-cloud)).
