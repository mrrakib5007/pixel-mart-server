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

    const updateFields = {
      name: trimmedName,
      category: trimmedCategory,
      shortDescription: trimmedShort,
      fullDescription: trimmedFull,
      price: Number(parsedPrice.toFixed(2)),
      discountPrice: parsedDiscount !== null ? Number(parsedDiscount.toFixed(2)) : null,
      fileType: trimmedFileType || existing.fileType || 'ZIP',
      fileSize: trimmedFileSize || existing.fileSize || '1 MB',
      ...(trimmedThumb ? { thumbnail: trimmedThumb } : {}),
      updatedAt: new Date(),
    };

    await db
      .collection('products')
      .updateOne({ _id: productId, sellerId: req.user.id }, { $set: updateFields });

    return res.status(200).json({
      success: true,
      message: 'Product updated successfully.',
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

export default router;
