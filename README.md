# Palstasocial — real app

This folder is the full app: `server.js` (the server) + `public/index.html` (the app).
No extra packages are needed. It runs on Node.js 18 or newer. Supabase is accessed through the built-in Node.js fetch API.

## Run it on your computer (to try)
1. Install Node.js 18 or newer from https://nodejs.org.
2. Copy `.env.example` to `.env`.
3. Set `PUBLIC_URL=http://localhost:3000`, `OWNER_EMAIL` to your own owner email, and `OWNER_PASSWORD` to a unique random password of at least 16 characters.
4. Run `npm start` and open http://localhost:3000.

Owner login stays disabled until both owner settings are configured. Never publish `.env` or commit it to GitHub.

## Put it online with persistent storage (Supabase)

This version supports Supabase for durable database and media storage. When Supabase settings are present, the server loads and saves the app state in a `palsta_state` table and sends uploaded photos/videos to a Supabase Storage bucket. Local JSON and local media are used only when Supabase settings are both blank (local development).

### A. Create Supabase storage
1. Create a project at https://supabase.com/ (an adult should manage the account and billing settings).
2. Use the existing private Storage bucket named `media` (the app default). Keep it private; this app creates short-lived signed URLs for media display. Its current configured upload limit is 50 MB for videos and 15 MB for photos.
3. In Project Settings -> API, copy the Project URL and the `service_role` key. Put them only in server-side environment variables. Never expose the service-role key in browser code, a public repository, screenshots or messages. An adult should manage the project settings and hosting secrets.
4. In Supabase SQL Editor, run:

```sql
create table if not exists public.palsta_state (
  id text primary key,
  data jsonb not null,
  updated_at timestamptz not null default now()
);

alter table public.palsta_state enable row level security;
-- Do not add public policies. The server accesses this table using the secret service_role key.
```

5. Add `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and `SUPABASE_STORAGE_BUCKET=media` to the hosting provider's server environment settings. The service-role key is server-only; never add it to `public/index.html` or any browser config.

### B. Deploy the Node.js server
1. Use a Node.js host that supports long-running Node servers and environment variables.
2. Upload this folder or connect its repository. Build command can be left blank; start command: `npm start`.
3. Set `PUBLIC_URL` to the HTTPS deployment URL and set `OWNER_EMAIL` plus a unique random `OWNER_PASSWORD` (at least 16 characters) in the host's secret environment settings.
4. Keep one server instance. This app currently stores its application state as one JSON document in a Supabase row; it is suitable for an early small beta, not a large multi-instance social network. Do not run multiple server replicas because concurrent updates can overwrite each other.
5. Before switching an existing live app, back up the current `data/db.json` and `data/media` folder. On first startup, if the Supabase row does not exist, the server seeds it from the local JSON file bundled/present on the server. This app stores its application data in one `palsta_state` JSONB row; the other normalized tables in your project are not currently used by this code. Existing local media is not automatically migrated: use the migration procedure below before launch if there are existing users' posts/photos.

### C. Migrate existing media (if applicable)
For a brand-new app with no existing user uploads, no migration is needed. If you already have users/media, upload each existing file in `data/media` to the Supabase bucket using the same filename, then update/retain its `db.uploads` metadata. Do not delete the original files until you have verified all media URLs.

### D. Verify before launch
- Open `/health` and the homepage over HTTPS.
- Create a test account, sign in, upload a test image, create a post, restart/redeploy the server, and verify the account/post/image remain available.
- Check Supabase table `palsta_state` and the private `media` bucket for the saved data and media.
- Configure backups/export before accepting real users. The free tier has quotas and inactivity limitations; verify current Supabase terms and limits.

## Install on mobile (PWA)
- The app includes a web app manifest, icon and service worker. On a supported HTTPS browser, use the browser menu and choose **Install app** or **Add to Home Screen**.
- Offline caching is limited to the app shell; account actions, posts and media still require a network connection.

## Payments
- **PhonePe / Google Pay (direct UPI):** set your own verified `UPI_ID`. Users pay by scanning or saving the QR code, then enter their 12-digit UTR. Check the money arrived, then confirm it in Owner mode → Unverified payments.
- **Cashfree:** set `CF_APP_ID`, `CF_SECRET`, `CF_ENV`. India: UPI/cards/net banking in ₹. International payments: coming soon (turned off). Purchases unlock automatically.
  In the Cashfree dashboard → Developers → Webhooks, add: `https://YOUR-DOMAIN/api/cashfree/webhook`
- Cashfree pays your money into the bank account you gave them during KYC.

## Logins
- **Email + password:** works straight away.
- **Google:** Google Cloud Console → APIs & Services → Credentials → Create OAuth client ID → Web application. Add `https://YOUR-DOMAIN` to "Authorised JavaScript origins". Put the Client ID in `GOOGLE_CLIENT_ID`.
- **Apple:** Apple Developer account → Identifiers → Services ID with "Sign in with Apple" turned on. Add your domain and the return URL `https://YOUR-DOMAIN/`. Put the Services ID in `APPLE_SERVICES_ID`.

## Owner mode
Tap "Owner login" → password → email. Both are checked on the server. Set a unique 16+ character `OWNER_PASSWORD` and your owner `OWNER_EMAIL` in `.env` / hosting environment variables before launch. Never reuse a sample password.
