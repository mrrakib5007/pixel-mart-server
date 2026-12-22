import express from 'express';
import { ObjectId } from 'mongodb';
import { connectDB } from '../db/connectDB.js';
import { verifyToken, verifyBuyer } from '../middleware/auth.middleware.js';

const router = express.Router();

// Protect all buyer routes with token and Buyer role verification
router.use(verifyToken, verifyBuyer);

// Recalculate product rating and totalReviews using MongoDB aggregation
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

// Buyer Purchases List API
router.get('/purchases', async (req, res) => {
  try {
    const db = await connectDB();
    const buyerId = req.user.id;

    const [orders, reviews] = await Promise.all([
      db
        .collection('orders')
        .find({ buyerId })
        .sort({ createdAt: -1 })
        .toArray(),
      db
        .collection('reviews')
        .find({ buyerId })
        .project({ productId: 1, rating: 1, comment: 1, createdAt: 1 })
        .toArray(),
    ]);

    const reviewedMap = {};
    for (const rev of reviews) {
      reviewedMap[rev.productId] = {
        rating: rev.rating,
        comment: rev.comment,
        createdAt: rev.createdAt,
      };
    }

    return res.status(200).json({
      success: true,
      data: {
        orders,
        reviewedMap,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to load your purchases.',
      error: error.message,
    });
  }
});

// Secure Demo File Download API (verified paid buyer only)
router.get('/download/:productId', async (req, res) => {
  try {
    const db = await connectDB();
    const buyerId = req.user.id;
    const { productId } = req.params;

    const paidOrder = await db.collection('orders').findOne(
      {
        buyerId,
        paymentStatus: 'Paid',
        $or: [
          { 'items.productId': productId },
          { 'items.slug': productId },
        ],
      },
      { sort: { paidAt: -1, createdAt: -1 } }
    );

    if (!paidOrder) {
      return res.status(403).json({
        success: false,
        message: 'Forbidden: Purchase and pay for this product before downloading.',
      });
    }

    const item = paidOrder.items.find(
      (i) => i.productId === productId || i.slug === productId
    );
    const safeSlug = (item?.slug || productId).replace(/[^a-zA-Z0-9-_]/g, '');
    const licenseKey = `PM-${paidOrder.orderCode}-${safeSlug.slice(0, 8).toUpperCase()}`;

    const demoContent = [
      '============================================================',
      'PIXELMART - VERIFIED DIGITAL PRODUCT DEMO PACKAGE',
      '============================================================',
      `Product Name   : ${item?.name || 'Digital Product'}`,
      `Category       : ${item?.category || 'Digital Asset'}`,
      `File Type      : ${item?.fileType || 'ZIP'}`,
      `File Size      : ${item?.fileSize || 'N/A'}`,
      `Seller         : ${item?.sellerName || 'PixelMart Creator'}`,
      '------------------------------------------------------------',
      `Order ID       : ${paidOrder.orderCode}`,
      `Buyer          : ${req.user.name} (${req.user.email})`,
      `License Key    : ${licenseKey}`,
      `Downloaded At  : ${new Date().toISOString()}`,
      `Demo Asset URL : https://pixelmart-pro.vercel.app/downloads/${safeSlug}`,
      '============================================================',
      'Thank you for purchasing on PixelMart!',
      '',
    ].join('\n');

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${safeSlug}-pixelmart-demo.txt"`
    );
    return res.status(200).send(demoContent);
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to prepare product download.',
      error: error.message,
    });
  }
});

// List all reviews submitted by the logged-in Buyer
router.get('/reviews', async (req, res) => {
  try {
    const db = await connectDB();
    const buyerId = req.user.id;

    const reviews = await db
      .collection('reviews')
      .find({ buyerId })
      .sort({ createdAt: -1 })
      .toArray();

    // Enrich reviews with latest product thumbnail and category
    const objectIds = reviews
      .map((r) => r.productId)
      .filter((id) => ObjectId.isValid(id))
      .map((id) => new ObjectId(id));

    const products = objectIds.length
      ? await db
          .collection('products')
          .find({ _id: { $in: objectIds } })
          .project({ name: 1, slug: 1, category: 1, thumbnail: 1 })
          .toArray()
      : [];

    const productMap = new Map(products.map((p) => [p._id.toString(), p]));

    const enrichedReviews = reviews.map((rev) => {
      const product = productMap.get(rev.productId);
      return {
        ...rev,
        productName: product?.name || rev.productName || 'Digital Product',
        productSlug: product?.slug || rev.productSlug || rev.productId,
        productCategory: product?.category || 'Digital Asset',
        productThumbnail: product?.thumbnail || null,
      };
    });

    return res.status(200).json({
      success: true,
      data: enrichedReviews,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to load your reviews.',
      error: error.message,
    });
  }
});

