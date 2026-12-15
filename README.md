# Alma Schedule – push sender

Runs `dispatch.js` for the Alma café staff scheduling app (Firebase project `alma-schedule-65896`).
It opens upcoming week calendars, queues due shift reminders, and sends pending outbox push notifications.
Running it again never sends the same item twice.

## Schedule

GitHub Actions runs `.github/workflows/dispatch.yml` every 15 minutes (`*/15 * * * *`, UTC).
You can also run it by hand from the **Actions** tab → **dispatch** → **Run workflow**.

## Secret

The Firebase service-account key is stored only as the Actions secret `FIREBASE_SERVICE_ACCOUNT`:

```bash
gh secret set FIREBASE_SERVICE_ACCOUNT -R AlmaElite/alma-schedule-push < /path/to/key.json
```

Never commit the key file.

## Run locally

```bash
npm ci
FIREBASE_SERVICE_ACCOUNT="$(cat /path/to/key.json)" node dispatch.js
```

## Note: scheduled workflows can be turned off

GitHub disables scheduled workflows in a repository after 60 days with no repository activity.
If reminders stop arriving, open the **Actions** tab and re-enable the **dispatch** workflow
(or push any commit to the repository).
