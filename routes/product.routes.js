import express from 'express';
import { ObjectId } from 'mongodb';
import { connectDB } from '../db/connectDB.js';

const router = express.Router();

const MARKETPLACE_CATEGORIES = [
  'Marketing & Sales',
  'Software & Tools',
  'AI & Design',
  'VPN & Security',
  'UI Kits & Templates',
  'Developer Tools',
  'Video & Media',
  'E-Books & Guides',
  'Graphics & Assets',
  'Source Code',
];

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Featured Products API
router.get('/featured', async (req, res) => {
  try {
    const db = await connectDB();
    const products = await db
      .collection('products')
      .find({ status: 'Approved' })
      .sort({ totalSales: -1, createdAt: -1 })
      .limit(6)
      .toArray();

    return res.status(200).json({
      success: true,
      data: products,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch featured products',
      error: error.message,
    });
  }
});

// Attach reviewer profile image and latest name from user collection
async function attachReviewerImages(db, reviews) {
  if (!reviews.length) return [];

  const buyerIds = Array.from(
    new Set(
      reviews
        .map((r) => r.buyerId)
        .filter((id) => typeof id === 'string' && ObjectId.isValid(id))
    )
  ).map((id) => new ObjectId(id));

  const users = buyerIds.length
    ? await db
        .collection('user')
        .find({ _id: { $in: buyerIds } })
        .project({ name: 1, image: 1 })
        .toArray()
    : [];

  const userMap = new Map(users.map((u) => [u._id.toString(), u]));

  return reviews.map((rev) => {
    const userDoc = rev.buyerId ? userMap.get(rev.buyerId) : null;
    return {
      ...rev,
      reviewerName: userDoc?.name || rev.reviewerName || 'Verified Buyer',
      reviewerImage: userDoc?.image || null,
    };
  });
}

// Public Customer Reviews API (returns latest verified reviews for home page)
router.get('/reviews', async (req, res) => {
  try {
    const db = await connectDB();
    const limit = Math.min(12, Math.max(4, parseInt(req.query.limit, 10) || 8));

    const reviews = await db
      .collection('reviews')
      .find({})
      .sort({ rating: -1, createdAt: -1 })
      .limit(limit)
      .project({
        _id: 1,
        buyerId: 1,
        productId: 1,
        productName: 1,
        productSlug: 1,
        reviewerName: 1,
        rating: 1,
        comment: 1,
        createdAt: 1,
      })
      .toArray();

    const enriched = await attachReviewerImages(db, reviews);

    const data = enriched.map((rev) => ({
      id: rev._id.toString(),
      reviewerName: rev.reviewerName,
      reviewerImage: rev.reviewerImage,
      rating: Number(rev.rating || 5),
      comment: rev.comment || '',
      productName: rev.productName || 'Digital Product',
      productSlug: rev.productSlug || rev.productId,
      createdAt: rev.createdAt,
    }));

    return res.status(200).json({
      success: true,
      data,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch customer reviews',
      error: error.message,
    });
  }
});

// Product Categories & Counts API
router.get('/categories', async (req, res) => {
  try {
    const db = await connectDB();
    const counts = await db
      .collection('products')
      .aggregate([
        { $match: { status: 'Approved' } },
        { $group: { _id: '$category', count: { $sum: 1 } } },
      ])
      .toArray();

    const countMap = new Map(counts.map((item) => [item._id, item.count]));
    const data = MARKETPLACE_CATEGORIES.map((name) => ({
      name,
      count: countMap.get(name) || 0,
    }));

    return res.status(200).json({
      success: true,
      data,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch product categories',
      error: error.message,
    });
  }
});

