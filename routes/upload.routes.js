import express from 'express';
import multer from 'multer';

const router = express.Router();

const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024;

// Store uploaded file in memory for forwarding to ImgBB
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE_BYTES },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_MIME_TYPES.has(file.mimetype)) {
      return cb(new Error('Only JPG, PNG, and WEBP images are allowed.'));
    }
    return cb(null, true);
  },
});

// ImgBB Image Upload API
router.post('/', (req, res) => {
  upload.single('image')(req, res, async (uploadErr) => {
    if (uploadErr) {
      return res.status(400).json({
        success: false,
        message: uploadErr.message || 'Invalid image upload request.',
      });
    }

    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: 'No image file provided.',
      });
    }

    const apiKey = process.env.IMGBB_API_KEY;
    if (!apiKey) {
      return res.status(500).json({
        success: false,
        message: 'Image upload service is not configured.',
      });
    }

    try {
      const form = new FormData();
      form.append('image', req.file.buffer.toString('base64'));

      const imgbbRes = await fetch(
        `https://api.imgbb.com/1/upload?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          body: form,
        }
      );

      const imgbbJson = await imgbbRes.json();
      if (!imgbbRes.ok || !imgbbJson.success || !imgbbJson.data?.url) {
        return res.status(502).json({
          success: false,
          message: 'Failed to upload image to ImgBB.',
        });
      }

      return res.status(200).json({
        success: true,
        message: 'Image uploaded successfully.',
        data: {
          url: imgbbJson.data.url,
        },
      });
    } catch (error) {
      return res.status(500).json({
        success: false,
        message: 'Image upload failed.',
        error: error.message,
      });
    }
  });
});

export default router;
