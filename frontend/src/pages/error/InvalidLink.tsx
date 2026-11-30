import React from 'react';
import PublicStatusCard from '../../components/ui/PublicStatusCard';

/**
 * Professional error page shown when a token validation fails.
 */
const InvalidLink: React.FC = () => {

  return <PublicStatusCard title="This Link is Invalid" description="The link may be incomplete or expired. Open the official event link or contact the event organizers for assistance." tone="error" statusLabel="Access Unavailable" />;
};

export default InvalidLink;
