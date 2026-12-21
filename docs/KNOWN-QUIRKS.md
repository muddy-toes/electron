# Known quirks

Behaviour that is not what the controls suggest, but that sessions, saved scripts and
riders have long relied on. Each is kept on purpose: fixing one changes how every
existing script feels. Change one only as a deliberate choice, with the reference
recording (`test/fixtures/player-reference.txt`) updated in the same commit.

## AM plays at 71% of its depth

**What happens.** An AM depth of 100% moves the audio's level by about 71%, not 100%.
A full-volume channel with a single AM at 100% dips to about 29%, never to silence.

**Why.** Each AM modulator reaches its channel's gain through its own stereo panner, set
to the centre. Equal-power panning sends each side 0.71 of the signal.

**Kept because** every session and saved script was driven by ear against it.

**Devices follow it.** The Coyote and 2B are given the same 71% (`AM_IN_AUDIO` in
`public/js/devices/oscillator-sample.js`), so a device feels as the audio sounds. The
meters and visualizations read the modulators before the panner, so they show the full
depth.

**If it changes:** connect the modulators to the gain without their panner, and drop
`AM_IN_AUDIO`. Every script with AM then plays deeper.

## Two AMs at once each play at half their depth

**What happens.** With both AM and AM 2 on, each depth is halved: two 100% AMs play as
two 50% ones, on top of the 71% above.

**Why.** It keeps their sum within the channel's volume. AM depth is also held to the
volume, so AM never takes the gain below zero.

## A slow frequency ramp does not move

**What happens.** The frequency ramp moves the frequency by its rate at every step, 10
steps a second, and each step rounds the frequency to 0.1 Hz. A rate under 0.05 Hz per
step (0.5 Hz a second) rounds back to where it was and never moves; a rate of 0.06
moves 0.1 a step, faster than asked. A sweep of 100 Hz over 10 minutes cannot be made.

**Why.** The frequency is read from its field at every step and written back with one
decimal (`public/js/player/channels.js`). The server's catch-up of a ramp for a rider
who joins late copies the same rounding (`server/message-limits.js`).

**If it changes:** keep the frequency at full precision in the player and round only
what the field shows, then drop the rounding from the server's catch-up.

## The driver's spinners cover less than a channel takes

**What happens.** The frequency spinner starts at 100 Hz, though a channel takes 10 Hz
and up; the on/off spinner stops at 10 s, though a channel takes up to 60 s. A value
typed in, or played from a script, outside the spinner's range still plays.

**Why.** The spinners' ranges (`CONTROLS` in `shared/limits.js`) were set apart from
the channel's (`CHANNEL_LIMITS`). Both are now in the same table, with this noted.

## Time On 0 with Time Off above 0 plays continuously

**What happens.** The on/off cycle runs only when Time On and Time Off are both above
0. With Time On at 0 the channel plays without a break.

**Why.** It matches SS4, whose pulse runs only with both above 0.

## Steps that fall during the fade up after Play are applied late

**What happens.** Play fades the channels up from silence, over up to a few seconds.
Steps that fall due during the fade are held, and applied when it ends. A script that
ends during the fade waits for it, then applies its last steps and ends.

**Why.** Applied during the fade, a step's volume would cut it short with a jump.

## A driver who returns after a takeover sends their own settings

**What happens.** Driver A is gone past the grace period, driver B takes over, and B's
grace runs out too. When A's page reconnects, it resends A's settings, so riders jump
from B's last settings to A's.

**Why it stays.** That page is the session's driver again, and those are the settings
it shows. A longer driver grace makes this rarer.

**If it changes:** on the new-token path, send the page the session's last settings,
as on a first load, instead of honouring `resume`.

## Phones show the desktop layout

**What happens.** Phones render the pages at desktop width, zoomed out.

**Why.** The pages' viewport tag is malformed
(`<meta name="viewport" width=device-width, ...>`), so browsers ignore it.

**If it changes:** writing it as `content="width=device-width, initial-scale=1"` gives
phones a narrow layout the styles were never tested at. Do it together with a pass
over the mobile layout.