// Featured Creators API
router.get('/creators', async (req, res) => {
  try {
    const db = await connectDB();
    const creators = await db
      .collection('products')
      .aggregate([
        { $match: { status: 'Approved' } },
        {
          $group: {
            _id: '$sellerId',
            sellerName: { $first: '$sellerName' },
            productCount: { $sum: 1 },
            totalSales: { $sum: '$totalSales' },
            primaryCategory: { $first: '$category' },
          },
        },
        { $sort: { productCount: -1, totalSales: -1 } },
        { $limit: 4 },
      ])
      .toArray();

    const sellerObjectIds = creators
      .map((c) => c._id)
      .filter((id) => ObjectId.isValid(id))
      .map((id) => new ObjectId(id));

    const sellerUsers = sellerObjectIds.length
      ? await db
          .collection('user')
          .find({ _id: { $in: sellerObjectIds } })
          .project({ name: 1, storeName: 1, image: 1, primaryCategory: 1 })
          .toArray()
      : [];

    const sellerUserMap = new Map(
      sellerUsers.map((u) => [u._id.toString(), u])
    );

    const data = creators.map((creator) => {
      const userDoc = sellerUserMap.get(creator._id);
      return {
        sellerId: creator._id,
        sellerName: userDoc?.storeName || userDoc?.name || creator.sellerName,
        productCount: creator.productCount,
        totalSales: creator.totalSales,
        primaryCategory: userDoc?.primaryCategory || creator.primaryCategory,
        avatar: userDoc?.image || null,
      };
    });

    return res.status(200).json({
      success: true,
      data,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch featured creators',
      error: error.message,
    });
  }
});

