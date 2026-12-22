import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import { ObjectId } from 'mongodb';
import { connectDB } from '../db/connectDB.js';
import { verifyToken, verifySeller } from '../middleware/auth.middleware.js';

const router = express.Router();

const ALLOWED_ASSET_EXTENSIONS = new Set([
  '.zip',
  '.pdf',
  '.rar',
  '.7z',
  '.txt',
  '.json',
  '.tsx',
  '.fig',
  '.svg',
  '.psd',
]);

const uploadAsset = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!ALLOWED_ASSET_EXTENSIONS.has(ext)) {
      return cb(
        new Error(
          'Unsupported file type. Allowed: ZIP, PDF, RAR, 7Z, TXT, JSON, TSX, FIG, SVG, PSD.'
        )
      );
    }
    return cb(null, true);
  },
});

function formatBytes(bytes) {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function buildSlug(title) {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return base || 'digital-product';
}

// Protect all seller routes with token and Seller role verification
router.use(verifyToken, verifySeller);

// Build last 6 month buckets (YYYY-MM) for monthly chart alignment
function getRecentMonthBuckets(count = 6) {
  const buckets = [];
  const now = new Date();
  for (let i = count - 1; i >= 0; i -= 1) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const year = d.getFullYear();
    const monthNum = String(d.getMonth() + 1).padStart(2, '0');
    const key = `${year}-${monthNum}`;
    const label = d.toLocaleDateString('en-US', { month: 'short', year: '2-digit' });
    buckets.push({ key, label, sales: 0, gross: 0, earnings: 0 });
  }
  return buckets;
}

