import { ObjectId } from 'mongodb';
import { fromNodeHeaders } from 'better-auth/node';
import { connectDB } from '../db/connectDB.js';
import { getAuth } from '../utils/auth.js';

// Verify Better Auth session and attach authoritative user from MongoDB
export async function verifyToken(req, res, next) {
  try {
    const auth = await getAuth();
    const session = await auth.api.getSession({
      headers: fromNodeHeaders(req.headers),
    });

    if (!session || !session.user) {
      return res.status(401).json({
        success: false,
        message: 'Unauthorized: Please login to continue.',
      });
    }

    const db = await connectDB();
    const userId = session.user.id;
    const query = ObjectId.isValid(userId)
      ? { _id: new ObjectId(userId) }
      : { email: session.user.email };

    const dbUser = await db.collection('user').findOne(query);
    if (!dbUser) {
      return res.status(401).json({
        success: false,
        message: 'Unauthorized: User account not found.',
      });
    }

    if (dbUser.status === 'Blocked') {
      return res.status(403).json({
        success: false,
        message: 'Forbidden: Your account has been blocked.',
      });
    }

    req.user = {
      id: dbUser._id.toString(),
      name: dbUser.name,
      email: dbUser.email,
      image: dbUser.image || null,
      role: dbUser.role || 'Buyer',
      status: dbUser.status || 'Active',
    };

    return next();
  } catch (error) {
    return res.status(401).json({
      success: false,
      message: 'Unauthorized: Invalid or expired session.',
      error: error.message,
    });
  }
}

// Generic role-checking middleware factory
export function verifyRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: 'Unauthorized: Authentication required.',
      });
    }

    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: `Forbidden: Requires ${allowedRoles.join(' or ')} role.`,
      });
    }

    return next();
  };
}

export const verifyAdmin = verifyRole('Admin');
export const verifySeller = verifyRole('Seller');
export const verifyBuyer = verifyRole('Buyer');
