import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import registrationRoutes from './routes/registrationRoutes.js';
import eventRoutes from './routes/eventRoutes.js';
import eventWorkspaceRoutes from './routes/eventWorkspaceRoutes.js';
import { checkZapRollHealth } from './controllers/eventWorkspaceController.js';
import { publicReadLimit, publicSubmissionLimit } from './middleware/publicRateLimit.js';
dotenv.config();
const app = express();
const PORT = process.env.PORT || 5002;
app.set('trust proxy', 1);
app.disable('x-powered-by');
const allowedOrigins = new Set((process.env.FRONTEND_ORIGINS || 'http://localhost:5173,http://127.0.0.1:5173,https://synergy-zaproll.vercel.app')
    .split(',').map(origin => origin.trim()).filter(Boolean));
// Middleware
app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (process.env.NODE_ENV === 'production')
        res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
});
app.use(cors({
    origin(origin, callback) {
        if (!origin || allowedOrigins.has(origin))
            return callback(null, true);
        return callback(new Error('Origin is not allowed by CORS'));
    },
    credentials: true,
}));
app.use(express.json({ limit: '100kb' }));
// Routes
app.use('/api/register', publicReadLimit, publicSubmissionLimit, registrationRoutes);
app.use('/api/events', publicReadLimit, publicSubmissionLimit, eventRoutes);
app.use('/api/event-workspace', publicReadLimit, eventWorkspaceRoutes);
// Reachability check from the forms server to ZapRoll's workspace API.
app.get('/api/health', checkZapRollHealth);
// Health Check
app.get('/health', (req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
});
app.listen(PORT, () => {
    console.log(`🚀 Synergy Backend running on http://localhost:${PORT}`);
});
