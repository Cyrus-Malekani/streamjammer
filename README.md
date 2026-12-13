<div align="center">

<img src="public/icon.svg" width="72" height="72" alt="">

# ableton-crowd-console

**Let your stream play your Ableton set.**<br>
Live MIDI sliders and voice clips from any phone, straight into Ableton Live.

![Node 20+](https://img.shields.io/badge/node-20%2B-339933?logo=nodedotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5-3178c6?logo=typescript&logoColor=white)
![Web MIDI](https://img.shields.io/badge/Web-MIDI-ea580c)

[Live demo](https://cyrus.nu/korpikorv/) · [Install](#install) · [Use](#use) · [VPS setup](#vps-setup)

</div>

---

| | |
|---|---|
| 🎚️ **Sliders** | Host builds them, guests move them, Ableton gets the CC |
| 🎙️ **Voice clips** | Guests record up to 15 s, host gets 16-bit `.wav` |
| 🔗 **One link** | Guests join by URL, no account or install |
| ⏸️ **Kill switch** | Lock every guest screen with one click |

The app calls itself **korpikorv** in the UI.

```
guest browser ──WebSocket──▶ relay ──WebSocket──▶ host browser ──Web MIDI──▶ Ableton
```

## Install

Needs **Node 20+** and, for the host, **Chrome, Edge or Brave**.

```bash
git clone \
  https://github.com/Cyrus-Malekani/ableton-crowd-console.git
cd ableton-crowd-console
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

1. Create a virtual MIDI port: **IAC Driver** (macOS) or
   [loopMIDI](https://www.tobias-erichsen.de/software/loopmidi.html)
   (Windows).
2. In Ableton's MIDI settings, enable `Track` and `Remote` for that port.
3. Open the app, click **Create Live Room as Host** and pick the port
   under **MIDI Out**.
4. Add sliders, then map them in Ableton with `Cmd/Ctrl + M`.
5. Optional: **Link Ableton Folder** to drop voice clips into a folder
   pinned in Ableton's **Places**.
6. **Copy Guest Link** and share it.

**Guests** open the link, move the sliders and, if the host enables the
mic, record clips.

## VPS setup

For Debian or Ubuntu, serving at `https://example.com/korpikorv/`.
Replace `example.com` with your domain, pointed at the server.

> HTTPS is required: browsers block MIDI and the mic on plain HTTP.

**1. Packages** (also install Node 20+, available at `/usr/bin/node`)

```bash
sudo apt update
sudo apt install -y git nginx certbot python3-certbot-nginx
```

**2. Build**

```bash
sudo git clone \
  https://github.com/Cyrus-Malekani/ableton-crowd-console.git \
  /opt/crowd-console
sudo chown -R "$USER" /opt/crowd-console
cd /opt/crowd-console
npm ci && npm run build
npm ci --omit=dev --prefix server
sudo mkdir -p /var/www/korpikorv
sudo cp -r dist/. /var/www/korpikorv/
```

**3. Relay service** in `/etc/systemd/system/crowd-console.service`

```ini
[Unit]
Description=ableton-crowd-console relay
After=network.target

[Service]
WorkingDirectory=/opt/crowd-console/server
ExecStart=/usr/bin/node start.mjs
Environment=HOST=127.0.0.1 PORT=8787
DynamicUser=yes
Restart=always

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now crowd-console
curl http://127.0.0.1:8787/health
```

**4. nginx** in `/etc/nginx/sites-available/crowd-console`

```nginx
server {
    listen 80;
    server_name example.com;

    location = /korpikorv { return 301 /korpikorv/; }

    location /korpikorv/ {
        root /var/www;
        index index.html;
    }

    location = /korpikorv/ws {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        access_log off;          # URLs carry the host token
    }

    location /korpikorv/api/ {
        proxy_pass http://127.0.0.1:8787;
        proxy_set_header Host $host;
        client_max_body_size 3m; # voice clips
        access_log off;
    }
}
```

**5. Enable and get a certificate**

```bash
sudo ln -s /etc/nginx/sites-available/crowd-console \
  /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d example.com
```

**Update later**

```bash
cd /opt/crowd-console && git pull
npm ci && npm run build
npm ci --omit=dev --prefix server
sudo cp -r dist/. /var/www/korpikorv/
sudo systemctl restart crowd-console
```

## Good to know

- Rooms and clips live in memory. A relay restart clears them.
- Anyone who can reach the relay can create a room. Limits: 200 rooms,
  64 peers and 20 clips per room, 2.5 MB per clip. On a small VPS, put
  access control or rate limiting in front.
- The relay serves the path prefix `/korpikorv` or the domain root.
  Other prefixes need an nginx rewrite.

## Test

```bash
npm test          # Vitest
npm run build     # type-check + production build
```
