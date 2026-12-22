# e l e c t r o n

This is a browser-based waveform generator application that allows one person to control the generated waveforms while an arbitrary number of listeners can access the waveforms in real-time. The application also supports a "solo" mode for individual use.

Please note that this application was built many years ago and its coding practices are severely outdated.

This repository contains both the server (Node.js) and the client (HTML + JS). It makes use of the brilliant p5.js library for audio and visuals generation.

## Technical details

The application is built using Node.js, Express, and Socket.IO. It provides real-time communication between the driver and listeners through WebSockets. When a driver selects parameters for waveform generation, they are transmitted to all connected listeners via socket events.

The server keeps sessions, driver tokens and each session's last waveform state in a SQLite database. New listeners who join an ongoing session, and listeners who reconnect, get the current waveform straight away, with any ramp moved on to where it has got to. Sessions survive a restart: a driver who comes back within a minute of the server starting gets their session back.

## Installation

You need Node.js 22.22.2+ or 24.15+; 24 is recommended. To install and run the application:

1. Clone the repository
2. Run `npm install` to install the necessary dependencies
3. Start the server with `npm start` (or `node index.js`)

## Usage

Once the server is running, navigate to the application URL (e.g., http://localhost:5000) in your browser. You will be presented with options to create a session as a driver or join an existing session as a listener.

If you choose to create a session, you will be given a unique session ID that you can share with others who want to listen to the generated waveforms. Listeners can join a session by entering the provided session ID on electron's homepage.

In "solo" mode, users can experiment with waveform generation without sharing it with others. Simply select "play solo" from the homepage to begin.

There is also a feature that allows users to set up an automated session driven by a simple AI.

Listeners can always stop the sound on their own end with their STOP button or Escape; they start following the driver again when they click to ride. If a listener loses the connection to the server for more than 10 seconds, both channels stop until it is back.

## Configuration

Copy `config.js-dist` to `config.js` and edit it to specify your site preferences.  Options are documented in the file.

Two settings can also come from the environment, which is how a container sets them: `DB_PATH`, the database file, and `TRUST_PROXY`, the proxies in front of the server. See [docs/DEPLOY.md](docs/DEPLOY.md).

The site sends a `Content-Security-Policy` that lets its pages run only the site's own scripts, none inline, and load images, fonts and frames only from the site itself (and `data:`/`blob:` images), guarding riders' pages and the devices they drive against injected script. Footnotes (`indexFootnotesFile`) with inline scripts, inline event handlers (`onclick=`, `onerror=`) or scripts, images or frames from other sites (donation widgets, embeds) are blocked by it; set `security.contentSecurityPolicy: false` in `config.js` to send none.

### Behind a reverse proxy

The server limits new sessions per visitor address (10 an hour) and automated sessions per address. It trusts `X-Forwarded-For` from loopback and private-network proxies by default, which covers nginx, Apache, or Caddy on the same machine or on a Docker network. With no reverse proxy in front of the server, including a port published straight from Docker, set `TRUST_PROXY=false`. For other setups, see [Behind a proxy: TRUST_PROXY](docs/DEPLOY.md#behind-a-proxy-trust_proxy).

## Upgrading

1. Check config.js-dist for any new settings that should be copied to your config.js file.
2. Check your Node.js version: 22.22.2+ or 24.15+ is needed.
3. Run `npm install`
4. The bundled images moved to `public/img/`. A config.js `bottleImage: 'bottle.png'` still works (the server finds it in `img/` and logs a note), but change it to `'img/bottle.png'`. Your own images in `public/` keep working.
5. In Docker, the image sets `DB_PATH=/app/data/electron-state.sqlite3`, and `DB_PATH` now overrides `dbPath` in a mounted `config.js`. If your mounted `config.js` points `dbPath` elsewhere, set `DB_PATH` to that file instead, or move the database, or you will start with an empty database.
6. New sessions are limited to 10 an hour per visitor address. Behind a reverse proxy the server must see visitors' addresses: see the [reverse proxy note](#behind-a-reverse-proxy) above or [docs/DEPLOY.md](docs/DEPLOY.md).

If you see a `NODE_MODULE_VERSION` mismatch error for `better-sqlite3` on startup (e.g. "was compiled against a different Node.js version"), run `npm rebuild better-sqlite3` to recompile it for your current Node version.

## Cloud deployment

See [docs/DEPLOY.md](docs/DEPLOY.md) for instructions.

## SmartStim4 file support

Electron now supports playback of SS4 files in limited fashion.

I had to add a second Amplitude Modulation section because SS4 has one.  Rather than only show it while playing an SS4 file, I've just let it be a new part of the interface which can be
enabled/disabled with the new "pro mode" button at the very top right of the interface.

If you want to update your electron but don't want to enable SmartStim support or the "pro mode" features, you can disable it by setting the `promode` feature flag to false in config.js.

Based on the > 1000 example files I have from the Stimaddict archive, I've decided not to bother supporting certain features that it seems aren't widely used or would make the UI a mess:

  - Three scripts used a square wave and otherwise it's all sine, so I didn't worry about support for the sine/square hybrid or the uni- and bi-polar waveforms.

  - Volume ramp is supported, but no one ever sets Max or Min values, so I just set the ramp target to 0 or 100 based on whether the ramp rate is negative or positive.  It seems that it gates how far
    it ramps based on the length of time that step is playing.

  - SS4 supports ramping not only for volume but also for every other setting.  I played with supporting this, as you can see partly done in branch all_the_ramps, but it was way too much UI for a
    realtime driver, so I abandoned it.


## Automated Driver Feature

The application includes an Automated Driver feature that generates random changes in waveform parameters at specified intervals. This feature uses a configuration object to manage settings for the automated driver.

Here's an example of the configuration object, which can be found in `server/automated-driver-config.js`:

```javascript
const automatedDriverConfig = {
    startMaxVolumeChange: 2,
    endMaxVolumeChange: 5,
    noChangesProbability: 0.3,
    msBetweenUpdates: 15000,
    painMinShocks: 5,
    painMaxShocks: 15,
    painMinShockLength: 0.05,
    painMaxShockLength: 0.5,
    painMinTimeBetweenShocks: 0.2,
    painMaxTimeBetweenShocks: 1.0
};
```

The configuration parameters are as follows:

- `startMaxVolumeChange`: The maximum volume change that will be allowed at the start of a session. Maximum volume changes are interpolated between `startMaxVolumeChange` and `endMaxVolumeChange` throughout the session. (default: 2).
- `endMaxVolumeChange`: The maximum volume change that will be allowed at the end of a session. Maximum volume changes are interpolated between `startMaxVolumeChange` and `endMaxVolumeChange` throughout the session. (default: 5).
- `noChangesProbability`: The probability of no changes occurring in the waveform parameters during an update interval. (default: 0.3).
- `msBetweenUpdates`: The time in milliseconds between each update of the waveform parameters. (default: 15000).
- `painMinShocks` and `painMaxShocks`: How many shocks will be administered in one go when the optional pain feature kicks in.
- `painMinShockLength` and `painMaxShockLength`: Length of each individual shock when the optional pain feature kicks in.
- `painMinTimeBetweenShocks` and `painMaxTimeBetweenShocks`: Rest between each individual shock when the optional pain feature kicks in.

## Playlist Driver feature

This is an always-running drive that plays session files randomly from a specified directory.

See config.js-dist for config options.

# Emoji Responses feature

Enable `emojiResponses` in config.js to allow riders to set an emoji as their status, updated on the driver's screen.  Can be used in addition to or instead of the classic traffic lights response system.

## Customizing the Emoji Picker

The emoji picker supports extensive customization via the `emojiPicker` section in `config.js`.  See `config.js-dist` for all available options.

**Custom category tabs** - Add curated tabs with hand-picked emoji that appear at the left of the tab bar:

```javascript
emojiPicker: {
    customTabs: [
        { id: 'reactions', label: 'Reactions', icon: '\u2B50', emoji: ['\u2764\uFE0F', '\uD83D\uDE00', '\uD83D\uDC4D', '\uD83D\uDD25'] }
    ]
}
```

**Pre-seed recently used** - Provide a default set of emoji that shows in the recently-used row before the user has their own history:

```javascript
emojiPicker: {
    recentlyUsed: {
        defaultEmoji: ['\u2764\uFE0F', '\uD83D\uDE00', '\uD83D\uDC4D', '\uD83D\uDD25']
    }
}
```

**Hide categories** - Remove any or all standard emoji category tabs:

```javascript
emojiPicker: {
    excludeCategories: ['flags', 'symbols']  // or 'all' to hide every standard tab
}
```

**Filter emoji** - Show only specific emoji, or exclude specific emoji from the standard tabs:

```javascript
emojiPicker: {
    excludeEmoji: ['\uD83D\uDCA9']
}
```

**Emoji Tab Builder** - Building the unicode arrays for `customTabs` by hand is tedious. Visit `/emoji-tab-builder/` on your running server to use an interactive tool: click emoji from the picker to collect them in a textarea, rearrange or remove as needed, then hit "Generate Array" to get a JSON array of unicode escapes ready to paste into your config.

For complete picker documentation including theming and reuse outside of electron, see [docs/EMOJI-PICKER.md](docs/EMOJI-PICKER.md).

# Devices

Besides the audio output, the player can drive an e-stim device directly from the waveform, on the driver's page, a listener's or in solo mode. Both need desktop Chrome or Edge, and both are off by default.

## DG-Lab Coyote

Enable `coyote` in config.js to support direct Bluetooth connection to DG-Lab Coyote V2 and V3 devices (Web Bluetooth).

## TwoBridge (2B)

Enable `twobridge` in config.js to support a 2B connected over USB (Web Serial). It needs a 2B running the TwoBridge replacement firmware; a 2B on its original firmware is refused.

The box's own knobs set the maximum, and the page sends each channel as a share of its knob. Output starts only once the box is in Bridge mode and Start output is pressed; E-STOP or Escape ends it, and so does a pulled cable or a stalled connection.

# Development

- `npm test` runs the tests.
- `npm run dev` runs the server and restarts it when a server file changes.
- `npm run lint` checks the JavaScript against ESLint's rules; `npm run format` formats it.
- `npm test` includes a reference recording of what the player page plays
  (`test/fixtures/player-reference.txt`): a change to what plays updates it.

Some behaviour is not what the controls suggest but is kept, as sessions and saved
scripts rely on it: AM plays at 71% of its depth, slow frequency ramps do not move, and
more. See [docs/KNOWN-QUIRKS.md](docs/KNOWN-QUIRKS.md) before changing what plays.

## License

This project is licensed under the MIT License. See the LICENSE file for details.

