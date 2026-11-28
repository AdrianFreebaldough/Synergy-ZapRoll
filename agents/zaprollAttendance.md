# CCS Summit attendance form integration guide

For CCS Summit, open *Config → Check-in → Attendance sessions* and use the QR beside each configured session. The QR uses the saved hosted webform link. A hosted Summit session requires the roster migration and the hosted-session attendance migration on the database used by the webform's ZapRoll API.

Build one web form at /forms/{sessionId}?type=attendance and use a separate QR for each session. The UUID in the path is the ZapRoll session ID. Load the session title and saved questions from the ZapRoll API on each visit so admins can update the form and schedule from ZapRoll. The forms server sends check-ins to ZapRoll, which applies attendance hours, capacity, and duplicate handling.

## Connect the forms server

| Setting | Value |
| --- | --- |
| ZAPROLL_API_BASE_URL | ZapRoll backend origin in the forms server’s environment. Use http://localhost:3000 when both servers run on the same machine. A hosted forms server needs a reachable HTTPS backend. |
| ZAPROLL_FORMS_API_KEY | The same integration secret in both servers’ private environments. Send it from the forms server in X-ZapRoll-Forms-Key on submission requests. The public GETs need no key. |
| ZAPROLL_WEBFORM_BASE_URL | Set on the ZapRoll backend to the HTTPS forms base, for example https://synergy-zaproll.vercel.app/forms. ZapRoll uses it to generate the session URL when an admin saves the attendance template. |

