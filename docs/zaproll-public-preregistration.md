# ZapRoll CCS Summit public pre-registration

## Environment checklist

Set these in `backend/.env` without replacing the existing `PORT=5002`, Supabase, or SMTP values:

- `ZAPROLL_API_BASE_URL=http://localhost:3000` when ZapRoll and the forms backend run on the same machine. For separate machines, use the ZapRoll host reachable from the forms backend; do not use a browser-only or Vercel `localhost` address.
- `ZAPROLL_FORMS_API_KEY=<shared-private-test-secret>`: use the same secret configured in ZapRoll's server environment. Keep it server-side and exchange it securely.
- `PRIVACY_NOTICE_VERSION=<school-approved-version>`: fill after the notice wording/version is approved. Submissions are rejected as temporarily unavailable while this is empty.
- `FRONTEND_ORIGINS=http://localhost:5173,http://127.0.0.1:5173,https://synergy-zaproll.vercel.app`: add the actual public form origin if it differs.

`frontend/.env` should retain `VITE_API_URL=http://localhost:5002/api`. The old `VITE_USE_REGISTRATION_CONFIG_MOCK` setting and fixture are removed.

After editing backend environment values, restart the backend so dotenv and the mailer load the settings. Restart Vite after changing frontend environment values; frontend code changes normally use hot reload.

## Verification checklist

1. From the machine running the forms backend, request `GET http://localhost:5002/api/health`. It calls ZapRoll's `GET /api/health`; expect HTTP `200` with `zaproll.status: "reachable"`. A `503` indicates the configured ZapRoll origin cannot be reached.
2. Open the private test event URL `/forms/<PRIVATE_EVENT_UUID>?type=pre-registration`. Confirm category roles load, switching roles preserves full name/email and email verification, and role-specific answers reset.
3. Request and confirm the email code. Submit valid test data and verify the ZapRoll response: `201` first submission, then `200` for the same verified email. Confirm the returned registration ID is displayed.
4. Check invalid required/choice answers return `400`, full quota returns `409`, closing pre-registration while the form is open makes submission return `410`, and an invalid/missing server key produces a temporary-service error.
5. Use the private test event's IDs and open its execution switch in ZapRoll before testing. The CCS Summit draft is for reviewing questions; its notice is placeholder copy and it is not a substitute for an approved private test event.

For session questions, template choice values must resolve to the approved session UUIDs (an option can carry the UUID as its `value` or `session_id`). Display labels are never submitted in place of those UUIDs.

The OTP session store is process-local for this single-backend development setup. Use a shared server-side session store before deploying multiple forms-backend instances.
