export interface EventWorkspaceRole {
  id: string;
  name: string;
  required_fields?: unknown;
  [key: string]: unknown;
}

export interface EventWorkspaceEvent {
  id: string;
  name?: string;
  pre_reg_open: boolean;
  [key: string]: unknown;
}

export interface EventWorkspaceConfigResponse {
  data: {
    event: EventWorkspaceEvent;
    roles: EventWorkspaceRole[];
    sessions?: EventWorkspaceSession[];
    participantCategories?: Array<{ value: string; label?: string; roleId: string; hasOther?: boolean }>;
    sessionChoices?: Array<{ id?: string; session_id?: string; value?: string; label?: string; day: number | string; venue?: string }>;
    form?: EventWorkspaceRoleFormResponse['data'];
    [key: string]: unknown;
  };
}

export interface EventWorkspaceSession {
  id: string;
  title?: string;
  attendance_url?: string | null;
  starts_at?: string | null;
  ends_at?: string | null;
  venue_id?: string | null;
  [key: string]: unknown;
}

export interface EventWorkspaceOption {
  id?: string;
  value?: string | number;
  label?: string;
  name?: string;
  session_id?: string;
}

export interface EventWorkspaceQuestion {
  id: string;
  label?: string;
  type: string;
  required?: boolean;
  subtype?: string;
  options?: Array<string | EventWorkspaceOption>;
  hasOther?: boolean;
  description?: string;
  header?: string;
  statements?: string[];
  likertScaleType?: string;
  [key: string]: unknown;
}

export interface EventWorkspacePage {
  id?: string;
  title?: string;
  description?: string;
  questions?: EventWorkspaceQuestion[];
  [key: string]: unknown;
}

export interface EventWorkspaceRoleFormResponse {
  data: {
    eventId: string;
    roleId: string;
    pages: EventWorkspacePage[];
    title?: string;
    description?: string;
    requiredFields: Array<string | { id?: string; field?: string; key?: string; name?: string }> | Record<string, boolean>;
    registration_template?: unknown;
    required_fields?: unknown;
    [key: string]: unknown;
  };
}

export interface PreRegistrationPayload {
  full_name?: string;
  email?: string;
  role_id: string;
  metadata: Record<string, unknown>;
}

export interface AttendanceQuestion {
  id: string;
  label?: string;
  type: string;
  required?: boolean;
  subtype?: string;
  description?: string;
  options?: Array<string | EventWorkspaceOption>;
  hasOther?: boolean;
  statements?: string[];
  likertScaleType?: string;
  [key: string]: unknown;
}

export interface AttendancePage {
  id?: string;
  title?: string;
  description?: string;
  questions?: AttendanceQuestion[];
}

export interface AttendanceFormResponse {
  data: {
    id?: string;
    type?: 'attendance' | string;
    eventId: string;
    sessionId: string;
    eventName?: string;
    eventTimezone?: string;
    sessionTitle?: string;
    startsAt?: string | null;
    endsAt?: string | null;
    venueName?: string;
    title?: string;
    description?: string;
    attendance_template?: unknown;
    identity?: Record<string, unknown>;
    requiredFields?: string[];
    pages: AttendancePage[];
    walkinsOpenAt?: string | null;
    [key: string]: unknown;
  };
}

export interface AttendanceSubmissionPayload {
  session_id: string;
  checkin_mode?: 'student-checkin' | 'walk-in';
  identity_mode?: 'student_number' | 'verified_email';
  student_number?: string;
  email?: string;
  full_name?: string;
  role_id?: string;
  metadata?: Record<string, unknown>;
  answers?: Record<string, unknown>;
}
