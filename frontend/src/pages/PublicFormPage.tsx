import React from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import PublicAttendancePage from './PublicAttendancePage';
import PublicPreRegistrationPage from './PublicPreRegistrationPage';
import PublicWalkInPage from './PublicWalkInPage';
import PublicStatusCard from '../components/ui/PublicStatusCard';

const PublicFormPage: React.FC = () => {
  const { checkinMode } = useParams<{ checkinMode?: string }>();
  const [searchParams] = useSearchParams();
  const requestedType = searchParams.get('type') || checkinMode || '';
  const type = requestedType.trim().toLowerCase().replace(/[_\s]/g, '-');
  if (['walk-in', 'walkin'].includes(type)) return <PublicWalkInPage />;
  if (['attendance', 'student-checkin'].includes(type)) return <PublicAttendancePage />;
  if (type === 'pre-registration') return <PublicPreRegistrationPage />;
  return <PublicStatusCard title="Form Type Unavailable" description="This link does not identify a supported public form. Verify that you opened the complete event link or contact the event organizers." tone="error" statusLabel="Invalid Link" />;
};

export default PublicFormPage;
