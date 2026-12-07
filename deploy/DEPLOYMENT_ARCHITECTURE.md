# OSA Deployment Architecture

This document explains the deployment architecture for OSA (Open Science Assistant) with Cloudflare integration for security and scalability.

## Table of Contents

- [Overview](#overview)
- [Production URLs](#production-urls)
- [BYOK (Bring Your Own Key)](#byok-bring-your-own-key)
- [Architecture Options](#architecture-options)
- [Security Layers](#security-layers)
- [Setup Instructions](#setup-instructions)
- [Apache Reverse Proxy](#apache-reverse-proxy)
- [Configuration](#configuration)
- [CLI Usage](#cli-usage)

---

## Overview

**Backend**: FastAPI + Docker on port 38528
**Frontend**: Cloudflare Pages (planned)
**API Proxy**: Cloudflare Worker with Turnstile protection

**Port Allocation:**
- HEDit prod: 38427
- HEDit dev: 38428
- OSA prod: 38528
- OSA dev: 38529

---

## Production URLs

| Environment | API URL | Docker Image Tag | Port |
|-------------|---------|------------------|------|
| Production | `https://api.osc.earth/osa` | `ghcr.io/openscience-collective/osa:latest` | 38528 |
| Development | `https://api.osc.earth/osa-dev` | `ghcr.io/openscience-collective/osa:dev` | 38529 |

The backend knows which of the two it is: `OSA_DEPLOYMENT` (`production` or `develop`), which every launch script in `deploy/` passes,
and when that is unset, `develop` for a container mounted at `/osa-dev`.
Production names itself rather than relying on that fallback, since both containers read the same `.env`.
A community config value written per deployment resolves to that deployment's entry,
so the development host reads a community's staging data (NEMAR's `mcp-test.nemar.org` and `zarr-test.nemar.org`)
([ADR 0013](../docs/adr/0013-the-chat-follows-its-deployment.md)).

### What each image tag means

| Tag | Moves when | Use it for |
|-----|-----------|------------|
| `latest` | a STABLE release is published | production; the most recent released version, not the head of `main`. Pre-releases never move it |
| `X.Y.Z` | any release is published | pinning and rollback; immutable once written |
| `X.Y` | a stable release is published | following a minor line; `type=semver` skips prereleases |
| `main` | every push to `main` | following a branch head deliberately |
| `develop` | once per push to `develop`, after its version bump | following a branch head deliberately |
| `dev` | once per push to `develop`, after its version bump | the development host |
| `sha-<commit>` | every build | tracing an image back to a commit |

`latest` followed the head of `main` until issue #379. That was two problems at
once.

Two pushes to `main` seconds apart both wrote the tag with no ordering between
them; the v0.8.9 release lost that race, and production served `0.8.9.dev0`
while `main` said `0.8.9`.

And no versioned image existed between 0.6.2 and 0.8.9, because
`docker-build.yml` was keyed only on `push`, while `tag-release.yml` pushes the
release tag using the default `GITHUB_TOKEN` -- and GitHub does not start
workflow runs from events that token created. The `gh release create` step in
the same job runs under `CI_ADMIN_TOKEN`, a PAT, which is why the `release`
event was seen and `Publish to PyPI` (already subscribed to it) was the only
workflow that ran. Anything in this pipeline that needs to trigger another
workflow has to be authored by the PAT, not the default token.

Production now tracks stable releases. To follow the branch instead, point a
host at `:main`.

**Republishing images for an existing tag**, including releases that predate the
fix:

```bash
gh workflow run docker-build.yml --ref v0.8.9
```

**Frontend:**
- Production: `https://demo.osc.earth`
- Development: `https://develop-demo.osc.earth`

---

## BYOK (Bring Your Own Key)

OSA supports BYOK, allowing users to provide their own LLM API keys instead of relying on server-configured keys.

### How It Works

Users can pass their own API keys via HTTP headers:

| Header | Provider |
|--------|----------|
| `X-Anthropic-API-Key` | Anthropic (api.anthropic.com); wins if both are sent |
| `X-OpenRouter-Key` | OpenRouter |

Those two, and no others.
A key header naming any other provider is ignored, and does not authenticate the request.

### Authentication Policy

- **With BYOK**: Users providing either header above bypass the server API key requirement, because the key they send is the key their request runs on
- **Without BYOK**: Users must provide server API key via `X-API-Key` header

### Example Request with BYOK

```bash
curl -X POST https://api.osc.earth/osa-dev/hed/chat \
  -H "Content-Type: application/json" \
  -H "X-Anthropic-API-Key: sk-ant-your-key" \
  -d '{"message": "What is HED?", "stream": false}'
```

OpenRouter remains a supported BYOK alternative:

```bash
curl -X POST https://api.osc.earth/osa-dev/hed/chat \
  -H "Content-Type: application/json" \
  -H "X-OpenRouter-Key: sk-or-your-key" \
  -d '{"message": "What is HED?", "stream": false}'
```

No `X-API-Key` required when using BYOK headers.

### CLI Configuration for BYOK

```bash
# Set up your API key (the provider is read from the key's prefix)
osa init --api-key "sk-ant-your-key"

# Or set it directly, per provider
osa config set --anthropic-key "sk-ant-your-key"
osa config set --openrouter-key "sk-or-your-key"

# Ask a question (uses saved key via BYOK)
osa ask -a hed "What is HED?"

# Use against dev server
osa ask -a hed "What is HED?" --api-url https://api.osc.earth/osa-dev
```

---

## Architecture Options

### Option 1: Direct Connection (Development)

```
┌─────────────────────────────┐
│  Frontend                   │  ← Static Site / Local Dev
│  (localhost:3000)           │
└──────────────┬──────────────┘
               │ HTTP
               ▼
┌─────────────────────────────┐
│  OSA Backend                │  ← FastAPI
│  localhost:38528            │
│  (CORS validation)          │
└─────────────────────────────┘
```

### Option 2: Cloudflare Worker Proxy (Production)

```
┌─────────────────────────────┐
│  Frontend                   │  ← Cloudflare Pages
│  (osa.pages.dev)            │
│  + Turnstile Challenge      │
└──────────────┬──────────────┘
               │ HTTPS + Turnstile Token
               ▼
┌─────────────────────────────┐
│  Cloudflare Worker          │  ← API Proxy
│  (api.osa.pages.dev)        │
│  - Validates Turnstile      │
│  - Rate limiting            │
│  - Adds API token           │
└──────────────┬──────────────┘
               │ HTTPS + API Token
               ▼
┌─────────────────────────────┐
│  Cloudflare Tunnel          │  ← Secure Tunnel
│  (cloudflared)              │
└──────────────┬──────────────┘
               │
               ▼
┌─────────────────────────────┐
│  OSA Backend                │  ← Docker Container
│  127.0.0.1:38528            │
│  (Validates API Token)      │
└─────────────────────────────┘
```

---

## Security Layers

### Layer 1: Turnstile (Frontend → Worker)

**Purpose**: Bot protection at the edge
**Location**: Cloudflare Worker validates Turnstile token

Turnstile is Cloudflare's CAPTCHA alternative:
- Invisible challenge (no user interaction needed)
- Blocks automated attacks
- Free for unlimited verifications

**Frontend Integration:**
```html
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
<div class="cf-turnstile" data-sitekey="YOUR_SITE_KEY"></div>
```

**Worker Validation:**
```javascript
async function validateTurnstile(token, remoteIP, env) {
  const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      secret: env.TURNSTILE_SECRET_KEY,
      response: token,
      remoteip: remoteIP,
    }),
  });
  const result = await response.json();
  return result.success;
}
```

### Layer 2: API Token (Worker → Backend)

**Purpose**: Authenticate Worker requests to backend
**Location**: Worker adds token, backend validates

**Worker adds token:**
```javascript
const backendRequest = new Request(backendUrl, {
  method: request.method,
  headers: {
    ...Object.fromEntries(request.headers),
    'X-API-Token': env.BACKEND_API_TOKEN,
  },
  body: request.body,
});
```

**Backend validates:**
```python
# In FastAPI middleware
def validate_api_token(request: Request):
    token = request.headers.get("X-API-Token")
    expected = settings.api_key
    if expected and token != expected:
        raise HTTPException(status_code=401, detail="Invalid API token")
```

### Layer 3: CORS (Backend)

**Purpose**: Ensure requests only from allowed origins
**Location**: FastAPI CORS middleware

```python
# In src/api/main.py
app.add_middleware(
    CORSMiddleware,
    allow_origins=["https://osa.pages.dev", "https://api.osa.pages.dev"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
```

---

## Setup Instructions

### Docker Deployment

```bash
# Pull from GHCR
docker pull ghcr.io/openscience-collective/osa:latest

# Run container
docker run -d \
  --name osa \
  -p 38528:38528 \
  -e API_KEYS=your-api-token \
  -e AWS_BEARER_TOKEN_BEDROCK=your-bedrock-api-key \
  ghcr.io/openscience-collective/osa:latest

# Verify health
curl http://localhost:38528/health
```

### Cloudflare Tunnel Setup

```bash
# Install cloudflared
# macOS: brew install cloudflare/cloudflare/cloudflared
# Linux: wget https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64

# Login to Cloudflare
cloudflared tunnel login

# Create tunnel
cloudflared tunnel create osa-backend

# Configure tunnel (config.yml)
cat > ~/.cloudflared/config.yml << EOF
tunnel: YOUR_TUNNEL_ID
credentials-file: /path/to/credentials.json

ingress:
  - hostname: api.osa.pages.dev
    service: http://localhost:38528
  - service: http_status:404
EOF

# Run tunnel
cloudflared tunnel run osa-backend
```

### Cloudflare Worker Deployment

```bash
cd workers

# Install wrangler
npm install -g wrangler
wrangler login

# Set secrets
wrangler secret put TURNSTILE_SECRET_KEY
wrangler secret put BACKEND_API_TOKEN

# Deploy
wrangler deploy
```

---

## Configuration

### Environment Variables

**Backend (.env):**
```bash
# Server
PORT=38528
HOST=0.0.0.0

# Security
API_KEYS=your-backend-api-token

# On the lab server these come from Infisical (osc, prod /osa/server) via
# deploy/sync-env.sh; set them there, not in ~/osa/.env.
# LLM Provider: Claude (and the other platform models) on Amazon Bedrock
# (CLAUDE_BACKEND=bedrock, the default; see .env.example). OpenRouter remains
# a supported BYOK-only alternative.
AWS_BEARER_TOKEN_BEDROCK=your-bedrock-api-key

# HED tag suggestions: the hed-lsp daemon (default https://hedtools.org/hed-lsp).
# On hedtools it is http://hed-lsp:38530; every deploy script attaches the
# container to the Docker network hed-lsp and logs a WARNING if it cannot.
# Without that network, an internal URL leaves suggest_hed_tags unavailable.
HED_LSP_URL=http://hed-lsp:38530
```

**Worker (wrangler.toml secrets):**
```bash
TURNSTILE_SECRET_KEY=your-turnstile-secret
BACKEND_API_TOKEN=your-backend-api-token
```

### Port Configuration

The port is configurable via environment variable:
```bash
# Default: 38528
PORT=38528 docker run ...
```

Or via CLI:
```bash
osa serve --port 38528
```

---

## Security Comparison

| Layer | Protects Against | Location |
|-------|-----------------|----------|
| Turnstile | Bots, automated abuse | Edge (Worker) |
| API Token | Unauthorized backend access | Worker → Backend |
| CORS | Cross-origin attacks | Backend |
| Rate Limiting | DoS, abuse | Worker (KV) |
| HTTPS | Man-in-the-middle | Cloudflare |

---

## Monitoring

### Health Check
```bash
curl https://api.osa.pages.dev/health
```

### Worker Logs
```bash
wrangler tail
```

### Backend Logs
```bash
docker logs -f osa
```

---

## Cost Estimation

### Cloudflare (Free Tier)
- Workers: 100,000 requests/day
- Pages: Unlimited static sites
- Turnstile: Unlimited verifications
- Tunnel: Free

### LLM API
- Platform-funded traffic runs on Amazon Bedrock (Claude included, ADR 0018), billed to Open Science Collective's AWS account
- BYOK or community-funded OpenRouter requests: varies by model (see .context/research.md)

**Estimated monthly cost for 10,000 requests: ~$1-5**

---

## Apache Reverse Proxy

For servers using Apache as a reverse proxy (alternative to Cloudflare Tunnel):

### Configuration

```apache
# /etc/apache2/sites-available/apache-api.osc.earth.conf

<VirtualHost *:443>
    ServerName api.osc.earth

    # SSL configuration (managed by certbot or similar)
    SSLEngine on
    SSLCertificateFile /path/to/cert.pem
    SSLCertificateKeyFile /path/to/key.pem

    # PRODUCTION: OSA API Backend (port 38528)
    ProxyPass /osa/ http://localhost:38528/
    ProxyPassReverse /osa/ http://localhost:38528/

    # DEVELOPMENT: OSA Dev API Backend (port 38529)
    ProxyPass /osa-dev/ http://localhost:38529/
    ProxyPassReverse /osa-dev/ http://localhost:38529/
</VirtualHost>
```

### Enable Required Modules

```bash
sudo a2enmod proxy proxy_http ssl
sudo systemctl reload apache2
```

---

## CLI Usage

### Installation

```bash
# From PyPI (lightweight, ~7 dependencies)
pip install open-science-assistant

# From source (with server dependencies)
git clone https://github.com/OpenScience-Collective/osa.git
cd osa
uv sync
```

### Commands

```bash
# Setup (saves API key securely)
osa init

# Ask a question
osa ask -a hed "What is HED?"

# Interactive chat session
osa chat -a hed

# Override API URL per-command
osa ask -a hed "What is HED?" --api-url https://api.osc.earth/osa-dev

# Configuration
osa config show                           # Show current config
osa config set --openrouter-key "sk-..."  # Set LLM API key
osa config path                           # Show config file location

# Server management (requires pip install 'open-science-assistant[server]')
osa serve                                 # Start API server
osa serve --port 38529 --reload           # Development mode
osa health --url https://api.osc.earth/osa  # Check API health
```

The CLI defaults to connecting to the production API at `https://api.osc.earth/osa`. Use `--api-url` to override.

---

**Last Updated**: February 2026
