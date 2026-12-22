import { betterAuth } from 'better-auth';
import { mongodbAdapter } from 'better-auth/adapters/mongodb';
import { connectDB, getClient } from '../db/connectDB.js';

let authInstance = null;

// Build allowed origins for Better Auth CSRF & cross-origin cookies
function getTrustedOrigins() {
  const envOrigins = process.env.CLIENT_URL
    ? process.env.CLIENT_URL.split(',').map((u) => u.trim()).filter(Boolean)
    : [];

  return Array.from(
    new Set([
      'http://localhost:3000',
      'https://pixelmart-pro.vercel.app',
      'https://server-pixelmart-pro.vercel.app',
      ...envOrigins,
    ])
  );
}

// Lazily initialize Better Auth after MongoDB Atlas connects
export async function getAuth() {
  if (authInstance) return authInstance;

  const db = await connectDB();
  const client = getClient();

  const googleClientId = process.env.GOOGLE_CLIENT_ID;
  const googleClientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const hasGoogle = Boolean(googleClientId && googleClientSecret);

  const isHttpsProd =
    process.env.NODE_ENV === 'production' ||
    process.env.VERCEL === '1' ||
    (process.env.BETTER_AUTH_URL || '').startsWith('https://');

  authInstance = betterAuth({
    database: mongodbAdapter(db, { client }),
    secret: process.env.BETTER_AUTH_SECRET,
    baseURL: process.env.BETTER_AUTH_URL || 'http://localhost:5000',
    trustedOrigins: getTrustedOrigins(),
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 6,
      requireEmailVerification: false,
    },
    ...(hasGoogle
      ? {
          socialProviders: {
            google: {
              clientId: googleClientId,
              clientSecret: googleClientSecret,
            },
          },
        }
      : {}),
    user: {
      additionalFields: {
        role: {
          type: 'string',
          defaultValue: 'Buyer',
          input: false,
        },
        status: {
          type: 'string',
          defaultValue: 'Active',
          input: false,
        },
      },
    },
    advanced: {
      useSecureCookies: isHttpsProd,
      defaultCookieAttributes: {
        sameSite: isHttpsProd ? 'none' : 'lax',
        secure: isHttpsProd,
      },
    },
  });

  return authInstance;
}