// Submit Review for a Purchased Product
router.post('/reviews', async (req, res) => {
  try {
    const { productId, rating, comment } = req.body || {};
    const parsedRating = Number(rating);
    const trimmedComment = typeof comment === 'string' ? comment.trim() : '';

    if (!productId || typeof productId !== 'string') {
      return res.status(400).json({
        success: false,
        message: 'Product ID is required.',
      });
    }

    if (!Number.isInteger(parsedRating) || parsedRating < 1 || parsedRating > 5) {
      return res.status(400).json({
        success: false,
        message: 'Rating must be an integer between 1 and 5.',
      });
    }

    if (trimmedComment.length < 5 || trimmedComment.length > 500) {
      return res.status(400).json({
        success: false,
        message: 'Review comment must be between 5 and 500 characters.',
      });
    }

    const db = await connectDB();
    const buyerId = req.user.id;

    // Verify buyer has a paid order containing this product
    const paidOrder = await db.collection('orders').findOne({
      buyerId,
      paymentStatus: 'Paid',
      'items.productId': productId,
    });

    if (!paidOrder) {
      return res.status(403).json({
        success: false,
        message: 'Only verified purchasers can review this product.',
      });
    }

    const orderedItem = paidOrder.items.find((i) => i.productId === productId);
    if (orderedItem?.sellerId === buyerId) {
      return res.status(403).json({
        success: false,
        message: 'Sellers cannot review their own products.',
      });
    }

    // Prevent duplicate reviews for the same product by the same buyer
    const existingReview = await db.collection('reviews').findOne({
      buyerId,
      productId,
    });

    if (existingReview) {
      return res.status(409).json({
        success: false,
        message: 'You have already reviewed this product.',
      });
    }

    const now = new Date();
    const reviewDoc = {
      productId,
      productName: orderedItem?.name || 'Digital Product',
      productSlug: orderedItem?.slug || productId,
      buyerId,
      reviewerName: req.user.name,
      rating: parsedRating,
      comment: trimmedComment,
      createdAt: now,
      updatedAt: now,
    };

    const insertRes = await db.collection('reviews').insertOne(reviewDoc);
    await syncProductRating(db, productId);

    return res.status(201).json({
      success: true,
      message: 'Review submitted successfully.',
      data: {
        _id: insertRes.insertedId,
        ...reviewDoc,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to submit review.',
      error: error.message,
    });
  }
});

// Update Buyer's own review and recalculate product rating
router.patch('/reviews/:id', async (req, res) => {
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid review ID.',
      });
    }

    const { rating, comment } = req.body || {};
    const parsedRating = Number(rating);
    const trimmedComment = typeof comment === 'string' ? comment.trim() : '';

    if (!Number.isInteger(parsedRating) || parsedRating < 1 || parsedRating > 5) {
      return res.status(400).json({
        success: false,
        message: 'Rating must be an integer between 1 and 5.',
      });
    }

    if (trimmedComment.length < 5 || trimmedComment.length > 500) {
      return res.status(400).json({
        success: false,
        message: 'Review comment must be between 5 and 500 characters.',
      });
    }

    const db = await connectDB();
    const reviewId = new ObjectId(id);
    const existing = await db.collection('reviews').findOne({
      _id: reviewId,
      buyerId: req.user.id,
    });

    if (!existing) {
      return res.status(404).json({
        success: false,
        message: 'Review not found or you do not have permission to edit it.',
      });
    }

    const updatedAt = new Date();
    await db.collection('reviews').updateOne(
      { _id: reviewId, buyerId: req.user.id },
      { $set: { rating: parsedRating, comment: trimmedComment, updatedAt } }
    );

    await syncProductRating(db, existing.productId);

    return res.status(200).json({
      success: true,
      message: 'Review updated successfully.',
      data: {
        ...existing,
        rating: parsedRating,
        comment: trimmedComment,
        updatedAt,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to update review.',
      error: error.message,
    });
  }
});

