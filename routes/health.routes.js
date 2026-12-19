import express from 'express';
import { pingDB } from '../db/connectDB.js';

const router = express.Router();

// Health check api
router.get('/', async (req, res) => {
  const dbStatus = await pingDB();

  return res.status(200).json({
    success: true,
    message: 'Server is healthy',    
  });
});

export default router;
