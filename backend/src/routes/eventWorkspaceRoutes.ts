import { Router } from 'express';
import {
  getEventWorkspaceConfig,
  checkEventParticipantDuplicate,
  getEventWorkspaceRoleForm,
  submitAttendanceCheckIn,
  submitPreRegistration,
  submitEvaluationFeedback,
} from '../controllers/eventWorkspaceController.js';
import { publicCheckInLimit, publicFeedbackLimit, publicLookupLimit, publicRegistrationLimit } from '../middleware/publicRateLimit.js';

const router = Router();

router.get('/:eventId/config', getEventWorkspaceConfig);
router.post('/:eventId/participants/check-duplicate', publicLookupLimit, checkEventParticipantDuplicate);
router.get('/forms/:roleId', getEventWorkspaceRoleForm);
router.post('/:eventId/submissions/pre-registration', publicRegistrationLimit, submitPreRegistration);
router.post('/:eventId/submissions/attendance', publicCheckInLimit, submitAttendanceCheckIn);
router.post('/:eventId/submissions/feedback', publicFeedbackLimit, submitEvaluationFeedback);

export default router;