// Seller Dashboard Overview API (MongoDB Aggregation Pipeline)
router.get('/overview', async (req, res) => {
  try {
    const db = await connectDB();
    const sellerId = req.user.id;

    const [productAgg, orderAgg] = await Promise.all([
      db
        .collection('products')
        .aggregate([
          { $match: { sellerId } },
          {
            $facet: {
              summary: [
                {
                  $group: {
                    _id: null,
                    totalProducts: { $sum: 1 },
                    approvedProducts: {
                      $sum: { $cond: [{ $eq: ['$status', 'Approved'] }, 1, 0] },
                    },
                    pendingProducts: {
                      $sum: { $cond: [{ $eq: ['$status', 'Pending'] }, 1, 0] },
                    },
                    rejectedProducts: {
                      $sum: { $cond: [{ $eq: ['$status', 'Rejected'] }, 1, 0] },
                    },
                    ratedSum: {
                      $sum: { $cond: [{ $gt: ['$totalReviews', 0] }, '$rating', 0] },
                    },
                    ratedCount: {
                      $sum: { $cond: [{ $gt: ['$totalReviews', 0] }, 1, 0] },
                    },
                  },
                },
              ],
              bestSelling: [
                { $sort: { totalSales: -1, createdAt: -1 } },
                { $limit: 5 },
                {
                  $project: {
                    name: 1,
                    slug: 1,
                    category: 1,
                    thumbnail: 1,
                    price: 1,
                    discountPrice: 1,
                    status: 1,
                    totalSales: 1,
                    rating: 1,
                    totalReviews: 1,
                  },
                },
              ],
            },
          },
        ])
        .toArray(),
      db
        .collection('orders')
        .aggregate([
          { $match: { paymentStatus: 'Paid', 'items.sellerId': sellerId } },
          { $unwind: '$items' },
          { $match: { 'items.sellerId': sellerId } },
          {
            $facet: {
              totals: [
                {
                  $group: {
                    _id: null,
                    totalSales: { $sum: { $ifNull: ['$items.quantity', 1] } },
                    grossRevenue: {
                      $sum: {
                        $multiply: [
                          { $ifNull: ['$items.paidPrice', { $ifNull: ['$items.price', 0] }] },
                          { $ifNull: ['$items.quantity', 1] },
                        ],
                      },
                    },
                  },
                },
              ],
              monthly: [
                {
                  $group: {
                    _id: {
                      $dateToString: {
                        format: '%Y-%m',
                        date: { $ifNull: ['$paidAt', '$createdAt'] },
                      },
                    },
                    sales: { $sum: { $ifNull: ['$items.quantity', 1] } },
                    gross: {
                      $sum: {
                        $multiply: [
                          { $ifNull: ['$items.paidPrice', { $ifNull: ['$items.price', 0] }] },
                          { $ifNull: ['$items.quantity', 1] },
                        ],
                      },
                    },
                  },
                },
                { $sort: { _id: 1 } },
              ],
            },
          },
        ])
        .toArray(),
    ]);

    const pFacet = productAgg[0] || {};
    const pSummary = pFacet.summary?.[0] || {};
    const avgRating =
      pSummary.ratedCount > 0
        ? Number((pSummary.ratedSum / pSummary.ratedCount).toFixed(1))
        : 0;

    const oFacet = orderAgg[0] || {};
    const oTotals = oFacet.totals?.[0] || {};
    const grossRevenue = Number((oTotals.grossRevenue || 0).toFixed(2));
    // Sellers keep 90% net after 10% platform commission
    const estimatedEarnings = Number((grossRevenue * 0.9).toFixed(2));

    const monthlyMap = new Map(
      (oFacet.monthly || []).map((m) => [m._id, m])
    );
    const monthlyStats = getRecentMonthBuckets(6).map((bucket) => {
      const hit = monthlyMap.get(bucket.key);
      if (!hit) return bucket;
      const gross = Number((hit.gross || 0).toFixed(2));
      return {
        ...bucket,
        sales: hit.sales || 0,
        gross,
        earnings: Number((gross * 0.9).toFixed(2)),
      };
    });

    return res.status(200).json({
      success: true,
      data: {
        stats: {
          totalProducts: pSummary.totalProducts || 0,
          approvedProducts: pSummary.approvedProducts || 0,
          pendingProducts: pSummary.pendingProducts || 0,
          rejectedProducts: pSummary.rejectedProducts || 0,
          totalSales: oTotals.totalSales || 0,
          grossRevenue,
          estimatedEarnings,
          averageRating: avgRating,
        },
        monthlyStats,
        bestSellingProducts: pFacet.bestSelling || [],
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to load seller dashboard overview.',
      error: error.message,
    });
  }
});

// Seller My Products List API (search, status filter, pagination)
router.get('/products', async (req, res) => {
  try {
    const db = await connectDB();
    const sellerId = req.user.id;

    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const status = typeof req.query.status === 'string' ? req.query.status.trim() : 'All';
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(20, Math.max(1, parseInt(req.query.limit, 10) || 8));

    const baseQuery = { sellerId };
    if (status && status !== 'All') {
      baseQuery.status = status;
    }
    if (search) {
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      baseQuery.$or = [
        { name: { $regex: escaped, $options: 'i' } },
        { category: { $regex: escaped, $options: 'i' } },
      ];
    }

    const [products, total, statusCounts] = await Promise.all([
      db
        .collection('products')
        .find(baseQuery)
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray(),
      db.collection('products').countDocuments(baseQuery),
      db
        .collection('products')
        .aggregate([
          { $match: { sellerId } },
          { $group: { _id: '$status', count: { $sum: 1 } } },
        ])
        .toArray(),
    ]);

    const counts = { All: 0, Approved: 0, Pending: 0, Rejected: 0, Archived: 0 };
    for (const row of statusCounts) {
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
      message: 'Failed to load seller products.',
      error: error.message,
    });
  }
});

