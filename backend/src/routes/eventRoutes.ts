import { Router } from 'express';
import { getEventEvaluationTemplate, verifyEventEvaluationEligibility, submitEventEvaluationResponse, legacyEvaluationUnavailable } from '../controllers/evaluationWorkspaceController.js';

const router = Router();

/**
 * Evaluation Routes (Smart Lookup)
 */
router.get('/evaluation/template', legacyEvaluationUnavailable);
router.post('/evaluation/verify', legacyEvaluationUnavailable);
router.post('/evaluation/submit', legacyEvaluationUnavailable);

/**
 * Legacy/Direct Routes (Keep for compatibility)
 */
router.get('/:eventId/evaluation-template', getEventEvaluationTemplate);
router.post('/:eventId/verify-attendance', verifyEventEvaluationEligibility);
router.post('/:eventId/evaluation-response', submitEventEvaluationResponse);

export default router;
