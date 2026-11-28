import React, { useState, useEffect } from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate, useParams } from 'react-router-dom';
import MainLayout from './layouts/MainLayout';
import SurveyPage from './pages/SurveyPage';
import EvaluationPage from './pages/EvaluationPage';
import NotFound from './pages/NotFound';
import InvalidLink from './pages/error/InvalidLink';
import { verifyRouteToken } from './services/tokenService';
import DynamicRegistrationForm from './components/forms/DynamicRegistrationForm';
import PublicFormPage from './pages/PublicFormPage';
import EventFormRoute from './pages/EventFormRoute';
import PublicAttendancePage from './pages/PublicAttendancePage';

/**
 * Thin route adapter: token subtype supplies category and mode to the shared config renderer.
 */
export const RegistrationRouter: React.FC<{ subType?: string }> = ({ subType }) => {
  const { token } = useParams<{ token: string }>();
  const route = (() => {
    switch (subType) {
      case 'STUDENT': return { category: 'student', walkIn: false };
      case 'STUDENT_WALK_IN': return { category: 'student', walkIn: true };
      case 'EMPLOYEE': return { category: 'employee', walkIn: false };
      case 'EMPLOYEE_WALK_IN': return { category: 'employee', walkIn: true };
      case 'GUEST': return { category: 'guest', walkIn: false };
      case 'GUEST_WALK_IN': return { category: 'guest', walkIn: true };
      case 'PARTICIPANT': return { category: 'participant', walkIn: false };
      default: return null;
    }
  })();

  if (!route) return <Navigate to="/invalid-link" replace />;
  return <DynamicRegistrationForm key={`${token}:${route.category}:${route.walkIn}`} category={route.category} title={`${route.category} registration`} isWalkIn={route.walkIn} accessToken={token} />;
};

interface TokenGuardProps {
  children: React.ReactElement;
  requiredType: 'REGISTRATION' | 'SURVEY';
}

const TokenGuard: React.FC<TokenGuardProps> = ({ children, requiredType }) => {
  const { token } = useParams<{ token: string }>();
  const [status, setStatus] = useState<'loading' | 'valid' | 'invalid'>('loading');
  const [subType, setSubType] = useState<string | null>(null);

  useEffect(() => {
    const checkToken = async () => {
      if (!token) {
        setStatus('invalid');
        return;
      }

      const result = await verifyRouteToken(token);

      if (result.valid && result.type === requiredType) {
        setSubType(result.subType);
        setStatus('valid');
      } else {
        setStatus('invalid');
      }
    };

    checkToken();
  }, [token, requiredType]);

  if (status === 'loading') {
    return (
      <div className="min-h-[80vh] flex flex-col items-center justify-center">
        <div className="relative w-16 h-16">
          <div className="absolute inset-0 border-4 border-app-primary/20 rounded-full"></div>
          <div className="absolute inset-0 border-4 border-app-primary border-t-transparent rounded-full animate-spin"></div>
        </div>
      </div>
    );
  }

  if (status === 'invalid') return <Navigate to="/invalid-link" replace />;

  return React.cloneElement(children, { subType });
};

function App() {
  return (
    <Router>
      <MainLayout>
        <Routes>
          <Route path="/" element={<Navigate to="/invalid-link" replace />} />

          <Route path="/forms/:eventId" element={<EventFormRoute />} />
          <Route path="/forms/:eventId/attendance/:sessionId" element={<PublicAttendancePage />} />
          <Route path="/forms/:eventId/:checkinMode" element={<PublicFormPage />} />
          
          {/* Dynamic Protected Registration */}
          <Route path="/register/:token" element={
            <TokenGuard requiredType="REGISTRATION">
              <RegistrationRouter />
            </TokenGuard>
          } />

          {/* Protected Survey */}
          <Route path="/survey/:token" element={
            <TokenGuard requiredType="SURVEY">
              <SurveyPage />
            </TokenGuard>
          } />

          {/* Event Evaluation — accessed via QR code from mobile app */}
          <Route path="/evaluate/:token" element={<EvaluationPage />} />

          <Route path="/invalid-link" element={<InvalidLink />} />
          <Route path="/404" element={<NotFound />} />
          <Route path="*" element={<Navigate to="/404" replace />} />
        </Routes>
      </MainLayout>
    </Router>
  );
}

export default App;
