import express from 'express';
import { ObjectId } from 'mongodb';
import { connectDB } from '../db/connectDB.js';
import { verifyToken, verifyAdmin } from '../middleware/auth.middleware.js';

const router = express.Router();
const ALLOWED_ROLES = new Set(['Buyer', 'Seller', 'Admin']);
const ALLOWED_STATUSES = new Set(['Active', 'Blocked']);

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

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

// Admin User Management List API (search, role/status filter, pagination)
router.get('/users', async (req, res) => {
  try {
    const db = await connectDB();
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const roleFilter = typeof req.query.role === 'string' ? req.query.role.trim() : 'All';
    const statusFilter =
      typeof req.query.status === 'string' ? req.query.status.trim() : 'All';
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(25, Math.max(1, parseInt(req.query.limit, 10) || 10));

    const query = {};
    if (roleFilter && roleFilter !== 'All' && ALLOWED_ROLES.has(roleFilter)) {
      query.role = roleFilter;
    }
    if (statusFilter && statusFilter !== 'All' && ALLOWED_STATUSES.has(statusFilter)) {
      query.status = statusFilter;
    }
    if (search) {
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      query.$or = [
        { name: { $regex: escaped, $options: 'i' } },
        { email: { $regex: escaped, $options: 'i' } },
      ];
    }

    const [users, total, roleAgg] = await Promise.all([
      db
        .collection('user')
        .find(query, {
          projection: {
            name: 1,
            email: 1,
            image: 1,
            role: 1,
            status: 1,
            phone: 1,
            country: 1,
            bio: 1,
            storeName: 1,
            primaryCategory: 1,
            isVerifiedSeller: 1,
            createdAt: 1,
          },
        })
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray(),
      db.collection('user').countDocuments(query),
      db
        .collection('user')
        .aggregate([
          {
            $group: {
              _id: { $ifNull: ['$role', 'Buyer'] },
              count: { $sum: 1 },
            },
          },
        ])
        .toArray(),
    ]);

    const counts = { All: 0, Buyer: 0, Seller: 0, Admin: 0 };
    for (const row of roleAgg) {
      if (row._id && counts[row._id] !== undefined) {
        counts[row._id] = row.count;
      }
      counts.All += row.count;
    }

    return res.status(200).json({
      success: true,
      data: {
        users: users.map((u) => ({
          ...u,
          id: u._id.toString(),
          role: u.role || 'Buyer',
          status: u.status || 'Active',
        })),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        counts,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to load users.',
      error: error.message,
    });
  }
});

// Change user role (prevents demoting the last active Admin)
router.patch('/users/:id/role', async (req, res) => {
  try {
    const { id } = req.params;
    const { role } = req.body || {};

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid user ID.',
      });
    }

    if (!ALLOWED_ROLES.has(role)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid role. Allowed roles: Buyer, Seller, Admin.',
      });
    }

    const db = await connectDB();
    const targetId = new ObjectId(id);
    const targetUser = await db.collection('user').findOne({ _id: targetId });

    if (!targetUser) {
      return res.status(404).json({
        success: false,
        message: 'User not found.',
      });
    }

    const currentRole = targetUser.role || 'Buyer';
    const currentStatus = targetUser.status || 'Active';

    // Protect against demoting the only active Admin account
    if (currentRole === 'Admin' && role !== 'Admin' && currentStatus !== 'Blocked') {
      const activeAdmins = await db.collection('user').countDocuments({
        role: 'Admin',
        status: { $ne: 'Blocked' },
      });
      if (activeAdmins <= 1) {
        return res.status(400).json({
          success: false,
          message: 'Cannot demote the only active Admin account.',
        });
      }
    }

    const now = new Date();
    await db.collection('user').updateOne(
      { _id: targetId },
      {
        $set: {
          role,
          ...(role === 'Seller' ? { isVerifiedSeller: true } : {}),
          updatedAt: now,
        },
      }
    );

    return res.status(200).json({
      success: true,
      message: `User role updated to ${role}.`,
      data: { id, role },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to update user role.',
      error: error.message,
    });
  }
});

