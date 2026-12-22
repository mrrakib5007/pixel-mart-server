# PixelMart - Digital Product Marketplace (Server)

## Project Overview & Purpose
**PixelMart** is a multi-vendor digital product marketplace where independent creators (Sellers) publish and sell digital assets while customers (Buyers) discover, purchase, review, and instantly download verified products.

This repository contains the **Express.js & Native MongoDB backend API** for PixelMart.

## Live URLs
- **Backend API (Server):** https://server-pixelmart-pro.vercel.app
- **Live Website (Client):** https://pixelmart-pro.vercel.app

## Key Features
- **Authentication & RBAC (`Buyer`, `Seller`, `Admin`):**
  - Better Auth mounted at `/api/auth/*splat` with the native MongoDB Adapter (`role: "Buyer"` and `status: "Active"` enforced server-side).
  - Supports Email/Password and Google OAuth, with zero client-trusted roles or IDs.
- **Public Catalog, Search, Filter, Sort & Pagination (`routes/product.routes.js`):**
  - `GET /api/products` combines regex/text search, category/price/rating/fileType filters, sorting, and pagination using MongoDB indexes.
  - Dedicated endpoints for 6 Featured Products (`/featured`), 10 Categories with live counts (`/categories`), Featured Creators (`/creators`, `/creators/:sellerId`), and Verified Reviews (`/reviews`).
- **Stripe Payments & Coupon System (`routes/order.routes.js`, `routes/payment.routes.js`, `utils/stripe.js`, `utils/coupon.js`):**
  - Server-side price, ownership, and coupon validation (`POST /api/orders/validate-coupon`, `POST /api/orders/checkout`).
  - Stripe session verification (`POST /api/payments/verify`) and raw-body webhook (`POST /api/payments/webhook`) with idempotent order fulfillment and sales counting.
- **Role-Based Dashboard APIs (`routes/buyer.routes.js`, `routes/seller.routes.js`, `routes/admin.routes.js`):**
  - MongoDB Aggregation Pipelines for Buyer, Seller (90% net / 10% commission), and Admin analytics.
  - Buyer Wishlist (`user.wishlist`), verified-purchase-only Reviews, Seller Applications, Product moderation, Embedded Coupons (`user.coupons` & `user.usedCoupons`), and Contact Support Inbox (`routes/contact.routes.js`).
- **AI Product Recommendations & Image Uploads (`routes/ai.routes.js`, `routes/upload.routes.js`):**
  - Gemini AI recommender (`POST /api/ai/recommend`) using env-secured `GEMINI_API_KEY`.
  - ImgBB image upload (`POST /api/upload`) using `multer` memory storage and `IMGBB_API_KEY`.

## How Better Auth Authentication Is Verified by the Express Backend
1. **Session Issuance:** Better Auth (`utils/auth.js`) is initialized with `mongodbAdapter(db)` and issues HTTP-only session cookies (`credentials: "include"` across `allowedOrigins`).
2. **Token/Session Verification (`middleware/auth.middleware.js`):**
   - `verifyToken` calls `auth.api.getSession({ headers: fromNodeHeaders(req.headers) })` to validate the incoming session cookie/token directly against Better Auth and MongoDB.
   - If the session is missing or expired, Express returns `401 Unauthorized`.
   - `verifyToken` also checks `user.status`: if the user is `Blocked`, Express returns `403 Forbidden` and blocks all authenticated actions.
   - Authenticated `req.user` (`id`, `name`, `email`, `role`, `status`) is attached strictly from the verified session - never from request body/params.
3. **Role & Ownership Guards:**
   - `verifyAdmin`, `verifySeller`, and `verifyBuyer` (via `verifyRole(...)`) enforce RBAC on `/api/admin/*`, `/api/seller/*`, `/api/buyer/*`, and `/api/orders/*`.
   - Seller and Buyer mutations additionally verify resource ownership (`sellerId === req.user.id` or `buyerId === req.user.id`).

## NPM Packages Used
### Dependencies
- `express` (`5.3.0`) - REST API framework
- `mongodb` (`7.10.1`) - Native MongoDB Atlas driver (`ServerApiVersion.v1`)
- `better-auth` (`1.7.31`) - Authentication & session management with MongoDB Adapter
- `stripe` (`23.4.0`) - Stripe Checkout & Webhook verification
- `multer` (`2.5.0`) - Multipart image upload handling
- `cors` (`2.8.6`) - Cross-origin resource sharing
- `dotenv` (`18.0.10`) - Environment variable management

### DevDependencies
- `nodemon` (`3.1.14`) - Development auto-restart

## Local Setup
1. Install dependencies:
   ```bash
   npm install
   ```
2. Configure `server/.env` with `PORT`, `CLIENT_URL`, `MONGODB_URI`, `DB_NAME`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `IMGBB_API_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_PUBLISHABLE_KEY`, `STRIPE_WEBHOOK_SECRET`, and `GEMINI_API_KEY`.
3. Start the server:
   ```bash
   npm run dev
   ```
