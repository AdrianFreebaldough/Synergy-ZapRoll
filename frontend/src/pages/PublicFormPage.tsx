import React from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import PublicAttendancePage from './PublicAttendancePage';
import PublicPreRegistrationPage from './PublicPreRegistrationPage';
import PublicWalkInPage from './PublicWalkInPage';

const PublicFormPage: React.FC = () => {
  const { checkinMode } = useParams<{ checkinMode?: string }>();
  const [searchParams] = useSearchParams();
  const type = searchParams.get('type');
  if (type === 'walk-in') return <PublicWalkInPage />;
  if (type === 'attendance' || type === 'student-checkin' || checkinMode) return <PublicAttendancePage />;
  if (type === 'pre-registration') return <PublicPreRegistrationPage />;
  return <div className="glass-card mx-auto max-w-3xl p-6" role="alert">This public form link is missing a supported form type.</div>;
};

export default PublicFormPage;
