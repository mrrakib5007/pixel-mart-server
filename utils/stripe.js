import Stripe from 'stripe';
import { ObjectId } from 'mongodb';

let stripeInstance = null;

// Lazily initialize Stripe client from server env
export function getStripe() {
  if (stripeInstance) return stripeInstance;

  const secretKey = process.env.STRIPE_SECRET_KEY;
  if (!secretKey) {
    throw new Error('STRIPE_SECRET_KEY is not configured in server/.env');
  }

  stripeInstance = new Stripe(secretKey);
  return stripeInstance;
}

// Idempotently mark an order as Paid, record payment, and increment product sales
export async function fulfillStripeSession(db, session) {
  const orderId = session?.metadata?.orderId;
  if (!orderId || !ObjectId.isValid(orderId)) {
    throw new Error('Invalid order metadata on Stripe session.');
  }

  const ordersCol = db.collection('orders');
  const paymentsCol = db.collection('payments');
  const productsCol = db.collection('products');

  const existingOrder = await ordersCol.findOne({ _id: new ObjectId(orderId) });
  if (!existingOrder) {
    throw new Error('Order not found.');
  }

  const transactionId =
    typeof session.payment_intent === 'string'
      ? session.payment_intent
      : session.payment_intent?.id || session.id;

  // Skip side-effects if already marked Paid
  if (existingOrder.paymentStatus === 'Paid') {
    return existingOrder;
  }

  const now = new Date();
  await ordersCol.updateOne(
    { _id: existingOrder._id, paymentStatus: { $ne: 'Paid' } },
    {
      $set: {
        paymentStatus: 'Paid',
        orderStatus: 'Completed',
        transactionId,
        stripeSessionId: session.id,
        paidAt: now,
        updatedAt: now,
      },
    }
  );

  // Record payment audit entry
  await paymentsCol.updateOne(
    { orderId: existingOrder._id.toString() },
    {
      $setOnInsert: {
        orderId: existingOrder._id.toString(),
        orderCode: existingOrder.orderCode,
        buyerId: existingOrder.buyerId,
        buyerName: existingOrder.buyerName,
        buyerEmail: existingOrder.buyerEmail,
        transactionId,
        gateway: 'Stripe',
        amount: existingOrder.finalAmount,
        currency: 'USD',
        status: 'Paid',
        validatedAt: now,
        createdAt: now,
      },
    },
    { upsert: true }
  );

  // Increment totalSales for each purchased product
  for (const item of existingOrder.items || []) {
    if (ObjectId.isValid(item.productId)) {
      await productsCol.updateOne(
        { _id: new ObjectId(item.productId) },
        { $inc: { totalSales: 1 }, $set: { updatedAt: now } }
      );
    }
  }

  // Record coupon usage on Admin coupon and Buyer usedCoupons array
  if (existingOrder.couponCode) {
    const usersCol = db.collection('user');
    const buyerQuery = ObjectId.isValid(existingOrder.buyerId)
      ? { _id: new ObjectId(existingOrder.buyerId) }
      : { email: existingOrder.buyerEmail };

    await Promise.all([
      usersCol.updateOne(
        { role: 'Admin', 'coupons.code': existingOrder.couponCode },
        { $inc: { 'coupons.$.usedCount': 1 }, $set: { 'coupons.$.updatedAt': now } }
      ),
      usersCol.updateOne(buyerQuery, {
        $addToSet: { usedCoupons: existingOrder.couponCode },
        $set: { updatedAt: now },
      }),
    ]);
  }

  return ordersCol.findOne({ _id: existingOrder._id });
}