// Block or Unblock a user (prevents blocking self or the last active Admin)
router.patch('/users/:id/status', async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body || {};

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid user ID.',
      });
    }

    if (!ALLOWED_STATUSES.has(status)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid status. Allowed values: Active, Blocked.',
      });
    }

    if (id === req.user.id && status === 'Blocked') {
      return res.status(400).json({
        success: false,
        message: 'You cannot block your own Admin account.',
      });
    }

    const db = await connectDB();
    const targetId = new ObjectId(id);
    const targetUser = await db.collection('user').findOne({ _id: targetId });

    if (!targetUser) {
      return res.status(404).json({
        success: false,
        message: 'User not found.',
      });
    }

    // Protect against blocking the only active Admin account
    if (
      (targetUser.role || 'Buyer') === 'Admin' &&
      status === 'Blocked' &&
      (targetUser.status || 'Active') !== 'Blocked'
    ) {
      const activeAdmins = await db.collection('user').countDocuments({
        role: 'Admin',
        status: { $ne: 'Blocked' },
      });
      if (activeAdmins <= 1) {
        return res.status(400).json({
          success: false,
          message: 'Cannot block the only active Admin account.',
        });
      }
    }

    await db.collection('user').updateOne(
      { _id: targetId },
      { $set: { status, updatedAt: new Date() } }
    );

    return res.status(200).json({
      success: true,
      message:
        status === 'Blocked'
          ? 'User has been blocked from all platform activities.'
          : 'User account has been unblocked.',
      data: { id, status },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to update user status.',
      error: error.message,
    });
  }
});

// Admin Seller Applications List API
router.get('/seller-applications', async (req, res) => {
  try {
    const db = await connectDB();
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const statusFilter =
      typeof req.query.status === 'string' ? req.query.status.trim() : 'All';
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(25, Math.max(1, parseInt(req.query.limit, 10) || 10));

    const query = {};
    if (
      statusFilter &&
      statusFilter !== 'All' &&
      ['Pending', 'Approved', 'Rejected'].includes(statusFilter)
    ) {
      query.status = statusFilter;
    }
    if (search) {
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      query.$or = [
        { storeName: { $regex: escaped, $options: 'i' } },
        { applicantName: { $regex: escaped, $options: 'i' } },
        { applicantEmail: { $regex: escaped, $options: 'i' } },
      ];
    }

    const [applications, total, statusAgg] = await Promise.all([
      db
        .collection('sellerApplications')
        .find(query)
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray(),
      db.collection('sellerApplications').countDocuments(query),
      db
        .collection('sellerApplications')
        .aggregate([
          { $group: { _id: '$status', count: { $sum: 1 } } },
        ])
        .toArray(),
    ]);

    const counts = { All: 0, Pending: 0, Approved: 0, Rejected: 0 };
    for (const row of statusAgg) {
      if (row._id && counts[row._id] !== undefined) {
        counts[row._id] = row.count;
      }
      counts.All += row.count;
    }

    return res.status(200).json({
      success: true,
      data: {
        applications,
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        counts,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to load seller applications.',
      error: error.message,
    });
  }
});

// Approve or Reject a Seller Application
router.patch('/seller-applications/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { action, rejectionReason } = req.body || {};

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid application ID.',
      });
    }

    if (action !== 'Approve' && action !== 'Reject') {
      return res.status(400).json({
        success: false,
        message: 'Action must be Approve or Reject.',
      });
    }

    const trimmedReason =
      typeof rejectionReason === 'string' ? rejectionReason.trim() : '';
    if (action === 'Reject' && trimmedReason.length < 5) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a clear rejection reason (at least 5 characters).',
      });
    }

    const db = await connectDB();
    const appId = new ObjectId(id);
    const application = await db
      .collection('sellerApplications')
      .findOne({ _id: appId });

    if (!application) {
      return res.status(404).json({
        success: false,
        message: 'Seller application not found.',
      });
    }

    const now = new Date();
    const nextStatus = action === 'Approve' ? 'Approved' : 'Rejected';

    await db.collection('sellerApplications').updateOne(
      { _id: appId },
      {
        $set: {
          status: nextStatus,
          rejectionReason: action === 'Reject' ? trimmedReason : null,
          reviewedBy: req.user.id,
          reviewedAt: now,
          updatedAt: now,
        },
      }
    );

    // Automatically upgrade applicant role to Seller when approved
    if (action === 'Approve' && ObjectId.isValid(application.userId)) {
      const userObjId = new ObjectId(application.userId);
      const userDoc = await db.collection('user').findOne({ _id: userObjId });
      if (userDoc) {
        await db.collection('user').updateOne(
          { _id: userObjId },
          {
            $set: {
              role: userDoc.role === 'Admin' ? 'Admin' : 'Seller',
              storeName: application.storeName,
              primaryCategory: application.primaryCategory,
              bio: userDoc.bio || application.storeDescription,
              portfolioUrl:
                userDoc.portfolioUrl || application.portfolioUrl || '',
              phone: userDoc.phone || application.contactPhone || '',
              isVerifiedSeller: true,
              updatedAt: now,
            },
          }
        );
      }
    }

    return res.status(200).json({
      success: true,
      message:
        action === 'Approve'
          ? 'Seller application approved and user upgraded to Seller.'
          : 'Seller application rejected.',
      data: {
        id,
        status: nextStatus,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to process seller application.',
      error: error.message,
    });
  }
});

