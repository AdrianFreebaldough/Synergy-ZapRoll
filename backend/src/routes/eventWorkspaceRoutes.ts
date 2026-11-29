import { Router } from 'express';
import {
  getEventWorkspaceConfig,
  checkEventParticipantDuplicate,
  getEventWorkspaceRoleForm,
  submitAttendanceCheckIn,
  submitPreRegistration,
  submitEvaluationFeedback,
} from '../controllers/eventWorkspaceController.js';

const router = Router();

router.get('/:eventId/config', getEventWorkspaceConfig);
router.get('/:eventId/participants/check-duplicate', checkEventParticipantDuplicate);
router.get('/forms/:roleId', getEventWorkspaceRoleForm);
router.post('/:eventId/submissions/pre-registration', submitPreRegistration);
router.post('/:eventId/submissions/attendance', submitAttendanceCheckIn);
router.post('/:eventId/submissions/feedback', submitEvaluationFeedback);

export default router;
