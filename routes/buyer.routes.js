import express from 'express';
import { connectDB } from '../db/connectDB.js';
import { verifyToken, verifyBuyer } from '../middleware/auth.middleware.js';

const router = express.Router();

// Protect all buyer routes with token and Buyer role verification
router.use(verifyToken, verifyBuyer);

// Buyer Dashboard Overview API (MongoDB Aggregation)
router.get('/overview', async (req, res) => {
  try {
    const db = await connectDB();
    const buyerId = req.user.id;

    const [orderStats, totalReviews] = await Promise.all([
      db
        .collection('orders')
        .aggregate([
          { $match: { buyerId, paymentStatus: 'Paid' } },
          {
            $facet: {
              summary: [
                {
                  $group: {
                    _id: null,
                    totalPurchases: { $sum: 1 },
                    totalAmountSpent: { $sum: '$finalAmount' },
                    allProductIds: { $push: '$items.productId' },
                  },
                },
              ],
              recentPurchases: [
                { $sort: { createdAt: -1 } },
                { $limit: 5 },
                {
                  $project: {
                    orderCode: 1,
                    finalAmount: 1,
                    paymentStatus: 1,
                    orderStatus: 1,
                    createdAt: 1,
                    items: 1,
                  },
                },
              ],
              recentDownloads: [
                { $sort: { paidAt: -1, createdAt: -1 } },
                { $unwind: '$items' },
                { $limit: 5 },
                {
                  $project: {
                    _id: 0,
                    orderCode: '$orderCode',
                    purchasedAt: { $ifNull: ['$paidAt', '$createdAt'] },
                    productId: '$items.productId',
                    slug: '$items.slug',
                    name: '$items.name',
                    category: '$items.category',
                    thumbnail: '$items.thumbnail',
                    fileType: '$items.fileType',
                    fileSize: '$items.fileSize',
                  },
                },
              ],
            },
          },
        ])
        .toArray(),
      db.collection('reviews').countDocuments({ buyerId }),
    ]);

    const facet = orderStats[0] || {};
    const summary = facet.summary?.[0] || {
      totalPurchases: 0,
      totalAmountSpent: 0,
      allProductIds: [],
    };

    // Count unique downloadable products across all paid orders
    const uniqueProductIds = new Set(
      (summary.allProductIds || []).flat().filter(Boolean)
    );

    return res.status(200).json({
      success: true,
      data: {
        stats: {
          totalPurchases: summary.totalPurchases || 0,
          totalAmountSpent: Number((summary.totalAmountSpent || 0).toFixed(2)),
          downloadableProducts: uniqueProductIds.size,
          totalReviews: totalReviews || 0,
        },
        recentPurchases: facet.recentPurchases || [],
        recentDownloads: facet.recentDownloads || [],
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to load buyer dashboard overview.',
      error: error.message,
    });
  }
});

export default router;