// Upload private digital product file and return storage key
router.post('/upload-asset', (req, res) => {
  uploadAsset.single('file')(req, res, async (err) => {
    if (err) {
      return res.status(400).json({
        success: false,
        message: err.message || 'Invalid digital product file.',
      });
    }

    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: 'Digital product file is required.',
      });
    }

    try {
      const ext = path.extname(req.file.originalname || '').toLowerCase();
      const storageKey = `${req.user.id}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;
      const primaryDir = path.join(process.cwd(), 'private-assets');

      try {
        fs.mkdirSync(primaryDir, { recursive: true });
        fs.writeFileSync(path.join(primaryDir, storageKey), req.file.buffer);
      } catch {
        const fallbackDir = path.join(os.tmpdir(), 'pixelmart-private-assets');
        fs.mkdirSync(fallbackDir, { recursive: true });
        fs.writeFileSync(path.join(fallbackDir, storageKey), req.file.buffer);
      }

      const detectedType = ext.replace('.', '').toUpperCase() || 'ZIP';
      const detectedSize = formatBytes(req.file.size);

      return res.status(201).json({
        success: true,
        message: 'Digital product file uploaded privately.',
        data: {
          storageKey,
          fileName: req.file.originalname,
          fileType: detectedType,
          fileSize: detectedSize,
        },
      });
    } catch (error) {
      return res.status(500).json({
        success: false,
        message: 'Failed to store digital product file.',
        error: error.message,
      });
    }
  });
});

// Submit a new digital product for Admin approval (always Pending)
router.post('/products', async (req, res) => {
  try {
    const {
      name,
      category,
      shortDescription,
      fullDescription,
      thumbnail,
      previewImages,
      fileStorageKey,
      price,
      discountPrice,
      tags,
      fileType,
      fileSize,
    } = req.body || {};

    const trimmedName = typeof name === 'string' ? name.trim() : '';
    const trimmedCategory = typeof category === 'string' ? category.trim() : '';
    const trimmedShort =
      typeof shortDescription === 'string' ? shortDescription.trim() : '';
    const trimmedFull =
      typeof fullDescription === 'string' ? fullDescription.trim() : '';
    const trimmedThumb = typeof thumbnail === 'string' ? thumbnail.trim() : '';
    const trimmedStorageKey =
      typeof fileStorageKey === 'string' ? fileStorageKey.trim() : '';
    const trimmedFileType =
      typeof fileType === 'string' ? fileType.trim().toUpperCase() : '';
    const trimmedFileSize = typeof fileSize === 'string' ? fileSize.trim() : '';

    const normalizedPreviews = Array.isArray(previewImages)
      ? previewImages.map((u) => String(u).trim()).filter(Boolean)
      : [];
    const normalizedTags = Array.isArray(tags)
      ? tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean)
      : [];

    const parsedPrice = Number(price);
    const hasDiscount =
      discountPrice !== null &&
      discountPrice !== undefined &&
      String(discountPrice).trim() !== '';
    const parsedDiscount = hasDiscount ? Number(discountPrice) : null;

    if (trimmedName.length < 3 || trimmedName.length > 120) {
      return res.status(400).json({
        success: false,
        message: 'Product name must be between 3 and 120 characters.',
      });
    }
    if (!trimmedCategory) {
      return res.status(400).json({
        success: false,
        message: 'Category is required.',
      });
    }
    if (trimmedShort.length < 10 || trimmedShort.length > 250) {
      return res.status(400).json({
        success: false,
        message: 'Short description must be between 10 and 250 characters.',
      });
    }
    if (trimmedFull.length < 20) {
      return res.status(400).json({
        success: false,
        message: 'Full description must be at least 20 characters.',
      });
    }
    if (!trimmedThumb) {
      return res.status(400).json({
        success: false,
        message: 'Thumbnail image is required.',
      });
    }
    if (normalizedPreviews.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'At least one preview image is required.',
      });
    }
    if (!trimmedStorageKey) {
      return res.status(400).json({
        success: false,
        message: 'Digital product file is required.',
      });
    }
    if (!Number.isFinite(parsedPrice) || parsedPrice <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Regular price must be greater than 0.',
      });
    }
    if (
      parsedDiscount !== null &&
      (!Number.isFinite(parsedDiscount) ||
        parsedDiscount <= 0 ||
        parsedDiscount >= parsedPrice)
    ) {
      return res.status(400).json({
        success: false,
        message: 'Discount price must be greater than 0 and less than regular price.',
      });
    }
    if (normalizedTags.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'At least one product tag is required.',
      });
    }
    if (!trimmedFileType || !trimmedFileSize) {
      return res.status(400).json({
        success: false,
        message: 'File type and file size are required.',
      });
    }

    const db = await connectDB();

    // Derive authoritative store name from user profile if available
    const userQuery = ObjectId.isValid(req.user.id)
      ? { _id: new ObjectId(req.user.id) }
      : { email: req.user.email };
    const sellerDoc = await db.collection('user').findOne(userQuery, {
      projection: { storeName: 1, name: 1 },
    });

    const baseSlug = buildSlug(trimmedName);
    const existingSlug = await db
      .collection('products')
      .findOne({ slug: baseSlug });
    const slug = existingSlug
      ? `${baseSlug}-${crypto.randomBytes(2).toString('hex')}`
      : baseSlug;

    const now = new Date();
    const productDoc = {
      name: trimmedName,
      slug,
      category: trimmedCategory,
      shortDescription: trimmedShort,
      fullDescription: trimmedFull,
      thumbnail: trimmedThumb,
      previewImages: normalizedPreviews,
      fileStorageKey: trimmedStorageKey,
      price: Number(parsedPrice.toFixed(2)),
      discountPrice:
        parsedDiscount !== null ? Number(parsedDiscount.toFixed(2)) : null,
      tags: normalizedTags.slice(0, 10),
      fileType: trimmedFileType,
      fileSize: trimmedFileSize,
      sellerId: req.user.id,
      sellerName: sellerDoc?.storeName || sellerDoc?.name || req.user.name,
      status: 'Pending',
      rejectionReason: null,
      rating: 0,
      totalReviews: 0,
      likes: 0,
      totalSales: 0,
      createdAt: now,
      updatedAt: now,
    };

    const insertRes = await db.collection('products').insertOne(productDoc);

    return res.status(201).json({
      success: true,
      message: 'Product submitted for Admin approval.',
      data: {
        _id: insertRes.insertedId,
        ...productDoc,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to submit product.',
      error: error.message,
    });
  }
});

// Update Seller's own product details
router.patch('/products/:id', async (req, res) => {
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid product ID.',
      });
    }

    const {
      name,
      category,
      shortDescription,
      fullDescription,
      price,
      discountPrice,
      fileType,
      fileSize,
      thumbnail,
    } = req.body || {};

    const trimmedName = typeof name === 'string' ? name.trim() : '';
    const trimmedCategory = typeof category === 'string' ? category.trim() : '';
    const trimmedShort =
      typeof shortDescription === 'string' ? shortDescription.trim() : '';
    const trimmedFull =
      typeof fullDescription === 'string' ? fullDescription.trim() : '';
    const trimmedFileType = typeof fileType === 'string' ? fileType.trim() : '';
    const trimmedFileSize = typeof fileSize === 'string' ? fileSize.trim() : '';
    const trimmedThumb = typeof thumbnail === 'string' ? thumbnail.trim() : '';

    const parsedPrice = Number(price);
    const hasDiscount =
      discountPrice !== null &&
      discountPrice !== undefined &&
      String(discountPrice).trim() !== '';
    const parsedDiscount = hasDiscount ? Number(discountPrice) : null;

    if (trimmedName.length < 3 || trimmedName.length > 120) {
      return res.status(400).json({
        success: false,
        message: 'Product name must be between 3 and 120 characters.',
      });
    }

    if (!trimmedCategory) {
      return res.status(400).json({
        success: false,
        message: 'Category is required.',
      });
    }

    if (trimmedShort.length < 10 || trimmedShort.length > 250) {
      return res.status(400).json({
        success: false,
        message: 'Short description must be between 10 and 250 characters.',
      });
    }

    if (trimmedFull.length < 20) {
      return res.status(400).json({
        success: false,
        message: 'Full description must be at least 20 characters.',
      });
    }

    if (!Number.isFinite(parsedPrice) || parsedPrice <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Regular price must be greater than 0.',
      });
    }

    if (
      parsedDiscount !== null &&
      (!Number.isFinite(parsedDiscount) ||
        parsedDiscount <= 0 ||
        parsedDiscount >= parsedPrice)
    ) {
      return res.status(400).json({
        success: false,
        message: 'Discount price must be greater than 0 and less than regular price.',
      });
    }

    if (trimmedThumb) {
      try {
        const parsed = new URL(trimmedThumb);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return res.status(400).json({
            success: false,
            message: 'Thumbnail URL must start with http:// or https://.',
          });
        }
      } catch {
        return res.status(400).json({
          success: false,
          message: 'Please enter a valid thumbnail URL.',
        });
      }
    }

    const db = await connectDB();
    const productId = new ObjectId(id);
    const existing = await db.collection('products').findOne({
      _id: productId,
      sellerId: req.user.id,
    });

    if (!existing) {
      return res.status(404).json({
        success: false,
        message: 'Product not found or you do not have permission to edit it.',
      });
    }

    const normalizedPrice = Number(parsedPrice.toFixed(2));
    const normalizedDiscount =
      parsedDiscount !== null ? Number(parsedDiscount.toFixed(2)) : null;

    // Return product to Pending for Admin re-approval if core details changed
    const coreInfoChanged =
      trimmedName !== existing.name ||
      trimmedCategory !== existing.category ||
      trimmedShort !== existing.shortDescription ||
      trimmedFull !== existing.fullDescription ||
      normalizedPrice !== existing.price ||
      normalizedDiscount !== (existing.discountPrice ?? null) ||
      (trimmedThumb && trimmedThumb !== existing.thumbnail);

    const shouldReapprove =
      existing.status === 'Rejected' ||
      (existing.status === 'Approved' && coreInfoChanged);

    const updateFields = {
      name: trimmedName,
      category: trimmedCategory,
      shortDescription: trimmedShort,
      fullDescription: trimmedFull,
      price: normalizedPrice,
      discountPrice: normalizedDiscount,
      fileType: trimmedFileType || existing.fileType || 'ZIP',
      fileSize: trimmedFileSize || existing.fileSize || '1 MB',
      ...(trimmedThumb ? { thumbnail: trimmedThumb } : {}),
      ...(shouldReapprove ? { status: 'Pending', rejectionReason: null } : {}),
      updatedAt: new Date(),
    };

    await db
      .collection('products')
      .updateOne({ _id: productId, sellerId: req.user.id }, { $set: updateFields });

    return res.status(200).json({
      success: true,
      message: shouldReapprove
        ? 'Product updated and sent for Admin re-approval.'
        : 'Product updated successfully.',
      data: { ...existing, ...updateFields },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to update product.',
      error: error.message,
    });
  }
});

// Archive (hide from store) or restore Seller's own product
router.patch('/products/:id/archive', async (req, res) => {
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid product ID.',
      });
    }

    const db = await connectDB();
    const productId = new ObjectId(id);
    const existing = await db.collection('products').findOne({
      _id: productId,
      sellerId: req.user.id,
    });

    if (!existing) {
      return res.status(404).json({
        success: false,
        message: 'Product not found or you do not have permission to update it.',
      });
    }

    const isArchiving = existing.status !== 'Archived';
    const nextStatus = isArchiving
      ? 'Archived'
      : existing.previousStatus && existing.previousStatus !== 'Archived'
      ? existing.previousStatus
      : 'Approved';

    const updateDoc = isArchiving
      ? {
          $set: {
            status: 'Archived',
            previousStatus: existing.status,
            updatedAt: new Date(),
          },
        }
      : {
          $set: { status: nextStatus, updatedAt: new Date() },
          $unset: { previousStatus: '' },
        };

    await db
      .collection('products')
      .updateOne({ _id: productId, sellerId: req.user.id }, updateDoc);

    return res.status(200).json({
      success: true,
      message: isArchiving
        ? 'Product hidden from store (Archived).'
        : `Product restored to ${nextStatus}.`,
      data: { status: nextStatus },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to update product visibility.',
      error: error.message,
    });
  }
});

// Delete Seller's own product (strictly verifies sellerId ownership)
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
    const result = await db.collection('products').deleteOne({
      _id: new ObjectId(id),
      sellerId: req.user.id,
    });

    if (result.deletedCount === 0) {
      return res.status(404).json({
        success: false,
        message: 'Product not found or you do not have permission to delete it.',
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

// Seller Sales List API (verified Paid order items for logged-in Seller)
router.get('/sales', async (req, res) => {
  try {
    const db = await connectDB();
    const sellerId = req.user.id;
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(20, Math.max(1, parseInt(req.query.limit, 10) || 10));

    const postUnwindMatch = { 'items.sellerId': sellerId };
    if (search) {
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      postUnwindMatch.$or = [
        { orderCode: { $regex: escaped, $options: 'i' } },
        { 'items.name': { $regex: escaped, $options: 'i' } },
      ];
    }

    const [aggResult] = await db
      .collection('orders')
      .aggregate([
        { $match: { paymentStatus: 'Paid', 'items.sellerId': sellerId } },
        { $unwind: '$items' },
        { $match: postUnwindMatch },
        {
          $addFields: {
            unitPrice: {
              $ifNull: ['$items.paidPrice', { $ifNull: ['$items.price', 0] }],
            },
            quantity: { $ifNull: ['$items.quantity', 1] },
            purchaseDate: { $ifNull: ['$paidAt', '$createdAt'] },
          },
        },
        {
          $addFields: {
            grossSale: { $multiply: ['$unitPrice', '$quantity'] },
          },
        },
        {
          $facet: {
            summary: [
              {
                $group: {
                  _id: null,
                  totalItems: { $sum: 1 },
                  totalUnitsSold: { $sum: '$quantity' },
                  totalGrossSales: { $sum: '$grossSale' },
                },
              },
            ],
            rows: [
              { $sort: { purchaseDate: -1 } },
              { $skip: (page - 1) * limit },
              { $limit: limit },
              {
                $project: {
                  _id: 0,
                  orderId: '$_id',
                  orderCode: 1,
                  purchaseDate: 1,
                  productId: '$items.productId',
                  productName: '$items.name',
                  productSlug: '$items.slug',
                  productThumbnail: '$items.thumbnail',
                  quantity: 1,
                  unitPrice: 1,
                  grossSale: 1,
                },
              },
            ],
          },
        },
      ])
      .toArray();

    const summaryRaw = aggResult?.summary?.[0] || {};
    const totalGrossSales = Number((summaryRaw.totalGrossSales || 0).toFixed(2));
    const totalCommission = Number((totalGrossSales * 0.1).toFixed(2));
    const totalNetEarnings = Number((totalGrossSales * 0.9).toFixed(2));
    const total = summaryRaw.totalItems || 0;

    const sales = (aggResult?.rows || []).map((row) => {
      const gross = Number((row.grossSale || 0).toFixed(2));
      const commission = Number((gross * 0.1).toFixed(2));
      const netEarnings = Number((gross * 0.9).toFixed(2));
      return {
        ...row,
        grossSale: gross,
        commission,
        netEarnings,
      };
    });

    return res.status(200).json({
      success: true,
      data: {
        sales,
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        summary: {
          totalUnitsSold: summaryRaw.totalUnitsSold || 0,
          totalGrossSales,
          totalCommission,
          totalNetEarnings,
        },
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to load seller sales.',
      error: error.message,
    });
  }
});

// Seller Earnings API (10% platform commission, 90% net creator earnings)
router.get('/earnings', async (req, res) => {
  try {
    const db = await connectDB();
    const sellerId = req.user.id;

    const [aggResult] = await db
      .collection('orders')
      .aggregate([
        { $match: { paymentStatus: 'Paid', 'items.sellerId': sellerId } },
        { $unwind: '$items' },
        { $match: { 'items.sellerId': sellerId } },
        {
          $addFields: {
            unitPrice: {
              $ifNull: ['$items.paidPrice', { $ifNull: ['$items.price', 0] }],
            },
            quantity: { $ifNull: ['$items.quantity', 1] },
            purchaseDate: { $ifNull: ['$paidAt', '$createdAt'] },
          },
        },
        {
          $addFields: {
            grossSale: { $multiply: ['$unitPrice', '$quantity'] },
          },
        },
        {
          $facet: {
            totals: [
              {
                $group: {
                  _id: null,
                  totalPaidItems: { $sum: '$quantity' },
                  totalGrossSales: { $sum: '$grossSale' },
                },
              },
            ],
            monthly: [
              {
                $group: {
                  _id: {
                    $dateToString: { format: '%Y-%m', date: '$purchaseDate' },
                  },
                  sales: { $sum: '$quantity' },
                  gross: { $sum: '$grossSale' },
                },
              },
              { $sort: { _id: 1 } },
            ],
            history: [
              { $sort: { purchaseDate: -1 } },
              { $limit: 25 },
              {
                $project: {
                  _id: 0,
                  orderCode: 1,
                  purchaseDate: 1,
                  productName: '$items.name',
                  productSlug: '$items.slug',
                  quantity: 1,
                  grossSale: 1,
                },
              },
            ],
          },
        },
      ])
      .toArray();

    const totals = aggResult?.totals?.[0] || {};
    const totalGrossSales = Number((totals.totalGrossSales || 0).toFixed(2));
    const platformCommission = Number((totalGrossSales * 0.1).toFixed(2));
    const netEarnings = Number((totalGrossSales * 0.9).toFixed(2));

    const monthlyMap = new Map(
      (aggResult?.monthly || []).map((m) => [m._id, m])
    );
    const monthlyBreakdown = getRecentMonthBuckets(6).map((bucket) => {
      const hit = monthlyMap.get(bucket.key);
      if (!hit) {
        return { ...bucket, commission: 0, netEarnings: 0 };
      }
      const gross = Number((hit.gross || 0).toFixed(2));
      return {
        ...bucket,
        sales: hit.sales || 0,
        gross,
        commission: Number((gross * 0.1).toFixed(2)),
        netEarnings: Number((gross * 0.9).toFixed(2)),
      };
    });

    const history = (aggResult?.history || []).map((item) => {
      const gross = Number((item.grossSale || 0).toFixed(2));
      return {
        ...item,
        grossSale: gross,
        commission: Number((gross * 0.1).toFixed(2)),
        netEarnings: Number((gross * 0.9).toFixed(2)),
      };
    });

    return res.status(200).json({
      success: true,
      data: {
        summary: {
          totalPaidItems: totals.totalPaidItems || 0,
          totalGrossSales,
          platformCommission,
          netEarnings,
        },
        monthlyBreakdown,
        history,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to load seller earnings.',
      error: error.message,
    });
  }
});

// Seller Reviews API (read-only customer reviews on Seller's own products)
router.get('/reviews', async (req, res) => {
  try {
    const db = await connectDB();
    const sellerId = req.user.id;
    const filterProductId =
      typeof req.query.productId === 'string' ? req.query.productId.trim() : '';
    const filterRating = parseInt(req.query.rating, 10);

    const sellerProducts = await db
      .collection('products')
      .find({ sellerId })
      .project({ name: 1, slug: 1, thumbnail: 1, category: 1 })
      .sort({ name: 1 })
      .toArray();

    const ownedProductIds = sellerProducts.map((p) => p._id.toString());
    if (ownedProductIds.length === 0) {
      return res.status(200).json({
        success: true,
        data: {
          reviews: [],
          products: [],
          summary: { totalReviews: 0, averageRating: 0 },
        },
      });
    }

    const productMap = new Map(
      sellerProducts.map((p) => [p._id.toString(), p])
    );

    const reviewQuery = {
      productId:
        filterProductId && ownedProductIds.includes(filterProductId)
          ? filterProductId
          : { $in: ownedProductIds },
    };

    if (!Number.isNaN(filterRating) && filterRating >= 1 && filterRating <= 5) {
      reviewQuery.rating = filterRating;
    }

    const [reviews, summaryAgg] = await Promise.all([
      db
        .collection('reviews')
        .find(reviewQuery)
        .sort({ createdAt: -1 })
        .toArray(),
      db
        .collection('reviews')
        .aggregate([
          { $match: { productId: { $in: ownedProductIds } } },
          {
            $group: {
              _id: null,
              totalReviews: { $sum: 1 },
              avgRating: { $avg: '$rating' },
            },
          },
        ])
        .toArray(),
    ]);

    const enrichedReviews = reviews.map((rev) => {
      const prod = productMap.get(rev.productId);
      return {
        ...rev,
        productName: prod?.name || rev.productName || 'Digital Product',
        productSlug: prod?.slug || rev.productSlug || rev.productId,
        productThumbnail: prod?.thumbnail || null,
        productCategory: prod?.category || 'Digital Asset',
      };
    });

    const summaryDoc = summaryAgg[0] || {};
    return res.status(200).json({
      success: true,
      data: {
        reviews: enrichedReviews,
        products: sellerProducts.map((p) => ({
          id: p._id.toString(),
          name: p.name,
        })),
        summary: {
          totalReviews: summaryDoc.totalReviews || 0,
          averageRating: summaryDoc.avgRating
            ? Number(summaryDoc.avgRating.toFixed(1))
            : 0,
        },
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to load seller reviews.',
      error: error.message,
    });
  }
});

// Get Seller Profile and approved public listings
router.get('/profile', async (req, res) => {
  try {
    const db = await connectDB();
    const sellerId = req.user.id;
    const query = ObjectId.isValid(sellerId)
      ? { _id: new ObjectId(sellerId) }
      : { email: req.user.email };

    const [userDoc, approvedProducts] = await Promise.all([
      db.collection('user').findOne(query, {
        projection: {
          name: 1,
          email: 1,
          image: 1,
          role: 1,
          status: 1,
          storeName: 1,
          primaryCategory: 1,
          bio: 1,
          phone: 1,
          country: 1,
          portfolioUrl: 1,
          isVerifiedSeller: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      }),
      db
        .collection('products')
        .find({ sellerId, status: 'Approved' })
        .project({
          name: 1,
          slug: 1,
          category: 1,
          thumbnail: 1,
          price: 1,
          discountPrice: 1,
          rating: 1,
          totalSales: 1,
        })
        .sort({ totalSales: -1, createdAt: -1 })
        .toArray(),
    ]);

    if (!userDoc) {
      return res.status(404).json({
        success: false,
        message: 'Seller profile not found.',
      });
    }

    return res.status(200).json({
      success: true,
      data: {
        profile: {
          id: userDoc._id.toString(),
          name: userDoc.name || req.user.name,
          email: userDoc.email || req.user.email,
          image: userDoc.image || null,
          role: userDoc.role || 'Seller',
          status: userDoc.status || 'Active',
          storeName: userDoc.storeName || userDoc.name || req.user.name,
          primaryCategory: userDoc.primaryCategory || '',
          bio: userDoc.bio || '',
          phone: userDoc.phone || '',
          country: userDoc.country || '',
          portfolioUrl: userDoc.portfolioUrl || '',
          isVerifiedSeller: Boolean(userDoc.isVerifiedSeller),
          createdAt: userDoc.createdAt || null,
          updatedAt: userDoc.updatedAt || null,
        },
        approvedProducts,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to load seller profile.',
      error: error.message,
    });
  }
});

// Update permitted Seller Profile fields
router.patch('/profile', async (req, res) => {
  try {
    const {
      name,
      storeName,
      primaryCategory,
      image,
      bio,
      phone,
      country,
      portfolioUrl,
    } = req.body || {};

    const trimmedName = typeof name === 'string' ? name.trim() : '';
    const trimmedStore = typeof storeName === 'string' ? storeName.trim() : '';
    const trimmedCategory =
      typeof primaryCategory === 'string' ? primaryCategory.trim() : '';
    const trimmedImage = typeof image === 'string' ? image.trim() : '';
    const trimmedBio = typeof bio === 'string' ? bio.trim() : '';
    const trimmedPhone = typeof phone === 'string' ? phone.trim() : '';
    const trimmedCountry = typeof country === 'string' ? country.trim() : '';
    const trimmedPortfolio =
      typeof portfolioUrl === 'string' ? portfolioUrl.trim() : '';

    if (trimmedName.length < 2 || trimmedName.length > 80) {
      return res.status(400).json({
        success: false,
        message: 'Full name must be between 2 and 80 characters.',
      });
    }

    if (trimmedStore.length < 2 || trimmedStore.length > 60) {
      return res.status(400).json({
        success: false,
        message: 'Store name must be between 2 and 60 characters.',
      });
    }

    for (const [label, urlVal] of [
      ['Profile photo URL', trimmedImage],
      ['Portfolio URL', trimmedPortfolio],
    ]) {
      if (urlVal) {
        try {
          const parsed = new URL(urlVal);
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return res.status(400).json({
              success: false,
              message: `${label} must start with http:// or https://.`,
            });
          }
        } catch {
          return res.status(400).json({
            success: false,
            message: `Please enter a valid ${label.toLowerCase()}.`,
          });
        }
      }
    }

    if (trimmedBio.length > 400) {
      return res.status(400).json({
        success: false,
        message: 'Store bio cannot exceed 400 characters.',
      });
    }

    const db = await connectDB();
    const sellerId = req.user.id;
    const query = ObjectId.isValid(sellerId)
      ? { _id: new ObjectId(sellerId) }
      : { email: req.user.email };

    // Prevent duplicate store names across sellers and active applications
    const escapedStore = trimmedStore.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const storeRegex = { $regex: `^${escapedStore}$`, $options: 'i' };
    const [duplicateUserStore, duplicateAppStore] = await Promise.all([
      db.collection('user').findOne({
        ...(ObjectId.isValid(sellerId)
          ? { _id: { $ne: new ObjectId(sellerId) } }
          : { email: { $ne: req.user.email } }),
        storeName: storeRegex,
      }),
      db.collection('sellerApplications').findOne({
        userId: { $ne: sellerId },
        storeName: storeRegex,
        status: { $in: ['Pending', 'Approved'] },
      }),
    ]);

    if (duplicateUserStore || duplicateAppStore) {
      return res.status(409).json({
        success: false,
        message: 'This store name is already in use. Please choose another.',
      });
    }

    const updatedAt = new Date();
    const updateFields = {
      name: trimmedName,
      storeName: trimmedStore,
      primaryCategory: trimmedCategory,
      image: trimmedImage || null,
      bio: trimmedBio,
      phone: trimmedPhone.slice(0, 30),
      country: trimmedCountry.slice(0, 60),
      portfolioUrl: trimmedPortfolio,
      updatedAt,
    };

    const result = await db
      .collection('user')
      .updateOne(query, { $set: updateFields });

    if (result.matchedCount === 0) {
      return res.status(404).json({
        success: false,
        message: 'Seller account not found.',
      });
    }

    // Keep sellerName in sync on Seller's products and approved application
    await Promise.all([
      db.collection('products').updateMany(
        { sellerId },
        { $set: { sellerName: trimmedStore, updatedAt } }
      ),
      db.collection('sellerApplications').updateMany(
        { userId: sellerId, status: 'Approved' },
        {
          $set: {
            applicantName: trimmedName,
            storeName: trimmedStore,
            ...(trimmedCategory ? { primaryCategory: trimmedCategory } : {}),
            ...(trimmedBio ? { storeDescription: trimmedBio } : {}),
            portfolioUrl: trimmedPortfolio || null,
            contactPhone: trimmedPhone.slice(0, 30) || null,
            updatedAt,
          },
        }
      ),
    ]);

    return res.status(200).json({
      success: true,
      message: 'Seller profile updated successfully.',
      data: updateFields,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to update seller profile.',
      error: error.message,
    });
  }
});

export default router;