// Recalculate product rating and totalReviews after review moderation
async function syncProductRating(db, productId) {
  const stats = await db
    .collection('reviews')
    .aggregate([
      { $match: { productId } },
      {
        $group: {
          _id: '$productId',
          avgRating: { $avg: '$rating' },
          totalReviews: { $sum: 1 },
        },
      },
    ])
    .toArray();

  const avgRating = stats[0]?.avgRating
    ? Number(stats[0].avgRating.toFixed(1))
    : 0;
  const totalReviews = stats[0]?.totalReviews || 0;

  if (ObjectId.isValid(productId)) {
    await db.collection('products').updateOne(
      { _id: new ObjectId(productId) },
      { $set: { rating: avgRating, totalReviews, updatedAt: new Date() } }
    );
  }
}

// Admin Product Management List API (all statuses)
router.get('/products', async (req, res) => {
  try {
    const db = await connectDB();
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const statusFilter =
      typeof req.query.status === 'string' ? req.query.status.trim() : 'All';
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(25, Math.max(1, parseInt(req.query.limit, 10) || 10));

    const query = {};
    if (
      statusFilter &&
      statusFilter !== 'All' &&
      ['Pending', 'Approved', 'Rejected', 'Archived'].includes(statusFilter)
    ) {
      query.status = statusFilter;
    }
    if (search) {
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      query.$or = [
        { name: { $regex: escaped, $options: 'i' } },
        { sellerName: { $regex: escaped, $options: 'i' } },
        { category: { $regex: escaped, $options: 'i' } },
      ];
    }

    const [products, total, statusAgg] = await Promise.all([
      db
        .collection('products')
        .find(query)
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray(),
      db.collection('products').countDocuments(query),
      db
        .collection('products')
        .aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }])
        .toArray(),
    ]);

    const counts = { All: 0, Pending: 0, Approved: 0, Rejected: 0, Archived: 0 };
    for (const row of statusAgg) {
      if (row._id && counts[row._id] !== undefined) {
        counts[row._id] = row.count;
      }
      counts.All += row.count;
    }

    return res.status(200).json({
      success: true,
      data: {
        products,
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        counts,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to load products.',
      error: error.message,
    });
  }
});

