import { ObjectId } from 'mongodb';

// Find a coupon embedded in Admin user documents by uppercase code
export async function findCouponByCode(db, rawCode) {
  const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
  if (!code) return null;

  const adminUser = await db.collection('user').findOne(
    {
      role: 'Admin',
      'coupons.code': code,
    },
    {
      projection: { _id: 1, coupons: 1 },
    }
  );

  if (!adminUser || !Array.isArray(adminUser.coupons)) return null;
  const coupon = adminUser.coupons.find((c) => c.code === code);
  if (!coupon) return null;

  return { adminUserId: adminUser._id, coupon };
}

// Validate a coupon server-side against expiry, usage limits, min order, and buyer reuse
export async function validateCouponForBuyer({
  db,
  buyerId,
  buyerEmail,
  code,
  orderTotal,
}) {
  const cleanCode = typeof code === 'string' ? code.trim().toUpperCase() : '';
  if (!cleanCode) {
    return { valid: false, message: 'Please enter a coupon code.' };
  }

  const found = await findCouponByCode(db, cleanCode);
  if (!found) {
    return { valid: false, message: 'Invalid coupon code.' };
  }

  const { adminUserId, coupon } = found;

  if (!coupon.isActive) {
    return { valid: false, message: 'This coupon is currently inactive.' };
  }

  if (coupon.expiresAt && new Date(coupon.expiresAt) <= new Date()) {
    return { valid: false, message: 'This coupon has expired.' };
  }

  if (
    typeof coupon.usageLimit === 'number' &&
    coupon.usedCount >= coupon.usageLimit
  ) {
    return { valid: false, message: 'This coupon has reached its usage limit.' };
  }

  const minOrder = Number(coupon.minOrderAmount) || 0;
  if (orderTotal < minOrder) {
    return {
      valid: false,
      message: `Minimum order of $${minOrder.toFixed(2)} is required for this coupon.`,
    };
  }

  const buyerQuery = ObjectId.isValid(buyerId)
    ? { _id: new ObjectId(buyerId) }
    : { email: buyerEmail };
  const buyerDoc = await db
    .collection('user')
    .findOne(buyerQuery, { projection: { usedCoupons: 1 } });

  if (
    Array.isArray(buyerDoc?.usedCoupons) &&
    buyerDoc.usedCoupons.includes(cleanCode)
  ) {
    return {
      valid: false,
      message: 'You have already used this coupon.',
    };
  }

  let discount = 0;
  if (coupon.discountType === 'percent') {
    discount = (orderTotal * Number(coupon.discountValue || 0)) / 100;
    if (
      typeof coupon.maxDiscountAmount === 'number' &&
      coupon.maxDiscountAmount > 0
    ) {
      discount = Math.min(discount, coupon.maxDiscountAmount);
    }
  } else {
    discount = Number(coupon.discountValue || 0);
  }

  // Keep final payable amount at least $0.50 for Stripe checkout
  const maxAllowedDiscount = Math.max(0, Number((orderTotal - 0.5).toFixed(2)));
  const couponDiscount = Number(
    Math.min(Math.max(0, discount), maxAllowedDiscount).toFixed(2)
  );
  const finalAmount = Number(Math.max(0.5, orderTotal - couponDiscount).toFixed(2));

  return {
    valid: true,
    adminUserId,
    coupon,
    code: cleanCode,
    couponDiscount,
    finalAmount,
  };
}
