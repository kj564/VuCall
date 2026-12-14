# VuCall — Deploy to GitHub Pages

VuCall's frontend is a fully static Next.js export (`output: export`). GitHub
Pages serves only HTML/CSS/JS assets; it does not run a Next.js server,
database, or signaling process.

## Deploy

1. Push the repository to GitHub.
2. Enable **Settings → Pages → Source: GitHub Actions**.
3. Push to `main`; the `Deploy to GitHub Pages` workflow builds and deploys.
4. Open `https://<your-username>.github.io/<repo-name>/`.

The workflow sets `NEXT_PUBLIC_BASE_PATH=/<repo-name>`. For a custom domain or
a user/organization root site, set it to an empty string.

## Local static-export check

```bash
bun install
bun run typecheck
bun run lint
NEXT_PUBLIC_BASE_PATH=/VuCall bun run build
```

The generated site is written to `./out`.

## Media and signaling boundaries

- Video/audio use WebRTC and prefer a direct peer-to-peer path. This is the
  main lever for smooth calls and low Cloudflare cost: media should not be
  relayed through Cloudflare when a direct path is available.
- A TURN fallback may still be required on restrictive networks. If TURN
  credentials are provided by a Cloudflare Worker, keep permanent credentials
  server-side and expose only short-lived ICE configuration to the browser.
- Signaling, accounts, contacts, and ciphertext chat storage live in the
  Cloudflare Worker backend (`backend/`); media stays peer-to-peer. Chat is
  end-to-end encrypted with the Rust/WASM core (`crypto/`). Full design,
  cost principles, and deploy steps: `docs/ARCHITECTURE.md`.
- Set `NEXT_PUBLIC_API_URL` to the deployed Worker URL (and
  `NEXT_PUBLIC_GOOGLE_CLIENT_ID` for encrypted Drive backup, see
  `docs/BACKUP.md`) in the GitHub Actions environment. Without the API URL
  the app runs in legacy room-code mode without accounts.
- Camera and microphone require a secure context. GitHub Pages provides HTTPS.

## Public build-time variables

See `.env.example`. Only public `NEXT_PUBLIC_*` values belong in the static
build; never place secrets there.
