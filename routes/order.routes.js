import express from 'express';
import { ObjectId } from 'mongodb';
import { connectDB } from '../db/connectDB.js';
import { verifyToken, verifyBuyer } from '../middleware/auth.middleware.js';
import { getStripe } from '../utils/stripe.js';

const router = express.Router();

// Resolve safe client origin for Stripe redirect URLs
function getSafeClientOrigin(requestedOrigin) {
  const allowed = [
    'http://localhost:3000',
    'https://pixelmart-pro.vercel.app',
    ...(process.env.CLIENT_URL
      ? process.env.CLIENT_URL.split(',').map((u) => u.trim()).filter(Boolean)
      : []),
  ];

  if (requestedOrigin && allowed.includes(requestedOrigin)) {
    return requestedOrigin;
  }
  return allowed[0];
}

// Create pending order and Stripe Checkout Session
router.post('/checkout', verifyToken, verifyBuyer, async (req, res) => {
  try {
    const { productIds, clientOrigin } = req.body || {};

    if (!Array.isArray(productIds) || productIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Your cart is empty.',
      });
    }

    const uniqueIds = Array.from(
      new Set(productIds.map((id) => String(id).trim()).filter(Boolean))
    ).slice(0, 20);

    const objectIds = [];
    const slugs = [];
    for (const id of uniqueIds) {
      if (ObjectId.isValid(id)) {
        objectIds.push(new ObjectId(id));
      } else {
        slugs.push(id);
      }
    }

    const db = await connectDB();
    const products = await db
      .collection('products')
      .find({
        status: 'Approved',
        $or: [
          ...(objectIds.length > 0 ? [{ _id: { $in: objectIds } }] : []),
          ...(slugs.length > 0 ? [{ slug: { $in: slugs } }] : []),
        ],
      })
      .toArray();

    if (products.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'No valid approved products found for checkout.',
      });
    }

    // Prevent sellers from purchasing their own products
    const ownProduct = products.find((p) => p.sellerId === req.user.id);
    if (ownProduct) {
      return res.status(400).json({
        success: false,
        message: `You cannot purchase your own product: ${ownProduct.name}`,
      });
    }

    let subtotal = 0;
    let finalAmount = 0;

    const orderItems = products.map((product) => {
      const regularPrice = Number(product.price) || 0;
      const hasDiscount =
        typeof product.discountPrice === 'number' &&
        product.discountPrice > 0 &&
        product.discountPrice < regularPrice;
      const unitPrice = hasDiscount ? product.discountPrice : regularPrice;

      subtotal += regularPrice;
      finalAmount += unitPrice;

      return {
        productId: product._id.toString(),
        slug: product.slug,
        name: product.name,
        category: product.category,
        thumbnail: product.thumbnail,
        fileType: product.fileType,
        fileSize: product.fileSize,
        sellerId: product.sellerId,
        sellerName: product.sellerName,
        regularPrice,
        paidPrice: unitPrice,
      };
    });

    const discountAmount = Math.max(0, Number((subtotal - finalAmount).toFixed(2)));
    subtotal = Number(subtotal.toFixed(2));
    finalAmount = Number(finalAmount.toFixed(2));

    const now = new Date();
    const orderCode = `PM-${Date.now().toString(36).toUpperCase()}`;

    const orderDoc = {
      orderCode,
      buyerId: req.user.id,
      buyerName: req.user.name,
      buyerEmail: req.user.email,
      items: orderItems,
      subtotal,
      discountAmount,
      finalAmount,
      paymentGateway: 'Stripe',
      paymentStatus: 'Pending',
      orderStatus: 'Pending',
      createdAt: now,
      updatedAt: now,
    };

    const insertRes = await db.collection('orders').insertOne(orderDoc);
    const orderId = insertRes.insertedId.toString();

    const origin = getSafeClientOrigin(clientOrigin);
    const stripe = getStripe();

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      customer_email: req.user.email,
      line_items: orderItems.map((item) => ({
        price_data: {
          currency: 'usd',
          product_data: {
            name: item.name,
            description: `${item.category} (${item.fileType})`,
            ...(item.thumbnail?.startsWith('https://')
              ? { images: [item.thumbnail] }
              : {}),
          },
          unit_amount: Math.round(item.paidPrice * 100),
        },
        quantity: 1,
      })),
      metadata: {
        orderId,
        orderCode,
        buyerId: req.user.id,
      },
      success_url: `${origin}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/payment/cancelled?order_id=${orderId}`,
    });

    await db.collection('orders').updateOne(
      { _id: insertRes.insertedId },
      { $set: { stripeSessionId: session.id, updatedAt: new Date() } }
    );

    return res.status(200).json({
      success: true,
      message: 'Checkout session created.',
      data: {
        url: session.url,
        sessionId: session.id,
        orderId,
        orderCode,
        subtotal,
        discountAmount,
        finalAmount,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to initiate checkout.',
      error: error.message,
    });
  }
});

// Fetch logged-in buyer's own orders
router.get('/my-orders', verifyToken, verifyBuyer, async (req, res) => {
  try {
    const db = await connectDB();
    const orders = await db
      .collection('orders')
      .find({ buyerId: req.user.id })
      .sort({ createdAt: -1 })
      .toArray();

    return res.status(200).json({
      success: true,
      data: orders,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch your orders.',
      error: error.message,
    });
  }
});

export default router;
