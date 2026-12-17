# Changelog

Changes of `homebridge-tydom-mk`, the fork of
[mgcrea/homebridge-tydom](https://github.com/mgcrea/homebridge-tydom). The
history of the versions before the fork is in the
[upstream changelog](https://github.com/mgcrea/homebridge-tydom/blob/main/CHANGELOG.md).

## 1.2.0

- New `localHostname` option: the gateway's address on your network, used next
  to the relay. The plugin keeps working when Delta Dore's relay is down or the
  gateway has lost its internet link: when one way in cannot be reached it
  moves to the other within seconds, and goes back to the first one the next
  time the connection drops. The local address is tried first; set
  `preferLocal` to `false` to put the relay first.
- New `localCertificate` option, required with `localHostname`: the
  certificate the gateway serves, pasted from one `openssl` command (see the
  README). Connections to the local address accept that certificate and no
  other, with Node's verification on, dates included.
  `NODE_TLS_REJECT_UNAUTHORIZED=0` is not needed, so nothing else in Homebridge
  loses its certificate checks, and the plugin never accepts a certificate it
  could not verify. A certificate that changes is refused, and the log says how
  to paste the new one.
- `tydom-client` is pinned to 0.16.1: the local login replaces a step the
  library does not expose. If an installed version lacks it, the plugin says so
  and uses the relay alone.
- The local login no longer sends the plain request the gateway never answers.
  It asks for the Digest challenge with the WebSocket upgrade headers, which the
  gateway does answer.
- While the plugin reconnects, its log lines name the address in use, and warn
  once when the preferred address is being skipped.

## 1.1.3

- Bumped `ws`, a dependency of `tydom-client`, to fix a high severity denial
  of service advisory ([GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr)):
  unbounded automatic pong responses could exhaust memory. No source change
  was needed.

## 1.1.2

- Tydom reconnects with a fresh client if the socket closes or a request times
  out during synchronization. The plugin reports recovery and resumes
  periodic refreshes after the gateway answers both the ping and the refresh
  request.

## 1.1.1

- The slider of a shutter in the Home app no longer jumps back while the
  shutter is moving. The gateway reports the real position of the shutter once
  or twice during the travel, and the plugin took those reports for a new
  target: the slider showed the position reached so far (88 on the way to 43,
  for example) until the shutter arrived. The position you asked for now stays
  on the slider until the shutter reaches it, you stop it, or the estimated
  travel time has passed, and a read made by the Home app in the meantime
  answers with it too.
- The Home app shows "Opening" or "Closing" while a shutter travels. It always
  said stopped.
- Dragging the slider no longer sends the same position again and again.
  HomeKit repeats the value at every tick, about once a second, while the
  slider rests at an end stop, and each repeat was another request to the
  gateway. A position identical to the one just sent is now dropped for three
  seconds.

## 1.1.0

- The gateway's weather source (`first_usage` `weather`, listed as `Invisible 1`)
  is no longer ignored with a warning at every startup. It appears as a
  temperature sensor with the outdoor temperature, named "Outdoor weather"
  ("Météo extérieure" in French) unless `settings.<deviceId>.name` says
  otherwise. The weather condition, the daily maximum and the irradiation
  values are not exposed: HomeKit has no matching service. The accessory is
  new, so nothing already in Home changes; add the device to `excludedDevices`
  to leave it out.
- The startup log is readable. It used to print four lines per accessory
  ("Found new device", "Adding new device", "Found new tydom device", "Updating
  accessory"), including the HomeKit UUID and a warning for every device type
  the plugin does not support. It now prints the device list once: one line per
  accessory with its type, name and `deviceId`, `new` on the ones Homebridge did
  not know, and a closing "Ready: ..." line that says what changed. A device the
  plugin does not expose is named, with its type and `deviceId`.
- The per-accessory details (UUID, context) and the devices excluded by your
  settings are logged in debug mode only.
- The warning when the gateway stops reporting an accessory now names it.

## 1.0.1

- The settings page of the plugin in the Homebridge UI links to the README of
  this fork, next to the upstream wiki.
- First version released from GitHub: staged on npm by the Release workflow and
  approved with 2FA. No change in behaviour.

## 1.0.0

First version of the fork, based on upstream 0.34.1 and the fix that follows it
on `main` (accessories are kept when a scan reports no devices).

- No more "This plugin threw an error from the characteristic 'Current
  Position' ... Socket instance is closing/closed" in the log. Delta Dore's
  relay (`mediation.tydom.com`) drops the connection every so often, and every
  HomeKit read made during the few seconds before the reconnection threw. A
  read now answers with the last state the gateway reported, and with "No
  Response" when there is none yet, without a log line.
- Every read and write handler reports a failure to HomeKit as "No Response"
  instead of an unhandled error, including an unreachable device. A failed
  write is still logged as a warning.
- The plugin reconnects by itself, with a wait capped at one minute. The
  backoff of `tydom-client` could reach days after an outage of an hour or two,
  which left the accessories without response until Homebridge was restarted.
- A connection attempt is abandoned after 30 seconds and restarted with a fresh
  client: a login or a handshake that hung used to stop every later
  reconnection.
- At startup, the plugin keeps trying to connect and to read the device list
  until it succeeds, instead of giving up after ten attempts (about half an
  hour) or after one failed scan.
- A short disconnection is logged as one "Reconnected ... after Ns" line instead
  of three warnings. A warning is logged when the gateway stays unreachable, and
  an info line when it is back.
- Update `zod` to 4.6.7 for its security fix (GHSA-mrhx-c7xc-m3w5, memory
  exhaustion on large collections) and `tydom-client` to 0.16.1. Update the
  development tools (vitest, oxfmt, tsdown, oxlint, tsx, homebridge) so
  `npm audit` reports no vulnerability.
- Published on npm as `homebridge-tydom-mk`, with release notes in the Homebridge
  UI taken from this changelog.
