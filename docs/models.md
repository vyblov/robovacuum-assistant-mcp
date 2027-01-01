# Supported models

The login script ([step 6 of the setup](cloudflare.md)) reads the model code of your robot and prints it. There are three levels:

| Level | Models | What happens |
|---|---|---|
| Verified | Xiaomi Robot Vacuum X20 Max, `xiaomi.vacuum.d109gl` | written for and used with a real robot |
| Experimental: nobody has tried them | the models in the table below | only the functions in that model's specification are on, and the program says that the model is untested |
| Not supported | every other model and brand | the program says so and sends nothing to the robot |

The untested models have the same command numbers as the X20 Max in the [public MIoT specifications](https://miot-spec.org/miot-spec-v2/instances?status=all). That is a comparison on paper: nobody has tried them. The specification may also list a function that the robot or its dock does not have. If you own one, please report how it went with the "Model report" form under Issues.

All codes start with `xiaomi.vacuum.`. Names come from the product pages on [home.miot-spec.com](https://home.miot-spec.com/spec/xiaomi.vacuum.d109gl); an empty name means that the page has none. "preview" and "debug" specifications may still change.

<!-- models:start (written by `npm run models`) -->
| Code | Name | Specification | Left out: not in its specification |
|---|---|---|---|
| `c107` | 米家全能扫拖机器人M30 Pro | released |  |
| `d101` | 米家扫拖机器人 H40 | released | empty dust, dust bag counter, detergent counter |
| `d102cn` |  | debug | dust bag counter |
| `d102ev` | 米家全能扫拖机器人 M30 | released |  |
| `d102gl` | Xiaomi Robot Vacuum X20 Pro | released |  |
| `d105` |  | debug |  |
| `d110cn` |  | debug |  |
| `e101gb` | Xiaomi Robot Vacuum S40C | released | stop dry |
| `ov21cn` | 米家扫拖机器人 5 Pro | released |  |
| `ov21gl` | Xiaomi Robot Vacuum 5 Pro | released |  |
| `ov31cn` | 米家扫拖机器人 M40 S | released |  |
| `ov31gl` | Xiaomi Robot Vacuum 5 | released |  |
| `ov42cn` | 米家扫拖机器人 5C | released |  |
| `ov42gl` | Xiaomi Robot Vacuum H50 Pro | released |  |
| `ov43gb` | Xiaomi Robot Vacuum H50 | released |  |
| `ov51gl` | Xiaomi Robot Vacuum H40 | released |  |
| `ov71gl` | Xiaomi Robot Vacuum S40 Pro | released | dry mop, dust bag counter, detergent counter |
| `ov81cn` | 米家扫拖机器人 4 | released | 3 passes, empty dust, wash mop, stop wash, dry mop, stop dry, dust bag counter, detergent counter |
| `ov81gl` | Xiaomi Robot Vacuum S40 | released |  |
| `pv11cn` | 米家扫拖机器人 6 Max | released | mop only |
| `pv11gl` | Xiaomi Robot Vacuum 6 Max | released | mop only |
| `pv21cn` | 米家扫拖机器人 6 Pro | released | mop only, mop counter |
| `pv21gl` | Xiaomi Robot Vacuum 6 Pro | released | mop only, mop counter |
| `pv31cn` | 米家扫拖机器人 5 | released |  |
| `pv32cn` | 米家扫拖机器人 6 | released | mop only, wash mop, mop counter, detergent counter |
| `pv32gl` | Xiaomi Robot Vacuum 6 | released | mop only, wash mop, mop counter, detergent counter |
| `pv51gl` | Xiaomi Robot Vacuum S60+ | released | wash mop, stop wash, dry mop, stop dry, detergent counter |
| `pv81gl` | Xiaomi Robot Vacuum S60 | released | empty dust, wash mop, stop wash, dry mop, stop dry, dust bag counter, detergent counter |
| `qv12cn` | 米家扫拖机器人 7 Max | released | mop only, 3 passes, dust bag hours |
| `qv12gl` |  | released | mop only, 3 passes, dust bag hours, detergent counter |
| `qv22cn` |  | preview | mop only, 3 passes, dust bag hours |
| `qv32cn` |  | preview | mop only, 3 passes, mop counter, dust bag hours, detergent counter |
| `qv32gl` |  | preview | mop only, 3 passes, mop counter, dust bag hours, detergent counter |
| `qv41cn` | 米家扫拖机器人 7C | released | mop only, wash mop, mop counter, detergent counter |
| `qv41gl` |  | released | mop only, wash mop, mop counter, detergent counter |
| `qv42gl` |  | released | mop counter, detergent counter |
| `qv71gl` |  | released | dry mop, dust bag counter, detergent counter |
<!-- models:end -->

What to know about an untested model:

- **Fault codes** were not compared. "No water" may have another code there, and the automation depends on it.
- **Rooms.** The formats of the room list and the map were not compared. If a room cannot be recognised for sure, cleaning by room is refused, not guessed. You can name the rooms yourself with `name_room`.
- **Unknown statuses.** Some models have statuses that the X20 Max does not have. In such a status the program does not start a clean, does not change the settings, and does not assume that the robot is free or on the dock.
- **Missing statuses.** Five models (`qv12cn`, `qv12gl`, `qv22cn`, `qv32cn`, `qv32gl`) have no error or mopping status: the program cannot see there that the robot is stuck or in the wrong mode.
- **Sleep.** `d102cn`, `qv32cn` and `qv32gl` have a "sleeping" status. A clean you ask for is still sent then, but dock commands are not, and a robot that is asleep at the time of a scheduled clean, or falls asleep after it, gets no automatic dry clean.

The table is built from the specifications with `npm run models` and stored in the repository, so the program never downloads it.
