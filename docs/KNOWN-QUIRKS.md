# Known quirks

Behaviour that is not what the controls suggest, but that sessions, saved scripts and
riders have long relied on. Each is kept on purpose: fixing one changes how every
existing script feels. Change one only as a deliberate choice, with the reference
recording (`test/fixtures/player-reference.txt`) updated in the same commit.

## Fixed AM plays at 71% of its depth

**What happens.** In Fixed mode, an AM depth of 100% moves the audio's level by about 71%,
not 100%. A full-volume channel with a single AM at 100% dips to about 29%, never to
silence. Relative mode uses SmartStim 4's math instead: the depth is a percentage of the
channel's volume, from -100 to 100, with no 71% factor.

**Why.** Each AM modulator reaches its channel's gain through its own stereo panner, set
to the centre. Equal-power panning sends each side 0.71 of the signal.

**Kept because** every Fixed session and saved script was driven by ear against it.

**Devices follow it.** The Coyote and TwoBridge are given the same level as the audio from
the shared mode function (`deviceLevel` in `shared/am-modes.js`), with Fixed's 71% (and its
absolute value for a gain driven below zero), so a device feels as the audio sounds. The
VU meter, VU gauges and lissajous view read the shared level (`channelLevel`), so in Fixed
they show the 71% too; in Relative they show the percentage of the volume.

**If it changes:** connect Fixed's modulators to the gain without their panner, and drop
the 0.71 from `channelLevel` and `deviceLevel` in `shared/am-modes.js`. Every Fixed script
with AM then plays deeper.

## Two AMs at once each play at half their depth, in both modes

**What happens.** With both AM and AM 2 on, each depth is halved: two 100% AMs play as
two 50% ones, on top of the 71% above. Relative does the same: SmartStim 4 averages the
two factors, each at half depth.

**Why.** Electron has always played two AMs this way, and SmartStim 4's math averages the
two factors. The old hold that scaled the depths down to the channel's volume is gone: in
Fixed a depth larger than the volume can take the gain below zero (the audio inverts phase
there, and the devices take the absolute value, as they did before).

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
