# P2P Bridge

Send photos and videos directly between any two devices (PC, iPhone, Android) over WebRTC, on any network. A tiny signaling server only introduces the two browsers; files never touch it.

## Run locally
```
npm install
npm start            # http://localhost:3000
npm run lan          # HTTPS on your Wi-Fi, for phones on the same network
```

## Deploy (Render, Railway, Fly...)
- Build: `npm install`  Start: `npm start`
- Health check path: `/healthz`
- Env: `TRUST_PROXY=1`

## Optional TURN relay (strict networks)
Set `TURN_URLS`, `TURN_USERNAME`, `TURN_CREDENTIAL`, or `CLOUDFLARE_TURN_KEY_ID` and `CLOUDFLARE_TURN_API_TOKEN`.

## Tests
`npm test` (signaling) and `node test/e2e.mjs` (two real Chrome windows).
