import { Router } from 'express';
import { registerEntry, lookupRegistration } from '../controllers/registrationController.js';
import { getRegistrationConfig } from '../controllers/registrationConfigController.js';

const router = Router();

// Endpoint: GET /api/register/lookup
router.get('/lookup', lookupRegistration);
router.get('/config', getRegistrationConfig);

// Endpoint: POST /api/register/:category
router.post('/:category', registerEntry);

export default router;
