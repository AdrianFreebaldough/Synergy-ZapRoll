import React from 'react';
import { useSearchParams } from 'react-router-dom';
import EvaluationPage from './EvaluationPage';
import PublicFormPage from './PublicFormPage';
import PublicAttendancePage from './PublicAttendancePage';
import PublicWalkInPage from './PublicWalkInPage';

/** Dispatches the shared event URL by form type while leaving existing flows intact. */
const EventFormRoute: React.FC = () => {
  const [searchParams] = useSearchParams();
  const type = searchParams.get('type');
  if (type === 'evaluation') return <EvaluationPage />;
  if (type === 'walk-in') return <PublicWalkInPage />;
  if (type === 'attendance' || type === 'student-checkin') return <PublicAttendancePage />;
  return <PublicFormPage />;
};

export default EventFormRoute;
