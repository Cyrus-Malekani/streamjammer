<div align="center">

<img src="public/icon.svg" width="72" height="72" alt="">

# streamlivejam

**Let your stream play your Ableton set.**<br>
Live MIDI sliders and voice clips from any phone, straight into Ableton Live.

[![CI](https://github.com/Cyrus-Malekani/streamlivejam/actions/workflows/ci.yml/badge.svg)](https://github.com/Cyrus-Malekani/streamlivejam/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node 20+](https://img.shields.io/badge/node-20.12%2B-339933?logo=nodedotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5-3178c6?logo=typescript&logoColor=white)
![Web MIDI](https://img.shields.io/badge/Web-MIDI-ea580c)

[Install](#install) · [Use](#use) · [Deploy](#deploy) · [Configure](#configure) · [Contributing](#contributing)

</div>

---

| | |
|---|---|
| 🎚️ **Sliders** | Host builds them, guests move them, Ableton gets the CC |
| 🎙️ **Voice clips** | Guests record up to 15 s, host gets 16-bit `.wav` |
| 🔗 **One link** | Guests join by URL, no account or install |
| ⏸️ **Kill switch** | Lock every guest screen with one click |

```
guest browser ──WebSocket──▶ relay ──WebSocket──▶ host browser ──Web MIDI──▶ Ableton
```

## Install

Needs **Node 20.12+** and, for the host, **Chrome, Edge or Brave**.

```bash
git clone \
  https://github.com/Cyrus-Malekani/streamlivejam.git
cd streamlivejam
npm install
npm install --prefix server
```

Run the two processes in separate terminals:

```bash
npm start --prefix server   # relay on 127.0.0.1:8787
```

```bash
npm run dev                 # app on http://localhost:5173
```

## Use

**Host**

1. Create a virtual MIDI port: **IAC Driver** (macOS),
   [loopMIDI](https://www.tobias-erichsen.de/software/loopmidi.html)
   (Windows), or `snd-virmidi` / JACK (Linux).
2. In Ableton's MIDI settings, enable `Track` and `Remote` for that port.
3. Open the app, click **Create Live Room as Host** and pick the port
   under **MIDI Out**.
4. Add sliders, then map them in Ableton with `Cmd/Ctrl + M`.
5. Optional: **Link Ableton Folder** to drop voice clips into a folder
   pinned in Ableton's **Places**.
6. **Copy Guest Link** and share it.

**Guests** open the link, move the sliders and, if the host enables the
mic, record clips.

## Deploy

On a Debian or Ubuntu VPS with your domain pointed at it:

```bash
git clone \
  https://github.com/Cyrus-Malekani/streamlivejam.git
cd streamlivejam
cp config.example.env config.env
nano config.env              # set DOMAIN and EMAIL
sudo ./deploy/install.sh
```

The script installs nginx, certbot and Node if needed, builds the app,
runs the relay as a systemd service and gets an HTTPS certificate.

**Update** or apply new settings (this clears open rooms):

```bash
git pull && sudo ./deploy/install.sh
```

**Already serving that domain?** Set `NGINX_SITE="0"` and add the
`include` line the script prints to your existing `server` block.

> HTTPS is required: browsers block MIDI and the mic on plain HTTP.

## Configure

Everything lives in `config.env`, also used by local development.
See [config.example.env](config.example.env).

| Setting | Default | Meaning |
|---|---|---|
| `DOMAIN`, `EMAIL` | | Server name and certificate contact |
| `BASE_PATH` | root | Serve under a path such as `/jam` |
| `APP_NAME` | `streamlivejam` | Name shown in the app |
| `ROOM_PREFIX` | `jam` | Start of generated room codes |
| `PAUSED_MESSAGE` | | Shown to guests while paused |
| `MAX_CLIP_SECONDS` | `15` | Voice clip length, up to 60 |
| `MAX_CLIPS`, `MAX_PEERS`, `MAX_ROOMS` | `20`, `64`, `200` | Limits |
| `MAX_TOTAL_CLIP_MB` | `200` | Stored clips across all rooms, 10–4096 |

## Good to know

- Rooms and clips live in memory. A relay restart clears them.
- A hosted room code stays reserved for its host's browser for 24 hours
  after the room closes, or longer while guests are still in it. A relay
  restart forgets the reservation.
- Anyone who can reach the relay can create a room, so keep the limits
  low on a small VPS.

## Test

```bash
npm test          # Vitest
npm run build     # type-check + production build
```

GitHub Actions runs both, plus a full install on a fresh Ubuntu runner.

## Contributing

Contributions are welcome! See [CONTRIBUTING.md](CONTRIBUTING.md) for local setup, repository layout, and pull request guidelines, and our [Code of Conduct](CODE_OF_CONDUCT.md).

## Security

Please report security vulnerabilities privately via [GitHub Security Advisories](https://github.com/Cyrus-Malekani/streamlivejam/security/advisories/new) instead of opening a public issue. See [SECURITY.md](SECURITY.md) for details.

## License

[MIT](LICENSE) © 2026 Cyrus Malekani
