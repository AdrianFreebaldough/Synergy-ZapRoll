# ZapRoll attendance integration notes

The public check-in page uses `/forms/{sessionId}?type=attendance`. Synergy fetches the session template and event config through its backend; only the backend calls ZapRoll and holds `ZAPROLL_FORMS_API_KEY`.

## Environment

Set these in `backend/.env` and keep the key server-side:

```env
ZAPROLL_API_BASE_URL=https://<reachable-zaproll-backend-origin>
ZAPROLL_FORMS_API_KEY=<same-private-integration-secret-configured-in-zaproll>
```

`ZAPROLL_WEBFORM_BASE_URL` belongs in the ZapRoll backend environment, where the session attendance URLs are generated. It is not a frontend secret or a Synergy backend setting. The Synergy health check is `GET http://localhost:5002/api/health`; expect HTTP 200 and `zaproll.status: "reachable"`.

## Assumptions implemented pending ZapRoll confirmation

- Attendance email OTP reuses the existing event-scoped `/api/event-workspace/{eventId}/email-verification/request` and `/verify` routes and HttpOnly server session. The attendance request includes `attendance_session_id`; the backend confirms the attendance form currently resolves to the same event/session before sending a code. The verified address is attached server-side to email submissions.
- Student-number and verified-email are separate browser identity modes. `identity_mode` is Synergy-internal and is not forwarded. Student number is trimmed but otherwise sent as a string so leading zeroes and ZapRoll normalization are preserved.
- Walk-in mode is inferred by the presence of role/name/metadata on the verified-email request. Role `required_fields` is accepted as an array of strings/field objects or a boolean record. Required values are sent under `metadata`; unlisted metadata is discarded.
- Answer validation uses template `question.required`, `options`, and `hasOther`. Extra choice answers use `<questionId>_other`. Likert answers are represented as an object keyed by statement index. If Likert `options` are provided, they are checked against them. Rating is assumed to be 1–5. Privacy renders as a required acknowledgement checkbox, and signature uses a typed-name fallback. Confirm these wire formats and semantics with ZapRoll before relying on those question types in a live attendance form.
- Unknown question types use a text fallback keyed by question ID. A required unknown type may still fail ZapRoll validation if it expects a structured answer.
- The guide does not define exact error envelope keys. The proxy forwards ZapRoll's status and JSON body, and the UI looks for `fields`, `errors`, `message`, or `reason` while providing a generic status fallback.
- Student-number attempts are rate-limited in memory to 10 attempts per client IP and session within 10 minutes. This is a conservative local default, not a ZapRoll-specified threshold; it is per backend process and should be replaced with a shared limiter for multiple instances.

## Evaluation compatibility

The new attendance proxy writes check-ins through ZapRoll and does not create a local Supabase `attendance` record. `backend/src/controllers/evaluationController.ts` still verifies evaluation eligibility by reading Synergy's `registrations` and `attendance` tables. Therefore a participant whose registration and attendance exist only in ZapRoll may not pass evaluation attendance verification.

No evaluation code was changed. A safe compatibility implementation needs a documented ZapRoll API read contract to verify a check-in by event and participant identity (or a confirmed event-checkin identifier mapping) and the ZapRoll team’s answer on which identity is authoritative. Once that contract is available, update evaluation verification with approval because it is shared behavior. Do not synthesize Supabase attendance rows without a confirmed identity and event mapping.

## Private test-event checklist

1. Confirm `GET /api/health` from the Synergy backend machine reports ZapRoll reachable. Configure a private published test event, session template, role(s), and integration key in ZapRoll.
2. Open `/forms/{testSessionUuid}?type=attendance`. Confirm the fresh session title, event/session IDs, and saved questions render. Change a question label in ZapRoll and reload the same URL to confirm no stale template is served.
3. Submit a pre-registered student number as a string. Expect HTTP 201, then retry and expect 200 with the same `data.checkin_id`. Confirm only one ZapRoll check-in exists.
4. Verify an existing registrant’s email by OTP and submit. Confirm the backend uses its verified session address; changing the browser email after verification must require a new code.
5. Submit a walk-in before `walkinsOpenAt` and expect a 409 reason; fill the session capacity and expect 409; then use an eligible role during the open window and expect 201. Confirm `full_name`, `role_id`, and required metadata reach ZapRoll.
6. Close the attendance switch while a page is open. A fresh GET should show the closed state, and submitting the stale page should return 410.
7. Test invalid required answers and choice values (400), unmatched student number (404), and an invalid server key/service condition (401/503). Verify repeated student-number attempts are throttled.