// Public Creator Storefront API (safe public profile + paginated approved products)
router.get('/creators/:sellerId', async (req, res) => {
  try {
    const { sellerId } = req.params;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(20, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const db = await connectDB();

    const userQuery = ObjectId.isValid(sellerId)
      ? { _id: new ObjectId(sellerId) }
      : null;

    const [sellerDoc, productAgg] = await Promise.all([
      userQuery
        ? db.collection('user').findOne(userQuery, {
            projection: {
              name: 1,
              storeName: 1,
              image: 1,
              bio: 1,
              primaryCategory: 1,
              isVerifiedSeller: 1,
              portfolioUrl: 1,
              createdAt: 1,
            },
          })
        : Promise.resolve(null),
      db
        .collection('products')
        .aggregate([
          { $match: { sellerId, status: 'Approved' } },
          {
            $facet: {
              stats: [
                {
                  $group: {
                    _id: null,
                    totalProducts: { $sum: 1 },
                    totalSales: { $sum: { $ifNull: ['$totalSales', 0] } },
                    ratedSum: {
                      $sum: { $cond: [{ $gt: ['$totalReviews', 0] }, '$rating', 0] },
                    },
                    ratedCount: {
                      $sum: { $cond: [{ $gt: ['$totalReviews', 0] }, 1, 0] },
                    },
                    firstSellerName: { $first: '$sellerName' },
                    firstCategory: { $first: '$category' },
                    firstCreatedAt: { $first: '$createdAt' },
                  },
                },
              ],
              items: [
                { $sort: { totalSales: -1, createdAt: -1 } },
                { $skip: (page - 1) * limit },
                { $limit: limit },
              ],
            },
          },
        ])
        .toArray(),
    ]);

    const facet = productAgg[0] || {};
    const statsRow = facet.stats?.[0] || null;
    const products = facet.items || [];
    const total = statsRow?.totalProducts || 0;

    if (!sellerDoc && total === 0) {
      return res.status(404).json({
        success: false,
        message: 'Creator store not found.',
      });
    }

    const totalSales = Number(statsRow?.totalSales || 0);
    const averageRating =
      statsRow?.ratedCount > 0
        ? Number((statsRow.ratedSum / statsRow.ratedCount).toFixed(1))
        : 0;

    const fallbackName = statsRow?.firstSellerName || 'PixelMart Creator';

    return res.status(200).json({
      success: true,
      data: {
        creator: {
          sellerId,
          storeName: sellerDoc?.storeName || sellerDoc?.name || fallbackName,
          ownerName: sellerDoc?.name || fallbackName,
          image: sellerDoc?.image || null,
          bio: sellerDoc?.bio || '',
          primaryCategory:
            sellerDoc?.primaryCategory || statsRow?.firstCategory || '',
          isVerifiedSeller: Boolean(sellerDoc?.isVerifiedSeller ?? true),
          portfolioUrl: sellerDoc?.portfolioUrl || '',
          joinedAt: sellerDoc?.createdAt || statsRow?.firstCreatedAt || null,
          stats: {
            totalProducts: total,
            totalSales,
            averageRating,
          },
        },
        products,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.max(1, Math.ceil(total / limit)),
        },
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to load creator storefront.',
      error: error.message,
    });
  }
});

// Public Products API (search, filter, sort, pagination)
router.get('/', async (req, res) => {
  try {
    const db = await connectDB();
    const collection = db.collection('products');

    const {
      search = '',
      category = '',
      fileType = '',
      minPrice = '',
      maxPrice = '',
      rating = '',
      sort = 'newest',
      page = '1',
      limit = '9',
    } = req.query;

    const currentPage = Math.max(1, parseInt(page, 10) || 1);
    const pageSize = Math.min(50, Math.max(1, parseInt(limit, 10) || 9));
    const skip = (currentPage - 1) * pageSize;

    const matchStage = { status: 'Approved' };

    const trimmedSearch = String(search).trim().slice(0, 100);
    if (trimmedSearch) {
      const regex = new RegExp(escapeRegex(trimmedSearch), 'i');
      matchStage.$or = [
        { name: regex },
        { shortDescription: regex },
        { fullDescription: regex },
        { tags: regex },
        { category: regex },
        { sellerName: regex },
      ];
    }

    if (category && category !== 'All') {
      matchStage.category = String(category).trim();
    }

    if (fileType && fileType !== 'All') {
      matchStage.fileType = String(fileType).trim();
    }

    if (rating !== '' && !Number.isNaN(Number(rating))) {
      const minRating = Number(rating);
      if (minRating > 0) {
        matchStage.rating = { $gte: minRating };
      }
    }

    const priceFilter = {};
    if (minPrice !== '' && !Number.isNaN(Number(minPrice))) {
      priceFilter.$gte = Number(minPrice);
    }
    if (maxPrice !== '' && !Number.isNaN(Number(maxPrice))) {
      priceFilter.$lte = Number(maxPrice);
    }

    let sortStage = { createdAt: -1 };
    if (sort === 'price_asc') {
      sortStage = { effectivePrice: 1, createdAt: -1 };
    } else if (sort === 'price_desc') {
      sortStage = { effectivePrice: -1, createdAt: -1 };
    } else if (sort === 'popular') {
      sortStage = { totalSales: -1, createdAt: -1 };
    }

    const pipeline = [
      { $match: matchStage },
      {
        $addFields: {
          effectivePrice: { $ifNull: ['$discountPrice', '$price'] },
        },
      },
      ...(Object.keys(priceFilter).length > 0
        ? [{ $match: { effectivePrice: priceFilter } }]
        : []),
      {
        $facet: {
          items: [
            { $sort: sortStage },
            { $skip: skip },
            { $limit: pageSize },
          ],
          totalCount: [{ $count: 'count' }],
        },
      },
    ];

    const [facetResult, filterFacets] = await Promise.all([
      collection.aggregate(pipeline).toArray(),
      collection
        .aggregate([
          { $match: { status: 'Approved' } },
          {
            $group: {
              _id: null,
              categories: { $addToSet: '$category' },
              fileTypes: { $addToSet: '$fileType' },
            },
          },
        ])
        .toArray(),
    ]);

    const items = facetResult[0]?.items || [];
    const total = facetResult[0]?.totalCount?.[0]?.count || 0;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const dbCategories = filterFacets[0]?.categories || [];
    const categories = Array.from(
      new Set([...MARKETPLACE_CATEGORIES, ...dbCategories])
    ).sort();
    const fileTypes = (filterFacets[0]?.fileTypes || []).sort();

    return res.status(200).json({
      success: true,
      data: items,
      pagination: {
        total,
        page: currentPage,
        limit: pageSize,
        totalPages,
      },
      filters: {
        categories,
        fileTypes,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch products',
      error: error.message,
    });
  }
});

// Product Details API
router.get('/:id', async (req, res) => {
  try {
    const db = await connectDB();
    const { id } = req.params;

    const query = ObjectId.isValid(id)
      ? { _id: new ObjectId(id), status: 'Approved' }
      : { slug: id, status: 'Approved' };

    const product = await db.collection('products').findOne(query);

    if (!product) {
      return res.status(404).json({
        success: false,
        message: 'Product not found',
      });
    }

    const rawReviews = await db
      .collection('reviews')
      .find({ productId: product._id.toString() })
      .sort({ createdAt: -1 })
      .toArray();

    const reviews = await attachReviewerImages(db, rawReviews);

    return res.status(200).json({
      success: true,
      data: {
        ...product,
        reviews,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch product details',
      error: error.message,
    });
  }
});

export default router;
