import express from 'express';
import { verifyToken, verifySeller } from '../middleware/auth.middleware.js';

const router = express.Router();

// Protect all seller routes with token and Seller role verification
router.use(verifyToken, verifySeller);

// Placeholder for upcoming Seller Dashboard APIs
router.get('/status', (req, res) => {
  return res.status(200).json({
    success: true,
    message: 'Seller routes ready.',
  });
});

export default router;
