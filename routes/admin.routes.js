import express from 'express';
import { connectDB } from '../db/connectDB.js';
import { verifyToken, verifyAdmin } from '../middleware/auth.middleware.js';

const router = express.Router();

// Protect all admin routes with token and Admin role verification
router.use(verifyToken, verifyAdmin);

// Build last 6 month buckets (YYYY-MM) for chart alignment
function getRecentMonthBuckets(count = 6) {
  const buckets = [];
  const now = new Date();
  for (let i = count - 1; i >= 0; i -= 1) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const year = d.getFullYear();
    const monthNum = String(d.getMonth() + 1).padStart(2, '0');
    const key = `${year}-${monthNum}`;
    const label = d.toLocaleDateString('en-US', { month: 'short', year: '2-digit' });
    buckets.push({ key, label });
  }
  return buckets;
}

// Admin Dashboard Overview API (MongoDB Aggregation Pipelines)
router.get('/overview', async (req, res) => {
  try {
    const db = await connectDB();

    const [userAgg, productAgg, orderAgg, pendingSellerApplications] =
      await Promise.all([
        db
          .collection('user')
          .aggregate([
            {
              $facet: {
                roles: [
                  {
                    $group: {
                      _id: { $ifNull: ['$role', 'Buyer'] },
                      count: { $sum: 1 },
                    },
                  },
                ],
                monthly: [
                  { $match: { createdAt: { $type: 'date' } } },
                  {
                    $group: {
                      _id: {
                        $dateToString: { format: '%Y-%m', date: '$createdAt' },
                      },
                      count: { $sum: 1 },
                    },
                  },
                  { $sort: { _id: 1 } },
                ],
              },
            },
          ])
          .toArray(),
        db
          .collection('products')
          .aggregate([
            {
              $facet: {
                statuses: [
                  {
                    $group: {
                      _id: { $ifNull: ['$status', 'Pending'] },
                      count: { $sum: 1 },
                    },
                  },
                ],
                categories: [
                  {
                    $group: {
                      _id: { $ifNull: ['$category', 'Uncategorized'] },
                      count: { $sum: 1 },
                    },
                  },
                  { $sort: { count: -1, _id: 1 } },
                ],
              },
            },
          ])
          .toArray(),
        db
          .collection('orders')
          .aggregate([
            {
              $facet: {
                totals: [
                  {
                    $group: {
                      _id: null,
                      totalOrders: { $sum: 1 },
                      paidOrders: {
                        $sum: {
                          $cond: [{ $eq: ['$paymentStatus', 'Paid'] }, 1, 0],
                        },
                      },
                      verifiedGrossRevenue: {
                        $sum: {
                          $cond: [
                            { $eq: ['$paymentStatus', 'Paid'] },
                            { $ifNull: ['$finalAmount', 0] },
                            0,
                          ],
                        },
                      },
                    },
                  },
                ],
                monthlyPaid: [
                  { $match: { paymentStatus: 'Paid' } },
                  {
                    $group: {
                      _id: {
                        $dateToString: {
                          format: '%Y-%m',
                          date: { $ifNull: ['$paidAt', '$createdAt'] },
                        },
                      },
                      orders: { $sum: 1 },
                      revenue: { $sum: { $ifNull: ['$finalAmount', 0] } },
                    },
                  },
                  { $sort: { _id: 1 } },
                ],
                recentOrders: [
                  { $sort: { createdAt: -1 } },
                  { $limit: 5 },
                  {
                    $project: {
                      _id: 1,
                      orderCode: 1,
                      buyerName: 1,
                      finalAmount: 1,
                      paymentStatus: 1,
                      orderStatus: 1,
                      createdAt: 1,
                    },
                  },
                ],
              },
            },
          ])
          .toArray(),
        db
          .collection('sellerApplications')
          .countDocuments({ status: 'Pending' }),
      ]);

    // Parse user stats
    const uFacet = userAgg[0] || {};
    const roleCounts = { Buyer: 0, Seller: 0, Admin: 0 };
    let totalUsers = 0;
    for (const r of uFacet.roles || []) {
      if (r._id && roleCounts[r._id] !== undefined) {
        roleCounts[r._id] = r.count;
      }
      totalUsers += r.count;
    }

    // Parse product stats
    const pFacet = productAgg[0] || {};
    const prodStatusCounts = {
      Approved: 0,
      Pending: 0,
      Rejected: 0,
      Archived: 0,
    };
    let totalProducts = 0;
    for (const s of pFacet.statuses || []) {
      if (s._id && prodStatusCounts[s._id] !== undefined) {
        prodStatusCounts[s._id] = s.count;
      }
      totalProducts += s.count;
    }

    const categoryDistribution = (pFacet.categories || []).map((c) => ({
      category: c._id,
      count: c.count,
    }));

    // Parse order stats
    const oFacet = orderAgg[0] || {};
    const oTotals = oFacet.totals?.[0] || {};
    const verifiedGrossRevenue = Number(
      (oTotals.verifiedGrossRevenue || 0).toFixed(2)
    );

    const monthBuckets = getRecentMonthBuckets(6);
    const paidMonthMap = new Map(
      (oFacet.monthlyPaid || []).map((m) => [m._id, m])
    );
    const userMonthMap = new Map(
      (uFacet.monthly || []).map((m) => [m._id, m])
    );

    const monthlyRevenue = monthBuckets.map((b) => {
      const hit = paidMonthMap.get(b.key);
      return {
        ...b,
        orders: hit?.orders || 0,
        revenue: Number((hit?.revenue || 0).toFixed(2)),
      };
    });

    const monthlyRegistrations = monthBuckets.map((b) => {
      const hit = userMonthMap.get(b.key);
      return {
        ...b,
        users: hit?.count || 0,
      };
    });

    return res.status(200).json({
      success: true,
      data: {
        stats: {
          totalUsers,
          totalSellers: roleCounts.Seller,
          totalBuyers: roleCounts.Buyer,
          totalAdmins: roleCounts.Admin,
          totalProducts,
          approvedProducts: prodStatusCounts.Approved,
          pendingProducts: prodStatusCounts.Pending,
          rejectedProducts: prodStatusCounts.Rejected,
          pendingSellerApplications: pendingSellerApplications || 0,
          pendingApprovals:
            prodStatusCounts.Pending + (pendingSellerApplications || 0),
          totalOrders: oTotals.totalOrders || 0,
          paidOrders: oTotals.paidOrders || 0,
          verifiedGrossRevenue,
          platformCommission: Number((verifiedGrossRevenue * 0.1).toFixed(2)),
        },
        monthlyRevenue,
        monthlyRegistrations,
        categoryDistribution,
        recentOrders: oFacet.recentOrders || [],
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to load admin overview.',
      error: error.message,
    });
  }
});

export default router;