// Admin Approve, Reject (requires reason), Archive, or Restore Product
router.patch('/products/:id/status', async (req, res) => {
  try {
    const { id } = req.params;
    const { action, rejectionReason } = req.body || {};

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid product ID.',
      });
    }

    if (!['Approve', 'Reject', 'Archive', 'Restore'].includes(action)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid action. Allowed: Approve, Reject, Archive, Restore.',
      });
    }

    const trimmedReason =
      typeof rejectionReason === 'string' ? rejectionReason.trim() : '';
    if (action === 'Reject' && trimmedReason.length < 5) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a clear rejection reason (at least 5 characters).',
      });
    }

    const db = await connectDB();
    const productId = new ObjectId(id);
    const existing = await db.collection('products').findOne({ _id: productId });

    if (!existing) {
      return res.status(404).json({
        success: false,
        message: 'Product not found.',
      });
    }

    const nextStatus =
      action === 'Approve' || action === 'Restore'
        ? 'Approved'
        : action === 'Reject'
        ? 'Rejected'
        : 'Archived';

    await db.collection('products').updateOne(
      { _id: productId },
      {
        $set: {
          status: nextStatus,
          rejectionReason: action === 'Reject' ? trimmedReason : null,
          moderatedBy: req.user.id,
          updatedAt: new Date(),
        },
      }
    );

    return res.status(200).json({
      success: true,
      message: `Product status updated to ${nextStatus}.`,
      data: { id, status: nextStatus },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to update product status.',
      error: error.message,
    });
  }
});

// Admin Delete Product
router.delete('/products/:id', async (req, res) => {
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid product ID.',
      });
    }

    const db = await connectDB();
    const result = await db
      .collection('products')
      .deleteOne({ _id: new ObjectId(id) });

    if (result.deletedCount === 0) {
      return res.status(404).json({
        success: false,
        message: 'Product not found.',
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Product deleted successfully.',
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to delete product.',
      error: error.message,
    });
  }
});

