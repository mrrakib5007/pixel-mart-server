import 'dotenv/config';
import { ObjectId } from 'mongodb';
import { connectDB } from '../db/connectDB.js';
import { getAuth } from './auth.js';
import { ensureProductsSeeded } from './seedProducts.js';

// Create or update a Better Auth user with explicit role and profile fields
async function ensureAccount({ email, password, name, role, profileFields = {} }) {
  const db = await connectDB();
  const auth = await getAuth();
  const normalizedEmail = email.trim().toLowerCase();

  let userDoc = await db.collection('user').findOne({ email: normalizedEmail });

  if (!userDoc) {
    await auth.api.signUpEmail({
      body: {
        name,
        email: normalizedEmail,
        password,
        image: profileFields.image || 'https://i.ibb.co/ycfgs7BG/profile.jpg',
      },
    });
    userDoc = await db.collection('user').findOne({ email: normalizedEmail });
  }

  if (!userDoc) {
    throw new Error(`Failed to create or locate user: ${normalizedEmail}`);
  }

  const now = new Date();
  await db.collection('user').updateOne(
    { _id: userDoc._id },
    {
      $set: {
        name,
        role,
        status: 'Active',
        ...profileFields,
        updatedAt: now,
      },
    }
  );

  return {
    id: userDoc._id.toString(),
    email: normalizedEmail,
    name,
    role,
  };
}

// Create an Approved sellerApplications record for seeded sellers
async function ensureSellerApplication(db, seller, category, description) {
  const existing = await db
    .collection('sellerApplications')
    .findOne({ userId: seller.id });

  if (existing) {
    await db.collection('sellerApplications').updateOne(
      { _id: existing._id },
      { $set: { status: 'Approved', storeName: seller.name, updatedAt: new Date() } }
    );
    return;
  }

  const now = new Date();
  await db.collection('sellerApplications').insertOne({
    userId: seller.id,
    applicantName: seller.name,
    applicantEmail: seller.email,
    storeName: seller.name,
    primaryCategory: category,
    storeDescription: description,
    portfolioUrl: 'https://pixelmart-pro.vercel.app',
    contactPhone: '+880 1711-000100',
    status: 'Approved',
    rejectionReason: null,
    reviewedBy: 'seed-admin',
    reviewedAt: now,
    createdAt: now,
    updatedAt: now,
  });
}

async function runSeed() {
  const db = await connectDB();
  await ensureProductsSeeded(db);

  const sellerPassword = process.env.SEED_SELLER_PASSWORD || 'Seller@123456';
  const adminPassword = process.env.SEED_ADMIN_PASSWORD || 'Admin@112233';

  // 1. Create Seller 1 (12 products)
  const seller1 = await ensureAccount({
    email: 'seller1@pixelmart.com',
    password: sellerPassword,
    name: 'GrowthPulse Studio',
    role: 'Seller',
    profileFields: {
      storeName: 'GrowthPulse Studio',
      primaryCategory: 'Marketing & Sales',
      bio: 'Verified creator studio building marketing automation, SaaS templates, and developer tools.',
      phone: '+880 1711-000101',
      country: 'Bangladesh',
      image: 'https://i.ibb.co/ycfgs7BG/profile.jpg',
      isVerifiedSeller: true,
    },
  });

  // 2. Create Seller 2 (8 products)
  const seller2 = await ensureAccount({
    email: 'seller2@pixelmart.com',
    password: sellerPassword,
    name: 'CloudVault Digital',
    role: 'Seller',
    profileFields: {
      storeName: 'CloudVault Digital',
      primaryCategory: 'AI & Design',
      bio: 'Curated AI subscriptions, creative software licenses, and security toolkits.',
      phone: '+880 1711-000202',
      country: 'Bangladesh',
      image: 'https://i.ibb.co/ycfgs7BG/profile.jpg',
      isVerifiedSeller: true,
    },
  });

  // 3. Create Admin account
  const admin = await ensureAccount({
    email: 'admin@pixelmart.com',
    password: adminPassword,
    name: 'PixelMart Admin',
    role: 'Admin',
    profileFields: {
      bio: 'Platform Administrator for PixelMart.',
      country: 'Bangladesh',
      image: 'https://i.ibb.co/ycfgs7BG/profile.jpg',
    },
  });

  await Promise.all([
    ensureSellerApplication(
      db,
      seller1,
      'Marketing & Sales',
      'Verified creator studio building marketing automation, SaaS templates, and developer tools.'
    ),
    ensureSellerApplication(
      db,
      seller2,
      'AI & Design',
      'Curated AI subscriptions, creative software licenses, and security toolkits.'
    ),
  ]);

  // 4. Assign 12 products to Seller 1 and 8 products to Seller 2
  const products = await db
    .collection('products')
    .find({})
    .sort({ createdAt: 1, _id: 1 })
    .toArray();

  const first12Ids = products.slice(0, 12).map((p) => new ObjectId(p._id));
  const next8Ids = products.slice(12, 20).map((p) => new ObjectId(p._id));

  if (first12Ids.length > 0) {
    await db.collection('products').updateMany(
      { _id: { $in: first12Ids } },
      {
        $set: {
          sellerId: seller1.id,
          sellerName: seller1.name,
          updatedAt: new Date(),
        },
      }
    );
  }

  if (next8Ids.length > 0) {
    await db.collection('products').updateMany(
      { _id: { $in: next8Ids } },
      {
        $set: {
          sellerId: seller2.id,
          sellerName: seller2.name,
          updatedAt: new Date(),
        },
      }
    );
  }

  console.log('Seeded accounts:', {
    seller1: seller1.email,
    seller2: seller2.email,
    admin: admin.email,
    seller1Products: first12Ids.length,
    seller2Products: next8Ids.length,
  });
}

runSeed()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('Seed failed:', err);
    process.exit(1);
  });
