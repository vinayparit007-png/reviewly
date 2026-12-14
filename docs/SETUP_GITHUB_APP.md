# Setting up the GitHub App

About 10 minutes. You only do this once.

## 1. Get a webhook URL for your laptop

GitHub must be able to reach your computer. Go to **https://smee.io**, click **Start a new channel**, copy the URL (looks like `https://smee.io/AbC123`). Put it in `.env` as `SMEE_URL`.

## 2. Create the App

GitHub → your avatar → **Settings → Developer settings → GitHub Apps → New GitHub App**.

| Field | Value |
|-------|-------|
| GitHub App name | anything unique, e.g. `reviewly-yourname`. The **slug** (lower-case, dashes) is what people type after `@` — put it in `GITHUB_APP_SLUG`. |
| Homepage URL | any URL, e.g. your GitHub profile |
| Webhook → Active | ✅ |
| Webhook URL | your smee URL |
| Webhook secret | a long random string. Put the same value in `GITHUB_WEBHOOK_SECRET`. (PowerShell: `-join ((48..57)+(97..122) \| Get-Random -Count 40 \| % {[char]$_})`) |

### Repository permissions

| Permission | Access | Why |
|------------|--------|-----|
| Contents | Read | clone the code, read `.reviewly.yaml` |
| Pull requests | Read & write | read diffs, post reviews and replies |
| Issues | Read & write | the summary comment and chat replies are issue comments |
| Checks | Read & write | the "Reviewly" check run |
| Metadata | Read | required by GitHub |

### Subscribe to events

`Pull request`, `Pull request review comment`, `Issue comment`, `Push`, `Installation` (and `Installation repositories` if offered).

Where can this App be installed? → **Only on this account** is fine.

Click **Create GitHub App**.

## 3. Collect the credentials

On the App's page:
- **App ID** (near the top) → `GITHUB_APP_ID`
- **Private keys → Generate a private key** → a `.pem` file downloads. Move it into the `reviewly` folder (it's git-ignored) and set `GITHUB_PRIVATE_KEY_PATH=./your-file.pem`.
  - Optional, safer: `pnpm encrypt-key .\your-file.pem` prints `GITHUB_PRIVATE_KEY_ENCRYPTED=…` (and a `SECRETS_ENCRYPTION_KEY` if you have none). Put both in `.env` and delete the `.pem`.

## 4. Install it

App page → **Install App** → choose your test repository.

## 5. Run

```powershell
pnpm infra:up
pnpm db:migrate
pnpm dev
```
In a second terminal:
```powershell
npx smee-client --url https://smee.io/AbC123 --target http://localhost:3000/webhooks/github
```

Open a pull request in the test repository. Within seconds you should see the **Reviewly** check run, then the summary comment, then inline comments.

## Troubleshooting

| Symptom | Likely cause |
|---------|--------------|
| API logs `401 invalid signature` | `GITHUB_WEBHOOK_SECRET` doesn't match the App's secret. |
| Nothing in API logs | smee client not running, or the App isn't subscribed to "Pull request". |
| Worker logs `GitHub App credentials are not configured` | `GITHUB_APP_ID` or the key path is wrong. |
| Summary says "No OpenAI API key" | Set `OPENAI_API_KEY`, or `LLM_MODE=mock` to see the offline stand-in. |
| Worker logs `Postgres unreachable — using IN-MEMORY stores` | Docker isn't running or you skipped `pnpm infra:up` / `pnpm db:migrate`. |