// Admin Order Management List API (read-only; never manually marks unpaid orders Paid)
router.get('/orders', async (req, res) => {
  try {
    const db = await connectDB();
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const statusFilter =
      typeof req.query.status === 'string' ? req.query.status.trim() : 'All';
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(25, Math.max(1, parseInt(req.query.limit, 10) || 10));

    const query = {};
    if (
      statusFilter &&
      statusFilter !== 'All' &&
      ['Paid', 'Pending', 'Failed', 'Cancelled'].includes(statusFilter)
    ) {
      query.paymentStatus = statusFilter;
    }
    if (search) {
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      query.$or = [
        { orderCode: { $regex: escaped, $options: 'i' } },
        { buyerEmail: { $regex: escaped, $options: 'i' } },
        { buyerName: { $regex: escaped, $options: 'i' } },
      ];
    }

    const [orders, total, statusAgg] = await Promise.all([
      db
        .collection('orders')
        .find(query)
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray(),
      db.collection('orders').countDocuments(query),
      db
        .collection('orders')
        .aggregate([{ $group: { _id: '$paymentStatus', count: { $sum: 1 } } }])
        .toArray(),
    ]);

    const counts = { All: 0, Paid: 0, Pending: 0, Failed: 0, Cancelled: 0 };
    for (const row of statusAgg) {
      if (row._id && counts[row._id] !== undefined) {
        counts[row._id] = row.count;
      }
      counts.All += row.count;
    }

    return res.status(200).json({
      success: true,
      data: {
        orders,
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        counts,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to load orders.',
      error: error.message,
    });
  }
});

// Admin Payment Management List API (safe gateway audit fields only)
router.get('/payments', async (req, res) => {
  try {
    const db = await connectDB();
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const statusFilter =
      typeof req.query.status === 'string' ? req.query.status.trim() : 'All';
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(25, Math.max(1, parseInt(req.query.limit, 10) || 10));

    const query = {};
    if (
      statusFilter &&
      statusFilter !== 'All' &&
      ['Paid', 'Pending', 'Failed', 'Cancelled'].includes(statusFilter)
    ) {
      query.status = statusFilter;
    }
    if (search) {
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      query.$or = [
        { transactionId: { $regex: escaped, $options: 'i' } },
        { orderCode: { $regex: escaped, $options: 'i' } },
        { buyerEmail: { $regex: escaped, $options: 'i' } },
      ];
    }

    const [payments, total, statusAgg] = await Promise.all([
      db
        .collection('payments')
        .find(query, {
          projection: {
            _id: 1,
            transactionId: 1,
            orderId: 1,
            orderCode: 1,
            buyerId: 1,
            buyerName: 1,
            buyerEmail: 1,
            gateway: 1,
            amount: 1,
            currency: 1,
            status: 1,
            gatewayStatus: 1,
            validatedAt: 1,
            createdAt: 1,
          },
        })
        .sort({ validatedAt: -1, createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray(),
      db.collection('payments').countDocuments(query),
      db
        .collection('payments')
        .aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }])
        .toArray(),
    ]);

    const counts = { All: 0, Paid: 0, Pending: 0, Failed: 0, Cancelled: 0 };
    for (const row of statusAgg) {
      if (row._id && counts[row._id] !== undefined) {
        counts[row._id] = row.count;
      }
      counts.All += row.count;
    }

    return res.status(200).json({
      success: true,
      data: {
        payments,
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        counts,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to load payment records.',
      error: error.message,
    });
  }
});

// Admin Review Management List API
router.get('/reviews', async (req, res) => {
  try {
    const db = await connectDB();
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const ratingFilter = parseInt(req.query.rating, 10);
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(25, Math.max(1, parseInt(req.query.limit, 10) || 10));

    const query = {};
    if (!Number.isNaN(ratingFilter) && ratingFilter >= 1 && ratingFilter <= 5) {
      query.rating = ratingFilter;
    }
    if (search) {
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      query.$or = [
        { reviewerName: { $regex: escaped, $options: 'i' } },
        { productName: { $regex: escaped, $options: 'i' } },
        { comment: { $regex: escaped, $options: 'i' } },
      ];
    }

    const [reviews, total] = await Promise.all([
      db
        .collection('reviews')
        .find(query)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray(),
      db.collection('reviews').countDocuments(query),
    ]);

    return res.status(200).json({
      success: true,
      data: {
        reviews,
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to load customer reviews.',
      error: error.message,
    });
  }
});

// Admin Remove Violating Review (requires moderation reason + recalculates rating)
router.delete('/reviews/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { moderationReason } = req.body || {};

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid review ID.',
      });
    }

    const trimmedReason =
      typeof moderationReason === 'string' ? moderationReason.trim() : '';
    if (trimmedReason.length < 5) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a moderation reason (at least 5 characters).',
      });
    }

    const db = await connectDB();
    const reviewId = new ObjectId(id);
    const existing = await db.collection('reviews').findOne({ _id: reviewId });

    if (!existing) {
      return res.status(404).json({
        success: false,
        message: 'Review not found.',
      });
    }

    await Promise.all([
      db.collection('reviews').deleteOne({ _id: reviewId }),
      db.collection('reviewModerationLogs').insertOne({
        reviewId: existing._id.toString(),
        productId: existing.productId,
        productName: existing.productName,
        reviewerName: existing.reviewerName,
        rating: existing.rating,
        comment: existing.comment,
        moderationReason: trimmedReason,
        moderatedBy: req.user.id,
        moderatedAt: new Date(),
      }),
    ]);

    await syncProductRating(db, existing.productId);

    return res.status(200).json({
      success: true,
      message: 'Review removed and moderation reason logged.',
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to remove review.',
      error: error.message,
    });
  }
});

