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
      .limit(8)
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

    const avatars = [
      '/images/creators/creator-1.png',
      '/images/creators/creator-2.png',
      '/images/creators/creator-3.png',
      '/images/creators/creator-4.png',
    ];

    const data = creators.map((creator, idx) => ({
      sellerId: creator._id,
      sellerName: creator.sellerName,
      productCount: creator.productCount,
      totalSales: creator.totalSales,
      primaryCategory: creator.primaryCategory,
      avatar: avatars[idx % avatars.length],
    }));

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

    const reviews = await db
      .collection('reviews')
      .find({ productId: product._id.toString() })
      .sort({ createdAt: -1 })
      .toArray();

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