// Delete Buyer's own review and recalculate product rating
router.delete('/reviews/:id', async (req, res) => {
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid review ID.',
      });
    }

    const db = await connectDB();
    const reviewId = new ObjectId(id);
    const existing = await db.collection('reviews').findOne({
      _id: reviewId,
      buyerId: req.user.id,
    });

    if (!existing) {
      return res.status(404).json({
        success: false,
        message: 'Review not found or you do not have permission to delete it.',
      });
    }

    await db.collection('reviews').deleteOne({
      _id: reviewId,
      buyerId: req.user.id,
    });

    await syncProductRating(db, existing.productId);

    return res.status(200).json({
      success: true,
      message: 'Review deleted successfully.',
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to delete review.',
      error: error.message,
    });
  }
});

// Get logged-in Buyer profile details
router.get('/profile', async (req, res) => {
  try {
    const db = await connectDB();
    const buyerId = req.user.id;
    const query = ObjectId.isValid(buyerId)
      ? { _id: new ObjectId(buyerId) }
      : { email: req.user.email };

    const [userDoc, totalOrders, totalReviews] = await Promise.all([
      db.collection('user').findOne(query, {
        projection: {
          name: 1,
          email: 1,
          image: 1,
          role: 1,
          status: 1,
          phone: 1,
          country: 1,
          bio: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      }),
      db.collection('orders').countDocuments({ buyerId, paymentStatus: 'Paid' }),
      db.collection('reviews').countDocuments({ buyerId }),
    ]);

    if (!userDoc) {
      return res.status(404).json({
        success: false,
        message: 'User profile not found.',
      });
    }

    return res.status(200).json({
      success: true,
      data: {
        id: userDoc._id.toString(),
        name: userDoc.name || req.user.name,
        email: userDoc.email || req.user.email,
        image: userDoc.image || null,
        role: userDoc.role || 'Buyer',
        status: userDoc.status || 'Active',
        phone: userDoc.phone || '',
        country: userDoc.country || '',
        bio: userDoc.bio || '',
        createdAt: userDoc.createdAt || null,
        updatedAt: userDoc.updatedAt || null,
        stats: {
          totalOrders,
          totalReviews,
        },
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to load profile.',
      error: error.message,
    });
  }
});

// Update logged-in Buyer profile (name, image, phone, country, bio)
router.patch('/profile', async (req, res) => {
  try {
    const { name, image, phone, country, bio } = req.body || {};
    const trimmedName = typeof name === 'string' ? name.trim() : '';
    const trimmedImage = typeof image === 'string' ? image.trim() : '';
    const trimmedPhone = typeof phone === 'string' ? phone.trim() : '';
    const trimmedCountry = typeof country === 'string' ? country.trim() : '';
    const trimmedBio = typeof bio === 'string' ? bio.trim() : '';

    if (trimmedName.length < 2 || trimmedName.length > 80) {
      return res.status(400).json({
        success: false,
        message: 'Full name must be between 2 and 80 characters.',
      });
    }

    if (trimmedImage) {
      try {
        const parsed = new URL(trimmedImage);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return res.status(400).json({
            success: false,
            message: 'Profile photo URL must start with http:// or https://.',
          });
        }
      } catch {
        return res.status(400).json({
          success: false,
          message: 'Please enter a valid profile photo URL.',
        });
      }
    }

    if (trimmedPhone.length > 30) {
      return res.status(400).json({
        success: false,
        message: 'Phone number cannot exceed 30 characters.',
      });
    }

    if (trimmedCountry.length > 60) {
      return res.status(400).json({
        success: false,
        message: 'Country name cannot exceed 60 characters.',
      });
    }

    if (trimmedBio.length > 300) {
      return res.status(400).json({
        success: false,
        message: 'Bio cannot exceed 300 characters.',
      });
    }

    const db = await connectDB();
    const buyerId = req.user.id;
    const query = ObjectId.isValid(buyerId)
      ? { _id: new ObjectId(buyerId) }
      : { email: req.user.email };

    const updatedAt = new Date();
    const updateFields = {
      name: trimmedName,
      image: trimmedImage || null,
      phone: trimmedPhone,
      country: trimmedCountry,
      bio: trimmedBio,
      updatedAt,
    };

    const result = await db
      .collection('user')
      .updateOne(query, { $set: updateFields });

    if (result.matchedCount === 0) {
      return res.status(404).json({
        success: false,
        message: 'User account not found.',
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Profile updated successfully.',
      data: updateFields,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to update profile.',
      error: error.message,
    });
  }
});

// Get latest Seller Application status for logged-in Buyer
router.get('/seller-application', async (req, res) => {
  try {
    const db = await connectDB();
    const application = await db
      .collection('sellerApplications')
      .findOne({ userId: req.user.id }, { sort: { createdAt: -1 } });

    return res.status(200).json({
      success: true,
      data: application || null,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to load seller application status.',
      error: error.message,
    });
  }
});

// Submit a Seller Application (always saved with Pending status)
router.post('/seller-application', async (req, res) => {
  try {
    const {
      storeName,
      primaryCategory,
      storeDescription,
      portfolioUrl,
      contactPhone,
      agreedToTerms,
    } = req.body || {};

    const trimmedStore = typeof storeName === 'string' ? storeName.trim() : '';
    const trimmedCategory =
      typeof primaryCategory === 'string' ? primaryCategory.trim() : '';
    const trimmedDesc =
      typeof storeDescription === 'string' ? storeDescription.trim() : '';
    const trimmedUrl =
      typeof portfolioUrl === 'string' ? portfolioUrl.trim() : '';
    const trimmedPhone =
      typeof contactPhone === 'string' ? contactPhone.trim() : '';

    if (trimmedStore.length < 3 || trimmedStore.length > 60) {
      return res.status(400).json({
        success: false,
        message: 'Store name must be between 3 and 60 characters.',
      });
    }

    if (!trimmedCategory) {
      return res.status(400).json({
        success: false,
        message: 'Please select a primary product category.',
      });
    }

    if (trimmedDesc.length < 20 || trimmedDesc.length > 500) {
      return res.status(400).json({
        success: false,
        message: 'Store description must be between 20 and 500 characters.',
      });
    }

    if (trimmedUrl) {
      try {
        const parsed = new URL(trimmedUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return res.status(400).json({
            success: false,
            message: 'Portfolio URL must start with http:// or https://.',
          });
        }
      } catch {
        return res.status(400).json({
          success: false,
          message: 'Please enter a valid portfolio or website URL.',
        });
      }
    }

    if (trimmedPhone.length > 30) {
      return res.status(400).json({
        success: false,
        message: 'Contact phone cannot exceed 30 characters.',
      });
    }

    if (agreedToTerms !== true) {
      return res.status(400).json({
        success: false,
        message: 'You must agree to the PixelMart creator guidelines.',
      });
    }

    const db = await connectDB();

    // Prevent duplicate Pending or Approved applications from the same buyer
    const existingActive = await db.collection('sellerApplications').findOne({
      userId: req.user.id,
      status: { $in: ['Pending', 'Approved'] },
    });

    if (existingActive) {
      return res.status(409).json({
        success: false,
        message:
          existingActive.status === 'Pending'
            ? 'You already have a seller application under review.'
            : 'Your seller application has already been approved.',
      });
    }

    // Check if store name is already claimed by another seller or active application
    const escapedStore = trimmedStore.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const storeRegex = { $regex: `^${escapedStore}$`, $options: 'i' };
    const [duplicateStore, duplicateSellerStore] = await Promise.all([
      db.collection('sellerApplications').findOne({
        userId: { $ne: req.user.id },
        storeName: storeRegex,
        status: { $in: ['Pending', 'Approved'] },
      }),
      db.collection('user').findOne({
        ...(ObjectId.isValid(req.user.id)
          ? { _id: { $ne: new ObjectId(req.user.id) } }
          : { email: { $ne: req.user.email } }),
        storeName: storeRegex,
      }),
    ]);

    if (duplicateStore || duplicateSellerStore) {
      return res.status(409).json({
        success: false,
        message: 'This store name is already taken. Please choose another.',
      });
    }

    const now = new Date();
    const applicationDoc = {
      userId: req.user.id,
      applicantName: req.user.name,
      applicantEmail: req.user.email,
      storeName: trimmedStore,
      primaryCategory: trimmedCategory,
      storeDescription: trimmedDesc,
      portfolioUrl: trimmedUrl || null,
      contactPhone: trimmedPhone || null,
      status: 'Pending',
      rejectionReason: null,
      reviewedBy: null,
      reviewedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    const insertRes = await db
      .collection('sellerApplications')
      .insertOne(applicationDoc);

    return res.status(201).json({
      success: true,
      message: 'Seller application submitted! Our team will review it within 48 hours.',
      data: {
        _id: insertRes.insertedId,
        ...applicationDoc,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to submit seller application.',
      error: error.message,
    });
  }
});

// Get logged-in Buyer's saved wishlist products (stored in user.wishlist)
router.get('/wishlist', async (req, res) => {
  try {
    const db = await connectDB();
    const buyerQuery = ObjectId.isValid(req.user.id)
      ? { _id: new ObjectId(req.user.id) }
      : { email: req.user.email };

    const userDoc = await db
      .collection('user')
      .findOne(buyerQuery, { projection: { wishlist: 1 } });

    const wishlistIds = Array.isArray(userDoc?.wishlist)
      ? userDoc.wishlist.filter((id) => typeof id === 'string' && ObjectId.isValid(id))
      : [];

    if (wishlistIds.length === 0) {
      return res.status(200).json({
        success: true,
        data: { productIds: [], products: [] },
      });
    }

    const products = await db
      .collection('products')
      .find({
        _id: { $in: wishlistIds.map((id) => new ObjectId(id)) },
        status: 'Approved',
      })
      .sort({ createdAt: -1 })
      .toArray();

    return res.status(200).json({
      success: true,
      data: {
        productIds: products.map((p) => p._id.toString()),
        products,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to load wishlist.',
      error: error.message,
    });
  }
});

// Add an approved product to Buyer's wishlist (no duplicates)
router.post('/wishlist', async (req, res) => {
  try {
    const { productId } = req.body || {};
    const rawId = typeof productId === 'string' ? productId.trim() : '';

    if (!rawId) {
      return res.status(400).json({
        success: false,
        message: 'Product ID is required.',
      });
    }

    const db = await connectDB();
    const productQuery = ObjectId.isValid(rawId)
      ? { _id: new ObjectId(rawId), status: 'Approved' }
      : { slug: rawId, status: 'Approved' };

    const product = await db.collection('products').findOne(productQuery, {
      projection: { _id: 1, name: 1 },
    });

    if (!product) {
      return res.status(404).json({
        success: false,
        message: 'Approved product not found.',
      });
    }

    const canonicalId = product._id.toString();
    const buyerQuery = ObjectId.isValid(req.user.id)
      ? { _id: new ObjectId(req.user.id) }
      : { email: req.user.email };

    await db.collection('user').updateOne(buyerQuery, {
      $addToSet: { wishlist: canonicalId },
      $set: { updatedAt: new Date() },
    });

    return res.status(200).json({
      success: true,
      message: 'Added to wishlist.',
      data: { productId: canonicalId },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to update wishlist.',
      error: error.message,
    });
  }
});

// Remove a product from Buyer's wishlist
router.delete('/wishlist/:productId', async (req, res) => {
  try {
    const rawId = typeof req.params.productId === 'string' ? req.params.productId.trim() : '';
    if (!rawId) {
      return res.status(400).json({
        success: false,
        message: 'Product ID is required.',
      });
    }

    const db = await connectDB();
    const buyerQuery = ObjectId.isValid(req.user.id)
      ? { _id: new ObjectId(req.user.id) }
      : { email: req.user.email };

    await db.collection('user').updateOne(buyerQuery, {
      $pull: { wishlist: rawId },
      $set: { updatedAt: new Date() },
    });

    return res.status(200).json({
      success: true,
      message: 'Removed from wishlist.',
      data: { productId: rawId },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to remove from wishlist.',
      error: error.message,
    });
  }
});

export default router;
