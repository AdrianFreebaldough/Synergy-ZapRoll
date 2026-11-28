# ZapRoll External Webform Integration Guide

Use this guide to dynamically fetch, render, and submit **Pre-Registration**, **Attendance**, and **Evaluation/Feedback** forms stored in ZapRoll's database.

---

## 1. Environment & URL Structure

Configure these on your **webform server** (never expose the API key in browser/client JS):

- `ZAPROLL_API_URL` — Base URL of the ZapRoll backend (e.g. `https://your-zaproll-backend.vercel.app`)

### Public Form URL Pattern
Your web app routes `/forms/:formId` with a `type` query parameter:

| Form Type | URL Pattern | `:formId` Value |
| :--- | :--- | :--- |
| **Pre-Registration** | `/forms/{eventId}?type=pre-registration` | Event UUID (e.g. `dd191aad-6220-4683-96e0-c82e051acb9c`) |
| **Session Attendance** | The per-session `event_schedule.attendance_url` (currently `/forms/{sessionId}?type=attendance`) | Session UUID |
| **Session Feedback** | `/forms/{sessionId}?type=evaluation` | Session UUID |

---

## 2. Fetching the Pre-Registration Form Dynamically

### Option A — Single-Request Load (Recommended)
Call the config endpoint on page load (no API key needed):

```http
GET {ZAPROLL_API_URL}/api/event-workspace/{eventId}/config?form=pre-registration
```

**Response (`200 OK`):**
```json
{
  "data": {
    "event": {
      "id": "dd191aad-6220-4683-96e0-c82e051acb9c",
      "name": "CCS Summit 2026",
      "event_date": "2026-12-02",
      "timezone": "Asia/Manila",
      "lifecycle": "active",
      "pre_reg_open": true,
      "student_pre_registration_only": false
    },
    "roles": [
      { "id": "...", "name": "Student", "registration_capacity": 10000 },
      { "id": "...", "name": "CCS Faculty Member", "registration_capacity": 84 },
      { "id": "...", "name": "Alumni", "registration_capacity": 84 },
      { "id": "...", "name": "Other", "registration_capacity": 83 }
    ],
    "participantCategories": [
      { "value": "Information Technology Student", "label": "Information Technology Student", "roleId": "..." },
      { "value": "Information Systems Student", "label": "Information Systems Student", "roleId": "..." },
      { "value": "Computer Science Student", "label": "Computer Science Student", "roleId": "..." },
      { "value": "CCS Faculty Member", "label": "CCS Faculty Member", "roleId": "..." },
      { "value": "Alumni", "label": "Alumni", "roleId": "..." },
      { "value": "Other", "label": "Other", "roleId": "...", "hasOther": true }
    ],
    "sessionChoices": [
      { "id": "...", "label": "CCS Summit Opening morning...", "day": 1, "venue": "Auditorium" }
    ],
    "form": {
      "id": "...",
      "type": "pre-registration",
      "eventId": "dd191aad-6220-4683-96e0-c82e051acb9c",
      "roleId": "...",
      "eventName": "CCS Summit 2026",
      "title": "CCS Summit 2026 – Participant Registration",
      "pages": [
        {
          "id": "ccs_summit_pre_registration",
          "title": "CCS Summit 2026 – Participant Registration",
          "description": "Welcome to the College of Computer Studies Summit 2026!...",
          "questions": [
            { "id": "full_name", "type": "text", "subtype": "short", "label": "FULL NAME...", "required": true },
            { "id": "email", "type": "text", "subtype": "email", "label": "EMAIL ADDRESS", "required": true },
            { "id": "contact_number", "type": "text", "subtype": "short", "label": "Active contact number...", "required": false },
            { "id": "year_and_section", "type": "text", "subtype": "short", "label": "YEAR & SECTION...", "required": true },
            { "id": "student_number", "type": "text", "subtype": "short", "label": "STUDENT-NUMBER...", "required": true },
            { "id": "activity_concerns", "type": "text", "subtype": "long", "label": "Any concerns...", "required": false },
            { "id": "special_requirements", "type": "text", "subtype": "long", "label": "Any special requirements...", "required": false },
            { "id": "referral_source", "type": "choice", "label": "How did you hear...", "options": ["..."], "hasOther": true, "required": true },
            { "id": "privacy_acknowledgment", "type": "choice", "label": "Do you agree...", "options": ["I agree", "I do not agree"], "required": true }
          ]
        }
      ],
      "requiredFields": []
    }
  }
}
```

### Option B — Direct Form Endpoint
You can also fetch just the form definition using **either** the `eventId` or a `roleId`:

```http
GET {ZAPROLL_API_URL}/api/event-workspace/forms/{eventIdOrRoleId}?type=pre-registration
```

