import React from 'react';
import { useNavigate } from 'react-router-dom';
import PublicStatusCard from '../components/ui/PublicStatusCard';

const NotFound: React.FC = () => {
  const navigate = useNavigate();

  return (
    <PublicStatusCard title="Page Not Found" description="The page you are looking for is unavailable or may have moved. Check the link or return to the registration portal." tone="warning" statusLabel="Link Unavailable" actionLabel="Back to Portal" onAction={() => navigate('/register/student')} />
  );
};

export default NotFound;
