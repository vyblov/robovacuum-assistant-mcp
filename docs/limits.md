# Limits

- This program does not use an official way of Xiaomi. [Xiaomi's official integration](https://github.com/XiaoMi/ha_xiaomi_home) is made for Home Assistant.
- The Xiaomi login may expire: the panel and `vacuum_status` then ask for a new QR login ([step 6](cloudflare.md); without Cloudflare: `npm run login`). A program that talks to the robot directly loses only the map, and the names of new rooms, until then. An update of the robot's firmware could close the direct way.
- While the robot is out of your home Wi-Fi, no command reaches it, not even "Stop": press the button on the robot. The program says that the command did not get through, and does not send it again later. For a quarter of an hour after a clean, an X20 Max on its dock kept dropping out of the network, once for almost 8 minutes; why is not known. The program puts the mode back once the robot is there again.
- After a login with another robot, the program drops the state and the room names it saved about the old one; the history stays for up to 90 days. Confirm the times of your wet cleans again (in the panel: check them and press Save; or with `set_auto_dry`); until then there is no automatic dry clean.
- Room ids change when the map is rebuilt. Names given with `name_room` must then be given again.
- The fault table is not complete: nobody has published one for the X20 Max. Unknown codes are shown as numbers and logged.

## Not tested on a real robot yet

Nothing at all was tried on the 37 untested models. On the X20 Max, these work through Xiaomi's cloud: the dry clean instead of a missed wet one, with the mode put back afterwards, washing and drying the mop, stopping both, and reading and resetting the counters. The following was not tried. The numbers for these come from the specification. The tests use a simulated robot.

- The web panel: with a real X20 Max, through Xiaomi's cloud, it showed the robot, and a clean of one room started from the panel went to the right room. Its other commands were sent only to the simulated robot. Not tried on an iPhone or a Mac.
- Running without Cloudflare: tried only on Windows, with Node.js and with Podman. Through Xiaomi's cloud, with Node.js, it read the state, the rooms and the map of a real X20 Max, and renewed the login by itself. Not tried: Docker itself with a robot (the automatic check on GitHub only builds and starts it), Mac, Linux on a real machine, Raspberry Pi, tunnels.
- The direct way, which the login chooses for an X20 Max at home. After such a login the program, with Node.js, read the state, the rooms and the map of a real X20 Max. Set to work without the cloud (`--direct-only`), the program started a dry clean of one room on a real X20 Max, paused it, went on with it, stopped it, sent the robot to the dock and then put the mode back. With Podman it has only read the robot. The sound was tried with a small test script that uses the same protocol. Not tried directly: a clean while the map comes from the cloud, all other commands, every other model, and a robot that is cut off from the internet.
- The message that the robot cleans in another mode than asked: tried only with the simulated robot.
- `water` and `passes`, especially for rooms with their own settings in Mi Home.
- `carpets: avoid`: untested on a real carpet. It is not known whether the robot really goes around it, which of the two properties it obeys, and whether that works in vacuum-only mode.
- A mop wash started by hand shortly after the time of a scheduled clean: the program may take it for that clean.
- A stop while the dock washes the mop before a clean: it is not known what the robot reports then, so the program may misjudge whether that clean ran. If you stop it with the robot's button or in Mi Home, the program may not notice and may start it again within 20 minutes; a stop through the program is always known.
- A full tank of dirty water: it is not known which status the robot shows then.
- A start given while the robot drives home: it is not known whether the robot takes it. The program repeats it when the dock is free.
- How long the robot still reports its old status after a stop.
- Whether switching the general mode to dry is enough for rooms with their own settings in Mi Home.

The setup on Cloudflare as described in [docs/cloudflare.md](cloudflare.md), from zero and with the password, has not been done on a real account yet. My own copy, with nearly the same code, runs there and signs in with GitHub. The commands of [step 2](cloudflare.md) and the removal commands were tried only with a stand-in for Cloudflare.
