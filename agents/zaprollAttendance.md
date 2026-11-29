# CCS Summit attendance & walk-in form integration guide (Direct Supabase)

For CCS Summit, open **Settings → Check-in → Attendance sessions** to use the per-session QR beside each configured session, and **Settings → Check-in → Walk-in Check-in** for the single event-wide walk-in QR.

The hosted webform app (`synergy-zaproll.vercel.app`) connects **directly to the shared ZapRoll Supabase database** from server-side code (Next.js Route Handlers / Server Components / Server Actions). Build:

- **Per-session attendance form:** `/forms/{sessionId}?type=attendance` (path UUID is `event_schedule.id`)
- **Single event-wide walk-in form:** `/forms/{eventId}?type=walk-in` (path UUID is `events.id`, CCS Summit is `dd191aad-6220-4683-96e0-c82e051acb9c`)

Always read fresh data on every visit (disable static generation and caching, return `Cache-Control: no-store`) so organizer edits in ZapRoll take effect immediately. All admission, roster, capacity, and duplicate checks run atomically inside Postgres RPC functions.

---

## Connect the webform server to Supabase

| Setting | Where | Value |
| --- | --- | --- |
| `SUPABASE_URL` | Webform server (private/server) | ZapRoll Supabase project URL (`https://fmdhzimdwgychhlknyqp.supabase.co`). |
| `SUPABASE_SERVICE_ROLE_KEY` | Webform server (**private server-only**) | Service role key used by server-side queries and RPC calls. **Never expose this key to the browser** (`NEXT_PUBLIC_*`). |
| `ZAPROLL_WEBFORM_BASE_URL` | ZapRoll backend | HTTPS forms base, e.g. `https://synergy-zaproll.vercel.app/forms`, used to generate QR links when admins save templates. |

