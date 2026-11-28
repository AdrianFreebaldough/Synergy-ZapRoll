# Dynamic registration mobile-to-web contract

The mobile app owns registration form authoring. The web client consumes the published configuration and posts values using the stable field `id`s. The current database schema is intentionally unmapped.

## JSON payload

Store this object as the value of `<CONFIG_FIELDS_JSON>` in a row in `<REGISTRATION_CONFIG_TABLE>`:

```json
{
  "schemaVersion": 1,
  "id": "mobile-generated-config-id",
  "title": "Event registration",
  "status": "active",
  "context": {
    "eventRef": "<EVENT_REF>",
    "category": "student",
    "tokenRef": "<TOKEN_REF>",
    "quotaOrSessionRef": "<QUOTA_OR_SESSION_REF>",
    "sessionRef": "<SESSION_REF>"
  },
  "modes": ["pre-registration", "walk-in"],
  "availability": {
    "opensAt": "2026-06-01T09:00:00+08:00",
    "closesAt": "2026-06-30T23:59:59+08:00",
    "timezone": "Asia/Singapore"
  },
  "capacity": {
    "limit": 250,
    "countsTowardQuota": true,
    "quotaOrSessionRef": "<QUOTA_OR_SESSION_REF>"
  },
  "behavior": {
    "walkInCheckIn": true,
    "roleMerging": true
  },
  "fields": [
    {
      "id": "full_name",
      "mapsTo": "name",
      "label": "Full name",
      "type": "text",
      "required": true,
      "placeholder": "Enter your name",
      "validation": { "minLength": 2, "maxLength": 120 }
    },
    {
      "id": "email",
      "label": "Email address",
      "type": "email",
      "required": true
    },
    {
      "id": "participation_mode",
      "label": "Participation mode",
      "type": "select",
      "required": true,
      "options": [
        { "value": "attendee", "label": "Attendee" },
        { "value": "presenter", "label": "Presenter" }
      ]
    }
  ],
  "confirmation": {
    "title": "Registration confirmed",
    "message": "Your registration has been recorded."
  }
}
```

### Field contract

- `id` is unique within the config and is the payload key; keep it stable across edits.
- `mapsTo` is an optional compatibility mapping to the current registration pipeline (for example `name`, `email`, `studentId`, `firstName`, `lastName`, `studentRole`, or `section`). Unknown custom values are retained in registration metadata by the existing pipeline.
- Supported `type` values: `text`, `email`, `tel`, `number`, `textarea`, `select`, `radio`, `checkbox`, and `date`.
- `options` is used by `select`, `radio`, and `checkbox`; each item can be a string or `{ "value", "label" }`.
- `validation` supports `minLength`, `maxLength`, `min`, `max`, `pattern`, and `message`. `required` and allowed options are checked by both client and backend.
- `visibility` can conditionally show a field, for example `[{ "fieldId": "student_role", "operator": "equals", "value": "presenter" }]`. Multiple conditions are combined with AND. Supported operators are `equals`, `notEquals`, and `contains`.
- `modes` selects `pre-registration` and/or `walk-in`. Availability timestamps must be ISO-8601 with an explicit offset.
- `behavior.walkInCheckIn` controls whether walk-in submissions require and create attendance from an open session. `behavior.roleMerging` controls the existing pre-registration-to-walk-in role merge behavior. When omitted, the existing backend behavior is retained.
- `context.eventRef` can target an existing event. `context.sessionRef` selects an existing open walk-in session. `capacity.quotaOrSessionRef` links an existing quota when `countsTowardQuota` is true.
- Capacity limits should resolve through the quota reference in v1. A standalone config capacity limit needs a finalized source of truth and atomic capacity reservation before it can safely prevent concurrent overbooking.

The web submits `POST /api/register/:category` with the configured field ids plus `registrationConfigId`, `quotaId` when present, and `isWalkIn`. It still uses the existing registration upsert, duplicate/role merge, walk-in attendance, and notification pipeline.

## Placeholder database mapping checklist

Finalize and map these names before enabling database-backed config reads:

- `<REGISTRATION_CONFIG_TABLE>`: config identity, event/context reference, category, active/published state, optional token reference, and the `<CONFIG_FIELDS_JSON>` document.
- `<REGISTRATION_SUBMISSIONS_TABLE>`: optional dedicated submission storage if submissions should move out of the existing registrations store. The current implementation intentionally continues using the existing registrations pipeline.
- `<CONFIG_FIELDS_JSON>`: JSON/JSONB document matching the contract above, including versioning.
- `<CONFIG_ID_COLUMN>`, `<CONFIG_ACTIVE_COLUMN>`, optional `<CONFIG_TOKEN_REF_COLUMN>`, and optional `<CONFIG_CATEGORY_COLUMN>` for the backend adapter.
- `<QUOTA_OR_SESSION_REF>`: stable foreign reference and its semantics (capacity count, walk-in session selection, and attendance trigger).
- Define uniqueness/idempotency rules for config identity, duplicate participants, and submissions; permissions/RLS for mobile authoring and public active-config reads; and whether config publication creates immutable versions.

Backend environment adapter names are `REGISTRATION_CONFIG_TABLE`, `REGISTRATION_CONFIG_JSON_COLUMN`, `REGISTRATION_CONFIG_ID_COLUMN`, `REGISTRATION_CONFIG_ACTIVE_COLUMN`, and optional `REGISTRATION_CONFIG_TOKEN_COLUMN` / `REGISTRATION_CONFIG_CATEGORY_COLUMN`. No placeholder table or column name is sent to Supabase until these variables are configured.

## Current rollout boundary

The same config-driven renderer serves the protected `/register/:token` router and the existing registration page entry points. Those pages only supply category and mode context. Missing/unmapped configs produce an unavailable-form state; registration does not silently switch to hardcoded question sets. Existing backend duplicate handling, data merging, quota enforcement, confirmation email, and configured walk-in attendance continue in the submission pipeline. The separate `AppRoutes` tree exists in the project but `main.tsx` currently mounts `App.tsx`, so the protected token router is the active entry point.

## Public pre-registration flow

The CCS Summit public flow now uses the event-level `/forms/:eventId?type=pre-registration` route and the ZapRoll Event Workspace proxy. The older token/config flow remains for the existing secure registration and walk-in entry points; attendance and evaluation continue to use their existing routes. The old config mock switch and fixture have been removed. See `docs/zaproll-public-preregistration.md` for local configuration and verification steps.
