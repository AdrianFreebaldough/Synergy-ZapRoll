import axios from 'axios';

const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:5002/api';

export const fetchEvaluationTemplate = async (eventId: string, options: { sessionId?: string; session?: string } = {}) => {
  const response = await axios.get(`${API_URL}/events/${encodeURIComponent(eventId)}/evaluation-template`, { params: options });
  return response.data?.data ?? response.data;
};

/** Used only to exchange legacy token links for the new event-scoped URL. */
export const fetchLegacyEvaluationTemplate = async (session: 'am' | 'pm') => {
  const response = await axios.get(`${API_URL}/events/evaluation/template`, { params: { session } });
  return response.data;
};

export const verifyStudentAttendance = async (eventId: string, identity: {
  studentId: string;
  role: string;
  templateId: string;
  sessionId?: string;
  session?: string;
}) => {
  const response = await axios.post(`${API_URL}/events/${encodeURIComponent(eventId)}/verify-attendance`, {
    eventId,
    template_id: identity.templateId,
    session_id: identity.sessionId,
    session: identity.session,
    student_id: identity.studentId,
    role: identity.role,
  }, { withCredentials: true });
  return response.data;
};

export const submitEvaluationResponse = async (eventId: string, payload: {
  template_id: string;
  registration_id: string;
  session_id?: string;
  session?: string;
  role: string;
  responses: Record<string, any>;
}) => {
  const response = await axios.post(`${API_URL}/events/${encodeURIComponent(eventId)}/evaluation-response`, payload, { withCredentials: true });
  return { status: response.status, body: response.data };
};