### Handling Closed / Unavailable States
- If `data.event.pre_reg_open === false` or HTTP **`410`**: show **"Pre-registration is closed at the moment."**
- If HTTP **`404`**: show **"Form not found."**

---

## 3. Rendering `pages` & `questions` Dynamically

Loop through `data.form.pages` in order, displaying `page.title` and `page.description` (preserve line breaks `\n`), then render each item in `page.questions`:

| `question.type` | `question.subtype` | How to Render |
| :--- | :--- | :--- |
| `text` | `short` | `<input type="text">` (keep as string so leading `0` in phone/student numbers survives) |
| `text` | `long` | `<textarea>` |
| `text` | `email` | `<input type="email">` |
| `text` | `number` | `<input type="text" inputMode="numeric">` (prefer text input to preserve leading zeroes) |
| `choice` | — | Radio buttons from `question.options`. If `question.hasOther === true`, add an **"Other"** radio option with a text input (`<question.id>_other`). |
| `privacy` | — | Radio/checkbox options from `question.options` (block submission if declined). |
| `header` | — | Display-only section heading / notice (`question.label`), no answer submitted. |
| `likert` | — | Matrix/rating grid using `question.statements` (rows) and `question.options` (columns). |

### Important Rendering Notes for CCS Summit
- If `data.participantCategories` is present, render **Participant Category** from `data.participantCategories` (the backend automatically omits duplicate `participant_category` and `day_1/2/3_session_id` questions from `data.form.pages` so they aren't shown twice).
- If `data.sessionChoices` is present, group by `day`: require 1 choice for **Day 1** and **Day 2**, and 1 optional choice for **Day 3**.
- If your webform already renders its own built-in **Full Name** and **Verified Email** fields, skip rendering `question.id === 'full_name'` and `question.id === 'email'` from `pages` so they aren't duplicated.

---

## 4. Submitting the Pre-Registration Form

The browser submits to the Synergy backend. That backend validates against the current ZapRoll configuration and saves the participant record in Supabase `public.event_participants` using its server-only service role key. Because `event_participants.email` and `full_name` are required, the mobile-managed template must include required email and name questions; the backend maps those dynamic answers to the participant columns without adding a hardcoded identity section or OTP flow. The `source` column is server-assigned from `EVENT_PARTICIPANT_SOURCE` (default `pre-reg`, matching existing values in `event_participants`); it is not a participant question:

```http
POST {VITE_API_URL}/event-workspace/{eventId}/submissions/pre-registration
Content-Type: application/json
```

**Request Body:**
```json
{
  "email": "juan.delacruz@gmail.com",
  "full_name": "Dela Cruz, Juan Santos",
  "role_id": "<selected roleId from participantCategories or roles>",
  "metadata": {
    "participant_category": "Information Technology Student",
    "participant_category_other": "",
    "contact_number": "09171234567",
    "year_and_section": "SBIT-4F",
    "student_number": "26-0042",
    "day_1_session_id": "<selected Day 1 session UUID>",
    "day_2_session_id": "<selected Day 2 session UUID>",
    "day_3_session_id": "<optional Day 3 session UUID>",
    "activity_concerns": "",
    "special_requirements": "",
    "referral_source": "Facebook or social media",
    "referral_source_other": "",
    "privacy_acknowledgment": "I agree"
  }
}
```

### Handling Submission Responses

| HTTP Status | Meaning | What to Show |
| :--- | :--- | :--- |
| **`201 Created`** | New registration saved | Show confirmation using the inserted participant ID (`data.registration_id`). |
| **`200 OK`** | Existing same-event, same-role, same-email registration updated | Show "You are already registered" with its `data.registration_id`. |
| **`400 Bad Request`** | Validation error | Display `error.message` from the API response. |
| **`409 Conflict`** | Role or selected session is full | Display `error.message` from the API response. |
| **`410 Gone`** | Registration closed or event archived | Display **"Pre-registration is closed at the moment."** |

---

## 5. Attendance & Evaluation Forms (Same Renderer!)

The exact same `pages` / `questions` renderer works for Attendance and Evaluation forms:

- **Fetch Attendance Form:** `GET /api/event-workspace/forms/{sessionId}?type=attendance` (Synergy validates the saved `event_schedule.attendance_url` and reads `attendance_template` from that session row; it does not show an event-wide session picker.)  
  **Submit:** `POST /api/event-workspace/{eventId}/submissions/attendance` (`{ session_id, email, answers }` or `{ session_id, student_number, answers }`)
- **Fetch Evaluation Form:** `GET /api/event-workspace/forms/{sessionId}?type=evaluation`  
  **Submit:** `POST /api/event-workspace/{eventId}/submissions/feedback` (`{ session_id, email, answers }`)
