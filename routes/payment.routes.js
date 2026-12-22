import express from 'express';
import { connectDB } from '../db/connectDB.js';
import { verifyToken, verifyBuyer } from '../middleware/auth.middleware.js';
import { fulfillStripeSession, getStripe } from '../utils/stripe.js';

const router = express.Router();

// Verify Stripe Checkout Session and finalize order
router.post('/verify', verifyToken, verifyBuyer, async (req, res) => {
  try {
    const { sessionId } = req.body || {};
    if (!sessionId || typeof sessionId !== 'string') {
      return res.status(400).json({
        success: false,
        message: 'Stripe sessionId is required.',
      });
    }

    const stripe = getStripe();
    const session = await stripe.checkout.sessions.retrieve(sessionId);

    if (!session || session.metadata?.buyerId !== req.user.id) {
      return res.status(403).json({
        success: false,
        message: 'Forbidden: Payment session does not belong to this buyer.',
      });
    }

    if (session.payment_status !== 'paid') {
      return res.status(400).json({
        success: false,
        message: 'Payment has not been completed yet.',
      });
    }

    const db = await connectDB();
    const order = await fulfillStripeSession(db, session);

    return res.status(200).json({
      success: true,
      message: 'Payment verified successfully.',
      data: order,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to verify payment.',
      error: error.message,
    });
  }
});

// Stripe Webhook handler (mounted with express.raw in server/index.js)
export async function stripeWebhookHandler(req, res) {
  const sig = req.headers['stripe-signature'];
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!sig || !webhookSecret) {
    return res.status(400).send('Missing Stripe signature or webhook secret.');
  }

  try {
    const stripe = getStripe();
    const event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);

    if (event.type === 'checkout.session.completed') {
      const db = await connectDB();
      await fulfillStripeSession(db, event.data.object);
    }

    return res.status(200).json({ received: true });
  } catch (error) {
    return res.status(400).send(`Webhook Error: ${error.message}`);
  }
}

export default router;