Check GET /api/health from the forms server. The ZapRoll API reads Supabase and keeps database credentials in the ZapRoll backend. [Supabase API security](https://supabase.com/docs/guides/api/securing-your-api)

## Load the questions for a scanned QR

Call GET /api/event-workspace/forms/{sessionId}?type=attendance using the path UUID. ZapRoll returns Cache-Control: no-store. Fetch fresh on every visit and disable static generation or fetch caching for this page. ZapRoll-generated QR links may also include eventId and sessionId query parameters. Use the form response for the authoritative event and session IDs and verify the returned sessionId matches the path.

Run these from the forms server in PowerShell using your test session UUID and configured ZapRoll origin. The second request loads the event’s schedule and roles.

$workspaceApi = "$($env:ZAPROLL_API_BASE_URL.TrimEnd('/'))/api/event-workspace"
$sessionId = '<published test session UUID>'
$form = (Invoke-RestMethod "$workspaceApi/forms/${sessionId}?type=attendance").data
$config = (Invoke-RestMethod "$workspaceApi/$($form.eventId)/config").data
$form.pages
$config.sessions

Example 200 response for a session with one extra question. The question and walk-in time are illustrative.

{
  "data": {
    "id": "bde8d1a2-b528-483b-9542-d15fabff3cd5",
    "type": "attendance",
    "eventId": "dd191aad-6220-4683-96e0-c82e051acb9c",
    "sessionId": "bde8d1a2-b528-483b-9542-d15fabff3cd5",
    "eventName": "CCS Summit 2026",
    "sessionTitle": "CCS Summit Opening Morning Session",
    "title": "Session attendance",
    "pages": [
      {
        "id": "page_checkin",
        "title": "Check in",
        "description": "",
        "questions": [
          {
            "id": "section",
            "type": "text",
            "label": "Class section",
            "required": false,
            "subtype": "short",
            "statements": []
          }
        ]
      }
    ],
    "walkinsOpenAt": "2026-12-02T00:15:00Z"
  }
}

Render sessionTitle, the template title, then each page’s title, description, and questions in order. Use the question id as the answer key. Render header as display text. Use subtype for text, options and hasOther for choice, and statements and likertScaleType for Likert. The builder also supports rating, privacy, and signature. Reuse the forms app’s renderer for the saved question types. A page with an empty questions array can still collect check-in identity. Validate required answers and choice values on the forms server against the saved template. ZapRoll checks that answers is an object and saves it on the first successful check-in. [Template builder](frontend/src/screens/EvaluationFormScreen.tsx#L42) · [Attendance answers migration](supabase/migrations/20261122152521_session_attendance_templates.sql)

For CCS Summit the response includes registrationRequired: true. Each session template includes:
- check_in_instructions (header) — session venue and instructions
- participant_type (choice, required) — "Student (Check in with Student Number)" or "Faculty / Alumni / Other (Check in with Registration Email)"
- student_number (text, short, required: true, showIf: { questionId: "participant_type", equals: "Student (Check in with Student Number)" }) — submit as top-level student_number (no email)
- email (text, email, required: true, showIf: { questionId: "participant_type", equals: "Faculty / Alumni / Other (Check in with Registration Email)" }) — submit as top-level email (no OTP verification needed, no student_number)
- attendance_confirmation (choice, required) — physical presence confirmation

### Generic conditional visibility (showIf)

Any question in a ZapRoll form template (pre-registration, attendance, or evaluation) may include an optional showIf rule:

"showIf": { "questionId": "participant_type", "equals": "Student (Check in with Student Number)" }

Implement one generic visibility helper in the webform renderer so event-specific logic never has to be hardcoded:

const isVisible = (q, values) =>
  !q.showIf || values[q.showIf.questionId] === q.showIf.equals;

- Only render, validate (required), and submit questions where isVisible(question, values) is true.
- Clear a hidden question’s value when its condition becomes false.
- For attendance submissions, send whichever visible identity field was filled (student_number or email) at the top level of POST /api/event-workspace/{eventId}/submissions/attendance, and place the remaining visible answers in answers.

ZapRoll requires a participant on the scanned session's roster for both methods. Omit walk-in controls when registrationRequired is true.

The organizer app also offers *Staff check-in* beside an open Summit session. After confirming the participant’s identity in person, staff submit a student number or registration email. The admin-only endpoint POST /api/event-workspace/{eventId}/sessions/{sessionId}/staff-checkin uses the same roster, attendance window, and capacity checks as the public form.

| GET result | Web page behavior |
| --- | --- |
| 200 | Render the saved form. This status indicates check-in is open at the time of the read. |
| 404 | Show that the attendance form is unavailable. Check the session UUID, publication state, saved template, and saved attendance URL. |
| 410 | Show that session check-in is closed. Offer a refresh for participants who arrived early. |
| 5xx or network failure | Show a temporary error and let the participant retry loading. |

## Load a session list or show schedule details

Call GET /api/event-workspace/{eventId}/config if you need an event-wide session list, venue and time details, or role choices for walk-ins. Use the eventId from the form response for the scanned session, or a known event UUID for an event-wide page. Use the URL without a form query parameter to get the full configuration.

| Response field | How to use it |
| --- | --- |
| data.sessions | Ordered by starts_at. Use id for keys and links, title for display, and attendance_url for a configured link. Find the scanned session by matching id to data.sessionId from the form response. |
| data.venues | Match session.venue_id to venue.id to display venue.name. |
| data.event.timezone | Format starts_at and ends_at with this time zone. Use it when grouping sessions by day. |
| data.roles | Use id, name, and required_fields for walk-in role choices and metadata. The general configuration returns the event’s roles. |

The session list includes closed and unconfigured sessions. A saved attendance_url means there is a link. Use the per-session form GET to decide whether the public page can accept check-ins. The public config returns 404 for a draft and 410 for an archived event. [Public configuration and form routes](backend/src/routes/eventWorkspaceRoutes.js#L162)

## Submit attendance from the forms server

Send POST /api/event-workspace/{eventId}/submissions/attendance with Content-Type: application/json and X-ZapRoll-Forms-Key. Use the event and session IDs from the published form definition. Send *either* student_number *or* email at the top level — never both (sending both returns 400).

*Pre-registered student.* Send the student number as a string to preserve leading zeros. ZapRoll matches it to a Student pre-registration on this session’s roster, ignoring case and spaces and normalizing dashes. Use a generic confirmation and direct unmatched students to the registration-email option or the check-in desk.

{
  "session_id": "bde8d1a2-b528-483b-9542-d15fabff3cd5",
  "student_number": "26-0042",
  "answers": {
    "participant_type": "Student (Check in with Student Number)",
    "attendance_confirmation": "I confirm that I am physically present at this session."
  }
}

*Registration email (Faculty / Alumni / Other, or Student fallback).* Send session_id and email matching the email address used during pre-registration (no OTP or email verification is required by ZapRoll). ZapRoll uses their saved role and details. At other events that allow first-time walk-ins (registrationRequired not set), also collect full_name, a role_id from the same event, and role-required metadata.

{
  "session_id": "bde8d1a2-b528-483b-9542-d15fabff3cd5",
  "email": "participant@example.org",
  "answers": {
    "participant_type": "Faculty / Alumni / Other (Check in with Registration Email)",
    "attendance_confirmation": "I confirm that I am physically present at this session."
  }
}

Either path can include an answers object keyed by question ID. Omit it when there are no answers to save. Show success for 201 and 200 using data.checkin_id and data.checked_in_at if the page needs a receipt. A 200 reuses the existing check-in and its original answers. Keep student numbers out of URLs and request logs, and limit repeated attempts at the forms server for the staffed student-number check-in flow.

| POST result | Web page behavior |
| --- | --- |
| 400 | Ask the participant to correct the invalid or missing fields. |
| 404 | For an unmatched student number, show the event desk or verified-email option. A session missing from the specified event also returns 404. |
| 409 | Show the applicable reason from message, such as walk-ins opening later or role capacity being full. |
| 410 | Show that check-in is closed. Handle this even if the page loaded successfully earlier. |
| 401 or 503 | Show a temporary error and check the integration key and backend configuration. |

ZapRoll evaluates admission when it processes the submission. In *Settings → Check-in → Attendance sessions*, the admin switch can force a published session open or closed. *Use schedule* restores the window from checkin_opens_at through, but excluding, ends_at. Opening attendance manually still leaves the separate walk-in time and capacity rules in effect. [Attendance rules and override](supabase/migrations/20261127131148_session_attendance_switch.sql)

## Set up a test session

1. Use a test ZapRoll backend with the attendance-template, student-number, and attendance-switch migrations applied. Create a scheduled test event with a session and the roles you want to test. Save its template under *Settings → Check-in → Attendance Form Builder* and confirm its generated attendance URL. Publish the test event and open attendance for the session.
2. Scan the QR on a phone. Confirm the event, session, and question text match ZapRoll. Edit a question label in ZapRoll and refresh the same URL to verify the update. If you built a session list, verify a newly added session appears on refresh and is grouped by the event’s time zone.
3. Submit with a test Student pre-registration number. Retry and verify 201 followed by 200 with the same check-in ID and one attendance record. Try an unmatched number, verified email for an existing registrant, and a first-time walk-in before and after walkinsOpenAt.
4. Close attendance while a participant page is open. Verify a fresh load and a stale submission both show the closed state. Restore *Use schedule* and verify the session follows its saved times.

The summit’s event UUID and session UUIDs are in the [CCS Summit registration field mapping](ccs-summit-registration-mapping.md#saved-summit-draft). ZapRoll stores the schedule and template in event_schedule, venue names in event_venues, and check-ins and their answers in event_checkins. [Scheduled event schema](supabase/migrations/20261122064540_multi_event_workspace.sql) · [Attendance template schema](supabase/migrations/20261122152521_session_attendance_templates.sql)