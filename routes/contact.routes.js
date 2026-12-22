import express from 'express';
import { connectDB } from '../db/connectDB.js';

const router = express.Router();
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Submit a public contact support message
router.post('/', async (req, res) => {
  try {
    const { name, email, subject, message } = req.body || {};

    const cleanName = typeof name === 'string' ? name.trim() : '';
    const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const cleanSubject = typeof subject === 'string' ? subject.trim() : '';
    const cleanMessage = typeof message === 'string' ? message.trim() : '';

    if (cleanName.length < 2 || cleanName.length > 120) {
      return res.status(400).json({
        success: false,
        message: 'Please enter a valid full name (2 to 120 characters).',
      });
    }

    if (!EMAIL_REGEX.test(cleanEmail) || cleanEmail.length > 180) {
      return res.status(400).json({
        success: false,
        message: 'Please enter a valid email address.',
      });
    }

    if (cleanSubject.length < 3 || cleanSubject.length > 200) {
      return res.status(400).json({
        success: false,
        message: 'Please enter a subject (3 to 200 characters).',
      });
    }

    if (cleanMessage.length < 10 || cleanMessage.length > 3000) {
      return res.status(400).json({
        success: false,
        message: 'Message must be between 10 and 3000 characters.',
      });
    }

    const db = await connectDB();
    const now = new Date();

    const doc = {
      name: cleanName,
      email: cleanEmail,
      subject: cleanSubject,
      message: cleanMessage,
      status: 'Unread',
      createdAt: now,
      updatedAt: now,
    };

    const result = await db.collection('contactMessages').insertOne(doc);

    return res.status(201).json({
      success: true,
      message: 'Message sent! Our support team will reply shortly.',
      data: {
        _id: result.insertedId.toString(),
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to send your message. Please try again.',
      error: error.message,
    });
  }
});

export default router;
