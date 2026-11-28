import { Router } from 'express';
import {
  confirmEmailVerification,
  getEventWorkspaceConfig,
  getEventWorkspaceRoleForm,
  requestEmailVerification,
  submitAttendanceCheckIn,
  submitPreRegistration,
} from '../controllers/eventWorkspaceController.js';

const router = Router();

router.get('/:eventId/config', getEventWorkspaceConfig);
router.get('/forms/:roleId', getEventWorkspaceRoleForm);
router.post('/:eventId/email-verification/request', requestEmailVerification);
router.post('/:eventId/email-verification/verify', confirmEmailVerification);
router.post('/:eventId/submissions/pre-registration', submitPreRegistration);
router.post('/:eventId/submissions/attendance', submitAttendanceCheckIn);

export default router;
