# PalstaSocial pre-launch audit

**Audit date:** 1 January 2027  
**Build reviewed:** `PalstaSocial-Supabase-ready.zip`  
**Status:** Not approved for public launch yet

## Checks completed in a local Node.js environment

- `node --check server.js` — passed.
- Inline JavaScript extracted from `public/index.html` and checked with `node --check` — passed.
- `GET /` and `GET /index.html` — HTTP 200.
- `GET /health` — HTTP 200.
- `GET /manifest.webmanifest`, `GET /sw.js`, and `GET /icon.svg` — HTTP 200.
- Test email/password registration — passed.
- Authenticated state retrieval — passed.
- Text post creation and retrieval — passed.
- Small PNG upload and subsequent media retrieval — passed.
- Local database retained test account and post data after server restart — passed.
- Unauthenticated state endpoint returned public state without identifying the current user — expected behaviour observed.

These tests used local disk storage and a temporary local test database. They did **not** use the production Supabase project or a public hosting provider.

## Required before a public launch

1. Deploy the Node.js server to a supported Node.js host. A static-only hosting service cannot run this server by itself.
2. Configure `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and `SUPABASE_STORAGE_BUCKET=media` as server-side host secrets. Never put the service-role key in browser code, a public repository, screenshots, or chat.
3. Configure a unique owner password of at least 16 characters and the owner email as server-side host secrets. Do not reuse an old or predictable password.
4. Verify the deployed server can read and write the `palsta_state` row and upload, sign, fetch, and delete media in the private `media` bucket.
5. Run real HTTPS tests for registration, login, logout, posting, upload, media playback, restart/redeploy persistence, and account deletion.
6. Add and review appropriate privacy information, terms, community rules, contact/support details, and a data-retention/deletion process before collecting real users' data. Obtain adult/guardian and appropriate legal review.
7. Improve account recovery and email ownership verification before inviting a broad public audience.
8. Establish active content moderation and user-safety handling. The current app has post reporting and owner moderation, but this is not a complete safety/moderation system.
9. Keep the deployment to one server instance for now. The current application state is stored as one JSON document in one Supabase row; concurrent writes and multi-instance scaling are not suitable for this design.
10. Keep payment features disabled until an adult/guardian has reviewed the business, provider, tax, and legal requirements and completed provider setup. Payment credentials must remain server-side.

## Important limitations

- The health endpoint only confirms that the Node.js process responds; it does not prove that every user flow or Supabase operation works.
- No test can guarantee that users will never encounter a problem.
- Existing local media is not automatically migrated to Supabase. If the current app already contains real users or uploads, back up and migrate them carefully before switching storage.
- This audit is a limited functional review, not a full security, privacy, accessibility, or legal certification.

## Recommendation

Do not open public registration yet. First complete the server-side deployment and Supabase integration, then run a small supervised test with test accounts and no real payment features. Expand only after the required checks pass.
