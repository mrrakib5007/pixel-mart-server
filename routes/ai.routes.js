import express from 'express';
import { connectDB } from '../db/connectDB.js';

const router = express.Router();

const STOP_WORDS = new Set([
  'i',
  'a',
  'an',
  'the',
  'for',
  'and',
  'or',
  'to',
  'of',
  'in',
  'on',
  'with',
  'without',
  'need',
  'want',
  'best',
  'good',
  'looking',
  'under',
  'below',
  'less',
  'than',
  'tool',
  'tools',
  'product',
  'products',
]);

// Keyword and price-based fallback if Gemini free tier is temporarily rate-limited
function buildFallbackRecommendations(products, rawQuery) {
  const lowerQuery = rawQuery.toLowerCase();
  const priceMatch = lowerQuery.match(/(?:under|below|max|<)\s*\$?(\d+(?:\.\d+)?)/);
  const maxPrice = priceMatch ? Number(priceMatch[1]) : null;

  const tokens = lowerQuery
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));

  const scored = products.map((p) => {
    const effectivePrice =
      typeof p.discountPrice === 'number' && p.discountPrice < p.price
        ? p.discountPrice
        : p.price;

    if (maxPrice !== null && effectivePrice > maxPrice) {
      return { product: p, score: -1, matchedTerms: [] };
    }

    const nameText = (p.name || '').toLowerCase();
    const catText = (p.category || '').toLowerCase();
    const descText = (p.shortDescription || '').toLowerCase();
    const tagsText = Array.isArray(p.tags) ? p.tags.join(' ').toLowerCase() : '';

    let score = 0;
    const matchedTerms = [];

    for (const token of tokens) {
      let hit = false;
      if (nameText.includes(token)) {
        score += 5;
        hit = true;
      }
      if (tagsText.includes(token)) {
        score += 4;
        hit = true;
      }
      if (catText.includes(token)) {
        score += 3;
        hit = true;
      }
      if (descText.includes(token)) {
        score += 2;
        hit = true;
      }
      if (hit) matchedTerms.push(token);
    }

    score += Math.min((p.totalSales || 0) * 0.1, 1.5);
    score += (p.rating || 0) * 0.2;

    return { product: p, score, matchedTerms };
  });

  const filtered = scored
    .filter((s) => s.score >= 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 4);

  return filtered.map((entry) => ({
    product: entry.product,
    reason:
      entry.matchedTerms.length > 0
        ? `Matches your request for ${entry.matchedTerms.slice(0, 3).join(', ')} in ${entry.product.category}.`
        : `Popular ${entry.product.category} option in our marketplace.`,
  }));
}

// Call Gemini REST API across candidate models
async function queryGeminiModels(prompt, apiKey) {
  const primaryModel = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  const candidates = Array.from(
    new Set([primaryModel, 'gemini-2.5-flash-lite', 'gemini-2.0-flash'])
  );

  for (const model of candidates) {
    try {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:generateContent?key=${encodeURIComponent(apiKey)}`;

      const aiRes = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(9000),
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.3,
            responseMimeType: 'application/json',
          },
        }),
      });

      if (!aiRes.ok) continue;

      const aiJson = await aiRes.json();
      const rawText = aiJson?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      const cleanedJsonText = rawText
        .replace(/^```json\s*/i, '')
        .replace(/^```\s*/i, '')
        .replace(/```$/i, '')
        .trim();

      const parsed = JSON.parse(cleanedJsonText);
      if (parsed && Array.isArray(parsed.recommendations)) {
        return parsed;
      }
    } catch {
      // Try next fallback model
    }
  }

  return null;
}

// AI-Powered Product Recommendation API (Google Gemini + Smart Fallback)
router.post('/recommend', async (req, res) => {
  try {
    const rawQuery = typeof req.body?.query === 'string' ? req.body.query.trim() : '';

    if (rawQuery.length < 3 || rawQuery.length > 300) {
      return res.status(400).json({
        success: false,
        message: 'Please enter a search question between 3 and 300 characters.',
      });
    }

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(503).json({
        success: false,
        message: 'AI recommendation service is not configured on the server.',
      });
    }

    const db = await connectDB();
    const products = await db
      .collection('products')
      .find({ status: 'Approved' })
      .project({
        _id: 1,
        name: 1,
        slug: 1,
        category: 1,
        shortDescription: 1,
        price: 1,
        discountPrice: 1,
        tags: 1,
        fileType: 1,
        rating: 1,
        totalSales: 1,
        thumbnail: 1,
        sellerName: 1,
      })
      .sort({ totalSales: -1, createdAt: -1 })
      .limit(50)
      .toArray();

    if (products.length === 0) {
      return res.status(200).json({
        success: true,
        data: {
          summary: 'No approved products are available in the marketplace yet.',
          recommendations: [],
        },
      });
    }

    const catalog = products.map((p) => ({
      id: p._id.toString(),
      name: p.name,
      category: p.category,
      price:
        typeof p.discountPrice === 'number' && p.discountPrice < p.price
          ? p.discountPrice
          : p.price,
      shortDescription: p.shortDescription,
      tags: Array.isArray(p.tags) ? p.tags.slice(0, 6) : [],
      fileType: p.fileType,
      rating: p.rating || 0,
    }));

    const prompt = [
      'You are the PixelMart Digital Product Marketplace AI assistant.',
      'Recommend up to 4 best matching products strictly from the provided JSON catalog based on the user query.',
      'Never invent product IDs or prices not in the catalog.',
      'Return ONLY valid JSON with this exact shape:',
      '{ "summary": "1 short helpful sentence", "recommendations": [ { "id": "exact_catalog_id", "reason": "1 concise sentence explaining why it fits" } ] }',
      `User query: "${rawQuery}"`,
      `Catalog JSON: ${JSON.stringify(catalog)}`,
    ].join('\n');

    const parsed = await queryGeminiModels(prompt, apiKey);

    if (!parsed) {
      const fallbackMatched = buildFallbackRecommendations(products, rawQuery);
      return res.status(200).json({
        success: true,
        data: {
          summary:
            fallbackMatched.length > 0
              ? 'Here are the best matching digital products for your request.'
              : 'No close matches found in our catalog. Try another keyword.',
          recommendations: fallbackMatched,
        },
      });
    }

    const productMap = new Map(products.map((p) => [p._id.toString(), p]));
    const matched = [];
    const seen = new Set();

    for (const item of parsed.recommendations) {
      const id = typeof item?.id === 'string' ? item.id.trim() : '';
      if (!id || seen.has(id)) continue;
      const product = productMap.get(id);
      if (!product) continue;

      seen.add(id);
      matched.push({
        product,
        reason:
          typeof item.reason === 'string' && item.reason.trim()
            ? item.reason.trim()
            : 'Matches your search criteria.',
      });

      if (matched.length >= 4) break;
    }

    return res.status(200).json({
      success: true,
      data: {
        summary:
          typeof parsed.summary === 'string' && parsed.summary.trim()
            ? parsed.summary.trim()
            : matched.length > 0
            ? 'Here are the best matching digital products for your request.'
            : 'No close matches found in our catalog. Try another keyword.',
        recommendations: matched,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to generate AI recommendations.',
      error: error.message,
    });
  }
});

export default router;