// List contact support messages with status filter, search, and pagination
router.get('/messages', async (req, res) => {
  try {
    const db = await connectDB();
    const status = typeof req.query.status === 'string' ? req.query.status.trim() : 'All';
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const page = Math.max(1, Number.parseInt(String(req.query.page || '1'), 10) || 1);
    const limit = Math.min(50, Math.max(1, Number.parseInt(String(req.query.limit || '12'), 10) || 12));
    const skip = (page - 1) * limit;

    const filter = {};
    if (status === 'Unread' || status === 'Read' || status === 'Resolved') {
      filter.status = status;
    }
    if (search) {
      const escaped = escapeRegex(search);
      const regex = { $regex: escaped, $options: 'i' };
      filter.$or = [
        { name: regex },
        { email: regex },
        { subject: regex },
        { message: regex },
      ];
    }

    const collection = db.collection('contactMessages');
    const [messages, total, statusAgg] = await Promise.all([
      collection
        .find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .toArray(),
      collection.countDocuments(filter),
      collection
        .aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }])
        .toArray(),
    ]);

    const counts = { All: 0, Unread: 0, Read: 0, Resolved: 0 };
    for (const row of statusAgg) {
      if (row._id && counts[row._id] !== undefined) {
        counts[row._id] = row.count;
      }
      counts.All += row.count;
    }

    return res.status(200).json({
      success: true,
      data: {
        messages,
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        counts,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to load contact messages.',
      error: error.message,
    });
  }
});

// Update contact message status (Unread, Read, or Resolved)
router.patch('/messages/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body || {};

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid message ID.',
      });
    }

    if (status !== 'Unread' && status !== 'Read' && status !== 'Resolved') {
      return res.status(400).json({
        success: false,
        message: 'Status must be Unread, Read, or Resolved.',
      });
    }

    const db = await connectDB();
    const result = await db.collection('contactMessages').findOneAndUpdate(
      { _id: new ObjectId(id) },
      {
        $set: {
          status,
          updatedAt: new Date(),
          reviewedBy: req.user.id,
        },
      },
      { returnDocument: 'after' }
    );

    if (!result) {
      return res.status(404).json({
        success: false,
        message: 'Message not found.',
      });
    }

    return res.status(200).json({
      success: true,
      message: `Message marked as ${status}.`,
      data: result,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to update message status.',
      error: error.message,
    });
  }
});

// Delete a contact message
router.delete('/messages/:id', async (req, res) => {
  try {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid message ID.',
      });
    }

    const db = await connectDB();
    const result = await db
      .collection('contactMessages')
      .deleteOne({ _id: new ObjectId(id) });

    if (result.deletedCount === 0) {
      return res.status(404).json({
        success: false,
        message: 'Message not found.',
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Message deleted.',
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to delete message.',
      error: error.message,
    });
  }
});

// List all embedded platform coupons across Admin documents
router.get('/coupons', async (req, res) => {
  try {
    const db = await connectDB();
    const admins = await db
      .collection('user')
      .find({ role: 'Admin', coupons: { $exists: true, $ne: [] } })
      .project({ coupons: 1 })
      .toArray();

    const coupons = admins
      .flatMap((a) => (Array.isArray(a.coupons) ? a.coupons : []))
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    return res.status(200).json({
      success: true,
      data: coupons,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to load coupons.',
      error: error.message,
    });
  }
});

