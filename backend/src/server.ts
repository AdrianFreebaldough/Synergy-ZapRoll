import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import registrationRoutes from './routes/registrationRoutes.js';
import surveyRoutes from './routes/surveyRoutes.js';
import tokenRoutes from './routes/tokenRoutes.js';
import eventRoutes from './routes/eventRoutes.js';
import eventWorkspaceRoutes from './routes/eventWorkspaceRoutes.js';
import { checkZapRollHealth } from './controllers/eventWorkspaceController.js';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5002;
const allowedOrigins = new Set(
  (process.env.FRONTEND_ORIGINS || 'http://localhost:5173,http://127.0.0.1:5173,https://synergy-zaproll.vercel.app')
    .split(',').map(origin => origin.trim()).filter(Boolean)
);

// Middleware
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.has(origin)) return callback(null, true);
    return callback(new Error('Origin is not allowed by CORS'));
  },
  credentials: true,
}));
app.use(express.json());

// Routes
app.use('/api/register', registrationRoutes);
app.use('/api/surveys', surveyRoutes);
app.use('/api/tokens', tokenRoutes);
app.use('/api/events', eventRoutes);
app.use('/api/event-workspace', eventWorkspaceRoutes);

// Reachability check from the forms server to ZapRoll's workspace API.
app.get('/api/health', checkZapRollHealth);

// Health Check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

app.listen(PORT, () => {
  console.log(`🚀 Synergy Backend running on http://localhost:${PORT}`);
});
