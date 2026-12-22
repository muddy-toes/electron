# Deployment Guide

This guide covers deploying Electron to various cloud providers.

## Prerequisites

- Node.js 22.22.2+ or 24.15+ (24 recommended); the Docker image uses Node 24
- npm or yarn
- Git (for version tracking)

## Environment Variables

| Variable      | Default                    | Description                                              |
|---------------|----------------------------|----------------------------------------------------------|
| `PORT`        | `5000`                     | Server listen port                                       |
| `NODE_ENV`    | -                          | Set to `production` for deployments                      |
| `DB_PATH`     | `./electron-state.sqlite3` | Database file; the Docker image sets it into `/app/data` |
| `ELECTRON_CONFIG` | `./config.js` | Another config file to read instead |
| `TRUST_PROXY` | `loopback, uniquelocal`    | The proxies in front of the server; see [Behind a proxy](#behind-a-proxy-trust_proxy) |

`DB_PATH` and `TRUST_PROXY` override `dbPath` and `security.trustProxy` in `config.js`. For other configuration, create a `config.js` file based on `config.js-dist`. The Docker image leaves `config.js` out, so in a container, mount it (see below) or use the variables.

## Important: SQLite Persistence

Electron uses SQLite for session state. Most cloud platforms have **ephemeral filesystems** - data is lost on redeploy. You need persistent storage for:

- `electron-state.sqlite3` (and `-wal`, `-shm` files)
- `saved_sessions/` (if enabled in config)
- `session_files/` (if using playlist driver)

The Docker image, and Render's config, put the database in `/app/data` through `DB_PATH`, where every config here mounts its volume. Elsewhere, set `DB_PATH` to a file in your volume.

Sessions are kept in the database so that their drivers can come back after a restart: for 60 seconds after a start, a driver who returns gets their session back. On SIGTERM the server closes the database and exits at once, so a deploy does not wait for the platform's stop timeout.

Each deployment method below addresses this requirement.

---

## Docker (Self-Hosted)

Best for: VPS, dedicated servers, self-hosted infrastructure.

### Quick Start

```bash
# Build and run
docker build -t electron .
docker run -p 5000:5000 -v electron-data:/app/data electron
```

### With Docker Compose

```bash
# Start
docker-compose up -d

# View logs
docker-compose logs -f

# Stop
docker-compose down
```

### Custom Configuration

Mount your config file:

```bash
docker run -p 5000:5000 \
  -v electron-data:/app/data \
  -v ./config.js:/app/config.js:ro \
  electron
```

Or edit `docker-compose.yml` to uncomment the config volume.

### HTTPS with Docker

Use a reverse proxy like Traefik, nginx, or Caddy:

**With Caddy (automatic HTTPS):**

```bash
# Caddyfile
your-domain.com {
    reverse_proxy electron:5000
}
```

**With nginx:**

```nginx
server {
    listen 443 ssl http2;
    server_name your-domain.com;

    ssl_certificate /path/to/cert.pem;
    ssl_certificate_key /path/to/key.pem;

    location / {
        proxy_pass http://localhost:5000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

---

## Behind a proxy: TRUST_PROXY

The server limits how many new sessions one address may start (10 an hour) and how often it may start an automated session. Each proxy appends the address it was reached from to the `X-Forwarded-For` header, and `TRUST_PROXY` tells the server which connections it should believe that header from.

By default (`loopback, uniquelocal`), the server trusts `X-Forwarded-For` from loopback and private-network addresses (127.0.0.0/8, ::1, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, fc00::/7): a reverse proxy on the same machine, one on a Docker network, or one on a host's internal network. The header is only read while the connection comes from a trusted address, walking from the right, so a visitor whose own address reaches the server cannot forge it, and a visitor behind a trusted proxy only controls the entries to the left of what the proxy appended.

The default assumes that every connection from a private address is one of your proxies. Set `TRUST_PROXY` yourself in these cases:

- **No reverse proxy at all:** set `TRUST_PROXY=false`, so the connection's own address is always used. This includes a port published straight from Docker (the `5000:5000` in `docker-compose.yml`): depending on the setup (Docker Desktop, rootless Docker or Podman, IPv6), visitors' connections can arrive from a private gateway address, which the default would trust, and a visitor could then write any address into the header to get past the per-address limits. The same goes for visitors reaching the server directly over a private network (a LAN).
- **A proxy that reaches the server from a public address,** such as a CDN connecting directly: set `TRUST_PROXY` to the number of proxies, as below.
- **A public proxy in front of private ones,** such as a CDN in front of a load balancer: the default trusts the private hop and counts every visitor as the CDN's address, and no warning appears, because the connection itself comes from a trusted address. Set `TRUST_PROXY` to the number of proxies, here 2.

`TRUST_PROXY` as a number is how many entries in `X-Forwarded-For`, counted from the right, your own proxies added. Set it too high and a visitor can write their own address into the header.

When the connection itself comes from an untrusted address and carries the header, the server logs a warning once, starting "A connection came through a proxy", and every client counts as that address and shares its limits. To find the number:

1. Deploy without `TRUST_PROXY`.
2. Open the site in a browser.
3. Look in the logs for the line that starts "A connection came through a proxy". It shows the header, for example `x-forwarded-for: 198.51.100.7, from 203.0.113.20` for a CDN at 203.0.113.20 connecting directly. Your browser sent no header, so every entry was added by a proxy.
4. Set `TRUST_PROXY` to the number of entries, here 1, and deploy again. The warning no longer appears.

The warning only looks at the connection itself, so it does not show the chain case above.

If the number of entries differs between requests, a hop count is not safe. `TRUST_PROXY` also takes the proxies' addresses or ranges, comma-separated, or `loopback`, as Express's [trust proxy setting](https://expressjs.com/en/guide/behind-proxies.html) does.

---

## Fly.io

Best for: Global deployment, automatic scaling, WebSocket support.

### Setup

1. Install the Fly CLI: https://fly.io/docs/hands-on/install-flyctl/

2. Login:
   ```bash
   fly auth login
   ```

3. Create the app (first time only):
   ```bash
   fly launch
   ```
   - Choose a unique app name
   - Select your preferred region
   - Say "No" to databases

4. Create a persistent volume:
   ```bash
   fly volumes create electron_data --size 1 --region iad
   ```
   Replace `iad` with your chosen region.

5. Update `fly.toml` with your app name.

6. Deploy:
   ```bash
   fly deploy
   ```

### Custom Configuration

Set secrets for sensitive config:
```bash
fly secrets set SOME_SECRET=value
```

### HTTPS

Fly.io provides automatic HTTPS. Your app will be available at:
- `https://your-app-name.fly.dev`

For custom domains:
```bash
fly certs create your-domain.com
```
Then add DNS records as instructed.

---

## Render

Best for: Simple deploys, automatic builds from Git.

### Setup

1. Create a Render account: https://render.com

2. Connect your GitHub/GitLab repository

3. Create a new Web Service:
   - Choose your repo
   - Render will detect `render.yaml` automatically

4. **Important**: The blueprint creates a 1GB disk. Adjust in `render.yaml` if needed.

### Manual Setup (Without Blueprint)

1. Create a new Web Service
2. Set:
   - **Build Command**: `npm ci --omit=dev`
   - **Start Command**: `node index.js`
   - **Environment**: `NODE_ENV=production`, `PORT=5000`, `DB_PATH=/app/data/electron-state.sqlite3`
3. Add a Disk:
   - **Mount Path**: `/app/data`
   - **Size**: 1 GB

### HTTPS

Render provides automatic HTTPS on `*.onrender.com` domains.

For custom domains:
1. Go to Settings > Custom Domains
2. Add your domain
3. Configure DNS as instructed
4. SSL certificate is provisioned automatically

---

## Railway

Best for: Easy deploys, good free tier.

### Setup

1. Create a Railway account: https://railway.app

2. Create a new project from GitHub

3. Railway auto-detects Node.js and deploys

4. **Add persistent storage**:
   - Go to your service
   - Click "Add Volume"
   - Set mount path to `/app/data`

### Environment Variables

Set in the Railway dashboard:
- `NODE_ENV=production`
- `PORT=5000` (Railway sets this automatically)
- `DB_PATH=/app/data/electron-state.sqlite3`, so the database is in the volume

### HTTPS

Railway provides automatic HTTPS. Generate a domain:
1. Go to Settings > Domains
2. Click "Generate Domain"

For custom domains, add them in the same section.

---

## Heroku

**Warning**: Heroku's filesystem is ephemeral. Session data will be lost on each deploy or dyno restart. For production use with Heroku, consider migrating to PostgreSQL.

### Setup

1. Install Heroku CLI: https://devcenter.heroku.com/articles/heroku-cli

2. Login:
   ```bash
   heroku login
   ```

3. Create app:
   ```bash
   heroku create your-app-name
   ```

4. Deploy:
   ```bash
   git push heroku main
   ```

### Deploy Button

Add this to your README for one-click deploys:

```markdown
[![Deploy](https://www.herokucdn.com/deploy/button.svg)](https://heroku.com/deploy)
```

### HTTPS

Heroku provides automatic HTTPS on `*.herokuapp.com`.

For custom domains:
```bash
heroku domains:add your-domain.com
```
Then configure DNS. SSL is automatic with ACM.

---

## Configuration Tips

### Using config.js in Production

For platforms supporting file mounts (Docker, Fly.io):
1. Create your `config.js` locally
2. Mount it into the container

For platforms without file mounts (Railway, Render, Heroku):
1. Use environment variables where possible
2. Or include a production `config.js` in your repo (be careful with secrets!)

### Database Path for Persistent Storage

When using mounted volumes, store the database in the mounted directory: set `DB_PATH`, or `dbPath` in `config.js`:

```javascript
module.exports = {
    dbPath: '/app/data/electron-state.sqlite3',
    savedSessionsPath: '/app/data/saved_sessions',
    // ... other config
};
```

### WebSocket Considerations

All platforms listed support WebSockets. Ensure:
- Connection timeouts are adequate (Socket.IO handles reconnection)
- If using a reverse proxy, configure it for WebSocket upgrade
- Fly.io: `auto_stop_machines = false` keeps the app running for persistent connections

---

## Monitoring

### Health Checks

`/healthz` answers `ok` while the server runs and its database answers, and `503` if the database does not. It logs nothing. The Fly, Render, Railway and Docker Compose configs check it.

### Logs

- **Docker**: `docker logs <container>` or `docker-compose logs -f`
- **Fly.io**: `fly logs`
- **Render**: Dashboard > Logs
- **Railway**: Dashboard > Deployments > Logs
- **Heroku**: `heroku logs --tail`

---

## Troubleshooting

### Native Module Build Failures

`better-sqlite3` requires compilation. If builds fail:
- Ensure Python 3, make, and g++ are available
- The Dockerfile handles this in the builder stage
- For Heroku/Railway, buildpacks usually include these
- npm 11 runs a package's install script only when the project allows it; `package.json` allows better-sqlite3's under `allowScripts`. If a build skips it, the server cannot open its database

### WebSocket Connection Issues

If WebSocket connections fail:
1. Check that HTTPS is properly configured
2. Ensure your reverse proxy (if any) supports WebSocket upgrade
3. Check for firewall rules blocking WebSocket ports

### Database Locked Errors

SQLite uses WAL mode for better concurrency. If you see lock errors:
- Ensure only one instance is running
- Check that the volume mount is working correctly
- Verify write permissions on the data directory