// Create a new coupon embedded on the Admin user document
router.post('/coupons', async (req, res) => {
  try {
    const {
      code,
      discountType,
      discountValue,
      minOrderAmount,
      maxDiscountAmount,
      usageLimit,
      expiresAt,
    } = req.body || {};

    const cleanCode =
      typeof code === 'string' ? code.trim().toUpperCase() : '';
    if (!/^[A-Z0-9_-]{3,24}$/.test(cleanCode)) {
      return res.status(400).json({
        success: false,
        message: 'Coupon code must be 3 to 24 alphanumeric characters.',
      });
    }

    if (discountType !== 'percent' && discountType !== 'fixed') {
      return res.status(400).json({
        success: false,
        message: 'Discount type must be percent or fixed.',
      });
    }

    const numericValue = Number(discountValue);
    if (
      !Number.isFinite(numericValue) ||
      numericValue <= 0 ||
      (discountType === 'percent' && numericValue > 90)
    ) {
      return res.status(400).json({
        success: false,
        message:
          discountType === 'percent'
            ? 'Percentage discount must be between 1 and 90.'
            : 'Fixed discount must be greater than 0.',
      });
    }

    const numericLimit = Number.parseInt(String(usageLimit || '0'), 10);
    if (!Number.isFinite(numericLimit) || numericLimit < 1) {
      return res.status(400).json({
        success: false,
        message: 'Usage limit must be at least 1.',
      });
    }

    const expiryDate = new Date(expiresAt);
    if (Number.isNaN(expiryDate.getTime()) || expiryDate <= new Date()) {
      return res.status(400).json({
        success: false,
        message: 'Expiry date must be a valid future date.',
      });
    }

    const db = await connectDB();
    const duplicate = await db.collection('user').findOne({
      role: 'Admin',
      'coupons.code': cleanCode,
    });
    if (duplicate) {
      return res.status(409).json({
        success: false,
        message: 'A coupon with this code already exists.',
      });
    }

    const now = new Date();
    const couponDoc = {
      _id: new ObjectId().toString(),
      code: cleanCode,
      discountType,
      discountValue: Number(numericValue.toFixed(2)),
      minOrderAmount: Math.max(0, Number(minOrderAmount) || 0),
      maxDiscountAmount:
        maxDiscountAmount !== undefined &&
        maxDiscountAmount !== null &&
        maxDiscountAmount !== ''
          ? Math.max(0, Number(maxDiscountAmount) || 0)
          : null,
      usageLimit: numericLimit,
      usedCount: 0,
      expiresAt: expiryDate,
      isActive: true,
      createdBy: req.user.id,
      createdAt: now,
      updatedAt: now,
    };

    const adminQuery = ObjectId.isValid(req.user.id)
      ? { _id: new ObjectId(req.user.id) }
      : { email: req.user.email };

    await db.collection('user').updateOne(adminQuery, {
      $push: { coupons: couponDoc },
    });

    return res.status(201).json({
      success: true,
      message: `Coupon ${cleanCode} created.`,
      data: couponDoc,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to create coupon.',
      error: error.message,
    });
  }
});

// Toggle coupon active status
router.patch('/coupons/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { isActive } = req.body || {};

    if (typeof isActive !== 'boolean') {
      return res.status(400).json({
        success: false,
        message: 'isActive boolean is required.',
      });
    }

    const db = await connectDB();
    const result = await db.collection('user').updateOne(
      { role: 'Admin', 'coupons._id': id },
      {
        $set: {
          'coupons.$.isActive': isActive,
          'coupons.$.updatedAt': new Date(),
        },
      }
    );

    if (result.matchedCount === 0) {
      return res.status(404).json({
        success: false,
        message: 'Coupon not found.',
      });
    }

    return res.status(200).json({
      success: true,
      message: `Coupon ${isActive ? 'activated' : 'paused'}.`,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to update coupon.',
      error: error.message,
    });
  }
});

// Delete a coupon
router.delete('/coupons/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const db = await connectDB();
    const result = await db.collection('user').updateOne(
      { role: 'Admin', 'coupons._id': id },
      { $pull: { coupons: { _id: id } } }
    );

    if (result.modifiedCount === 0) {
      return res.status(404).json({
        success: false,
        message: 'Coupon not found.',
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Coupon deleted.',
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to delete coupon.',
      error: error.message,
    });
  }
});

export default router;
