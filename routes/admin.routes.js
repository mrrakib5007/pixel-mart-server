import express from 'express';
import { verifyToken, verifyAdmin } from '../middleware/auth.middleware.js';

const router = express.Router();

// Protect all admin routes with token and Admin role verification
router.use(verifyToken, verifyAdmin);

// Placeholder for upcoming Admin Dashboard APIs
router.get('/status', (req, res) => {
  return res.status(200).json({
    success: true,
    message: 'Admin routes ready.',
  });
});

export default router;
