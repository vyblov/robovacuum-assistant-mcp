# Security

## Report a vulnerability

Please do not open a public issue for it. Report it privately: on the [Security page](https://github.com/vyblov/robovacuum-assistant-mcp/security) of the project press **Report a vulnerability**. Only the maintainer sees the report. If the button is missing, open an issue that only asks for a private contact, without details.

Tell what you found, how to repeat it, and what somebody could do with it. Do not send your own secrets: nothing from the folder `.secrets`, no passwords, tokens or cookies, and no device id (`did`).

This is a spare-time project of one person, so there is no fixed time for an answer or a fix. Once the problem is fixed, the fix and a short description are published here, with your name if you want it.

## Which version

Only the latest state of the branch `main` gets fixes. How to update: [README, "Update and removal"](README.md#update-and-removal).

## What counts

Above all, anything that lets somebody without the owner's password or an allowed account

- control the robot, or read its state, its map or the history,
- get the Xiaomi login, the robot's key, the password or a session,
- connect an app of their own to the owner's program.

Problems in Xiaomi's cloud, in the robot itself or in Mi Home belong to Xiaomi. One of them is how the robot is made: in the home network it obeys everybody who has its key. How the program protects its secrets, and the limits that are already known, are in the [README, "Security notes"](README.md#security-notes).