> **Security note:** RLS is enabled on all scheduled-event tables (`events`, `event_schedule`, `event_venues`, `event_roles`, `event_participants`, `event_session_registrations`, `event_checkins`, `event_session_feedback`), and execute privileges on all submission RPCs are revoked from `public`, `anon`, and `authenticated`. Only `service_role` on your server can query them or invoke the RPCs. [Supabase API security](https://supabase.com/docs/guides/api/securing-your-api)

```ts
import { createClient } from '@supabase/supabase-js';

export const supabaseAdmin = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
  { auth: { persistSession: false, autoRefreshToken: false } },
);
```

---

## Part 1 — Per-session Attendance Form (`/forms/{sessionId}?type=attendance`)

### 1. Load the session, event, and saved template

Query `event_schedule` (joined with `events` and `event_venues`) using the `sessionId` UUID from the URL path. ZapRoll-generated QR links may also include `eventId` and `sessionId` query parameters; treat the database row matched by the path `sessionId` as authoritative.

```ts
const SUMMIT_EVENT_ID = 'dd191aad-6220-4683-96e0-c82e051acb9c';

const { data: session, error } = await supabaseAdmin
  .from('event_schedule')
  .select(`
    id,
    event_id,
    title,
    starts_at,
    ends_at,
    checkin_opens_at,
    walkins_open_at,
    attendance_open_override,
    attendance_url,
    attendance_template,
    venue:event_venues(id, name),
    event:events(id, name, event_mode, lifecycle, timezone)
  `)
  .eq('id', sessionId)
  .maybeSingle();
```

Determine page state from the returned row:

| Condition | Status / Web page behavior |
| --- | --- |
| Row missing, `attendance_template` or `attendance_url` is `null`, `event.event_mode !== 'scheduled'`, or `event.lifecycle === 'draft'` | **Unavailable (`404`)** — Show that the attendance form is unavailable. |
| `event.lifecycle === 'archived'` | **Closed (`410`)** — Show that the event is closed. |
| `!isCheckinOpen(session)` | **Closed (`410`)** — Show that session check-in is closed and offer a refresh button for early arrivals. |
| Otherwise | **Open (`200`)** — Render `session.attendance_template` (`title` and `questions` pages). |

Compute `isCheckinOpen(session)` using the same rule as the database:

```ts
const now = Date.now();
const isCheckinOpen =
  session.attendance_open_override ??
  (now >= Date.parse(session.checkin_opens_at) && now < Date.parse(session.ends_at));
```

### 2. Render the template and `showIf` conditional questions

`session.attendance_template` has shape:

```json
{
  "title": "Session attendance",
  "questions": [
    {
      "id": "page_checkin",
      "title": "Check in",
      "description": "",
      "questions": [
        {
          "id": "participant_type",
          "type": "choice",
          "label": "How are you checking in?",
          "required": true,
          "options": [
            "Student (Check in with Student Number)",
            "Faculty / Alumni / Other (Check in with Registration Email)"
          ],
          "statements": []
        },
        {
          "id": "student_number",
          "type": "text",
          "subtype": "short",
          "label": "Student number",
          "required": true,
          "statements": [],
          "showIf": {
            "questionId": "participant_type",
            "equals": "Student (Check in with Student Number)"
          }
        }
      ]
    }
  ]
}
```

Render `session.title`, `attendance_template.title`, then each page's `title`, `description`, and `questions` in order. Use the question `id` as the answer key. Supported question types: `header`, `text` (`subtype`), `choice` (`options`, `hasOther`), `likert` (`statements`, `likertScaleType`), `rating`, `privacy`, and `signature`. [Template builder](frontend/src/screens/EvaluationFormScreen.tsx#L42)

For CCS Summit (`session.event_id === SUMMIT_EVENT_ID`), registration is required on the session's roster (omit walk-in controls on the attendance form). Each session template includes:
- `check_in_instructions` (`header`) — session venue and instructions
- `participant_type` (`choice`, required) — `"Student (Check in with Student Number)"` or `"Faculty / Alumni / Other (Check in with Registration Email)"`
- `student_number` (`text`, short, `required: true`, `showIf`) — pass as `p_data.student_number` (omit `email`)
- `email` (`text`, email, `required: true`, `showIf`) — pass as `p_data.email` (no OTP required, omit `student_number`)
- `attendance_confirmation` (`choice`, required) — physical presence confirmation

Implement one generic visibility helper so event-specific logic is never hardcoded:

```ts
const isVisible = (q: { showIf?: { questionId: string; equals: string } }, values: Record<string, unknown>) =>
  !q.showIf || values[q.showIf.questionId] === q.showIf.equals;
```

- Only render, validate (`required`), and submit questions where `isVisible(question, values)` is `true`.
- Clear a hidden question's value when its condition becomes `false`.
- Send whichever visible identity field was filled (`student_number` **or** `email` — never both) at the top level of `p_data`, and put the remaining visible answers inside `p_data.answers`.

### 3. Submit attendance via Supabase RPC

For **CCS Summit** (`eventId === 'dd191aad-6220-4683-96e0-c82e051acb9c'`), call `public.submit_summit_session_attendance` from your server handler:

**Pre-registered student (Student Number):**

```ts
const { data, error } = await supabaseAdmin.rpc('submit_summit_session_attendance', {
  p_event: eventId,
  p_session: sessionId,
  p_data: {
    student_number: String(studentNumber), // keep as string to preserve leading zeros
    answers: {
      participant_type: 'Student (Check in with Student Number)',
      attendance_confirmation: 'I confirm that I am physically present at this session.',
    },
  },
});
```

**Registration email (Faculty / Alumni / Other, or Student fallback):**

```ts
const { data, error } = await supabaseAdmin.rpc('submit_summit_session_attendance', {
  p_event: eventId,
  p_session: sessionId,
  p_data: {
    email: email.trim(),
    answers: {
      participant_type: 'Faculty / Alumni / Other (Check in with Registration Email)',
      attendance_confirmation: 'I confirm that I am physically present at this session.',
    },
  },
});
```

- Omit `answers` if there are no extra answers to save.
- For **other (non-Summit) scheduled events**, call:
  - `submit_scheduled_student_attendance(p_event, p_session, p_data)` for student-number check-in, or
  - `submit_scheduled_attendance(p_event, p_session, p_data)` (with `answers`) / `submit_scheduled_event(p_event, 'attendance', p_session, p_data)` (without `answers`) for email check-in.

**Success return shape (`data`):**

```json
{
  "checkin_id": "uuid",
  "checked_in_at": "2026-12-02T01:05:12.345Z",
  "created": true
}
```

- First successful check-in returns `created: true` (treat as `201`).
- Repeat check-in attempts for the same participant and session are rejected by the database with `PT409` (`"You have already checked in to this session."`).

**Error handling (`error.code`):**

All ZapRoll Postgres RPCs raise custom SQLSTATE codes `PT4xx` with user-safe `error.message` text:

| `error.code` | HTTP equivalent | Web page behavior |
| --- | --- | --- |
| `PT400` | `400` | Ask the participant to correct the invalid or missing fields (`error.message`). |
| `PT404` | `404` | Unmatched student number / email on this session's roster. Direct the participant to try the registration-email path or visit the check-in desk. |
| `PT409` | `409` | Duplicate check-in (`"You have already checked in to this session."`) or capacity conflict — display `error.message`. |
| `PT410` | `410` | Check-in or event is closed (handle even if the page loaded while open). |
| Other / network | `500` / `503` | Show a temporary error and let the participant retry. |

Keep student numbers out of URLs and server logs, and rate-limit repeated submission attempts on your forms server.

---

## Part 2 — Single Event-Wide Walk-in QR (`/forms/{eventId}?type=walk-in`)

Instead of placing walk-in controls on every room's attendance QR, organizers have **one Walk-in QR** at the registration desk under **Settings → Check-in → Walk-in Check-in** with a single **Open / Closed** toggle (`events.walkin_open`).

### 1. Load open sessions and categories from Supabase

```ts
const SUMMIT_EVENT_ID = 'dd191aad-6220-4683-96e0-c82e051acb9c';
const SUMMIT_CATEGORIES = [
  'Information Technology Student',
  'Information Systems Student',
  'Computer Science Student',
  'CCS Faculty Member',
  'Alumni',
  'Other',
];

const { data: event } = await supabaseAdmin
  .from('events')
  .select('id, name, event_mode, lifecycle, timezone, walkin_open')
  .eq('id', eventId)
  .maybeSingle();

// 404 if !event || event.event_mode !== 'scheduled' || event.lifecycle === 'draft'
// 410 if event.lifecycle === 'archived' || !event.walkin_open
```

When `event.lifecycle === 'active'` and `event.walkin_open === true`, load the event's roles, venues, and sessions with live check-in counts:

```ts
const [{ data: roles }, { data: venues }, { data: sessions }] = await Promise.all([
  supabaseAdmin
    .from('event_roles')
    .select('id, name, student_priority, registration_capacity, required_fields')
    .eq('event_id', event.id)
    .order('name'),
  supabaseAdmin
    .from('event_venues')
    .select('id, name, capacity, role_caps')
    .eq('event_id', event.id)
    .order('name'),
  supabaseAdmin
    .from('event_schedule')
    .select('id, venue_id, title, starts_at, ends_at, checkin_opens_at, capacity, role_caps, attendance_open_override, checkins:event_checkins(count)')
    .eq('event_id', event.id)
    .order('starts_at'),
]);

const venueNames = new Map((venues ?? []).map(v => [v.id, v.name]));
const now = Date.now();

const openSessions = (sessions ?? [])
  .filter(s =>
    s.attendance_open_override ??
    (now >= Date.parse(s.checkin_opens_at) && now < Date.parse(s.ends_at)),
  )
  .map(s => {
    const checkedIn = s.checkins?.[0]?.count ?? 0;
    const remainingSeats = Math.max(0, (s.capacity ?? 0) - checkedIn);
    return {
      id: s.id,
      title: s.title,
      venue: venueNames.get(s.venue_id) ?? null,
      startsAt: s.starts_at,
      endsAt: s.ends_at,
      capacity: s.capacity,
      checkedIn,
      remainingSeats,
      full: s.capacity > 0 && remainingSeats === 0,
    };
  });
```

- Show `openSessions` as selectable options (disable or mark any where `full === true`). If `openSessions` is empty, inform the walk-in that no sessions are currently accepting check-ins.
- For CCS Summit, map the 6 categories to `event_roles`:
  - `Information Technology Student`, `Information Systems Student`, `Computer Science Student` → role where `name === 'Student'` (set `metadata.student_program` to `'Information Technology'` / `'Information Systems'` / `'Computer Science'` and collect `metadata.student_number`).
  - `CCS Faculty Member`, `Alumni`, `Other` → matching role by name (for `Other`, also require `metadata.participant_category_other`; omit `student_number` for non-students).

### 2. Submit walk-in check-in via Supabase RPC

Call `public.submit_scheduled_walkin` from your server handler. In one atomic Postgres transaction, it verifies `events.walkin_open`, session check-in status, `capacity`, `role_caps`, `reserved_students`, and student-number uniqueness, creates (or reuses) the participant with `source = 'walk-in'`, and records their check-in immediately:

```ts
const { data, error } = await supabaseAdmin.rpc('submit_scheduled_walkin', {
  p_event: eventId,
  p_session: selectedSessionId,
  p_data: {
    email: email.trim(),
    full_name: fullName.trim(),
    role_id: resolvedRoleId, // UUID from event_roles
    metadata: {
      participant_category: 'Computer Science Student',
      student_program: 'Computer Science',
      student_number: '26-0099', // omit for non-students
      year_and_section: 'BSCS 3A',
      contact_number: '09171234567',
    },
    // optional: answers: { ... }
  },
});
```

**Success return shape (`data`):**

```json
{
  "checkin_id": "uuid",
  "checked_in_at": "2026-12-02T01:12:00.000Z",
  "participant_id": "uuid",
  "session_id": "bde8d1a2-b528-483b-9542-d15fabff3cd5",
  "source": "walk-in",
  "created": true
}
```

**Error handling (`error.code`):**
- `PT400` → Invalid/missing email, full name, role, or metadata.
- `PT404` → Event or session not found.
- `PT409` → Already checked in to this session (`"You have already checked in to this session."`), session/category capacity is full, remaining seats are reserved for pre-registered students, or the student number is already registered under a different email.
- `PT410` → Walk-in check-in (`events.walkin_open = false`) or the chosen session is closed.

---

## Load an event-wide schedule list (optional)

If you render an event schedule page, query `events`, `event_venues`, and `event_schedule` directly:

```ts
const [{ data: event }, { data: venues }, { data: sessions }] = await Promise.all([
  supabaseAdmin.from('events').select('id, name, event_date, timezone, lifecycle').eq('id', eventId).maybeSingle(),
  supabaseAdmin.from('event_venues').select('id, name').eq('event_id', eventId).order('name'),
  supabaseAdmin
    .from('event_schedule')
    .select('id, venue_id, title, starts_at, ends_at, attendance_url, feedback_url, attendance_open_override')
    .eq('event_id', eventId)
    .order('starts_at'),
]);
```

Group sessions by day using `event.timezone` (`Asia/Manila`).

---

## Testing checklist

1. **Attendance QR (`/forms/{sessionId}?type=attendance`):**
   - Scan a published session QR on a phone; confirm `session.title` and questions match ZapRoll. Edit a question label in ZapRoll and refresh to confirm no stale cache.
   - Submit with a rostered Student's `student_number` → verify `created: true`, then retry → verify `PT409` (`"You have already checked in to this session."`).
   - Submit with a rostered Faculty/Alumni/Other `email` → verify `created: true`.
   - Submit with an unmatched student number or wrong session → verify `PT404`.
   - Toggle the session's attendance switch OFF in ZapRoll while the page is open → verify both fresh loads and stale submissions show the closed (`PT410`) state.
2. **Single Walk-in QR (`/forms/{eventId}?type=walk-in`):**
   - With **Walk-in Check-in** OFF in ZapRoll, load the walk-in page → verify it shows the closed state.
   - Turn **Walk-in Check-in** ON and open at least one session → refresh and verify the open session and remaining seats appear.
   - Submit a test walk-in → verify `created: true`, `source: 'walk-in'`, and that the participant immediately appears in ZapRoll **Participant Records** under **Walk-in** as `✓ Checked in`.
   - Retry the same walk-in submission → verify `PT409` (`"You have already checked in to this session."`).
   - Turn **Walk-in Check-in** OFF → verify new loads and stale submissions fail with `PT410`.

The Summit's event UUID and session UUIDs are in [CCS Summit registration field mapping](ccs-summit-registration-mapping.md#saved-summit-draft). Schema & RPC references: [Scheduled event schema](supabase/migrations/20261122064540_multi_event_workspace.sql) · [Attendance template schema](supabase/migrations/20261122152521_session_attendance_templates.sql) · [Attendance switch](supabase/migrations/20261127131148_session_attendance_switch.sql) · [Hosted Summit attendance RPC](supabase/migrations/20261128095428_summit_hosted_session_attendance.sql) · [Walk-in QR RPC](supabase/migrations/20261129170000_event_walkin_qr.sql) · [Duplicate check-in guard](supabase/migrations/20261129173000_reject_duplicate_checkins.sql).