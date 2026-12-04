require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const mysql = require('mysql2/promise');
const createOrdersRouter = require('./orders');
const createOrderEmailService = require('./order-emails');

const app = express();
app.use(cors());
app.use(express.json());

// ---------- uploads folder ----------
const UPLOAD_DIR = path.join(__dirname, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
app.use('/uploads', express.static(UPLOAD_DIR));

const EXT = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => {
      // extension comes from the mimetype, never from the user's file name
      const name = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${EXT[file.mimetype]}`;
      cb(null, name);
    },
  }),
  limits: { fileSize: 5 * 1024 * 1024, files: 10 }, // 5 MB per file, 10 files per request
  fileFilter: (req, file, cb) => {
    if (EXT[file.mimetype]) return cb(null, true);
    const err = new Error('Only JPG, PNG, WEBP or GIF images are allowed');
    err.status = 400;
    cb(err);
  },
});

// "/uploads/abc.jpg" -> delete that file. Ignores anything outside /uploads and missing files.
async function deleteImage(imageUrl) {
  if (!imageUrl || !imageUrl.startsWith('/uploads/')) return;
  const file = path.join(UPLOAD_DIR, path.basename(imageUrl));
  try {
    await fs.promises.unlink(file);
  } catch (e) {
    if (e.code !== 'ENOENT')
      console.error('Could not delete image:', e.message);
  }
}

// ---------- database ----------
const pool = mysql.createPool({
  host: process.env.DB_HOST,
  port: process.env.DB_PORT,
  user: process.env.DB_USERNAME,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_DATABASE,
  waitForConnections: true,
  connectionLimit: 10,
  ssl: { rejectUnauthorized: false },
});
app.get('/api/db-status', async (req, res) => {
  const started = Date.now();
  let conn;
  try {
    conn = await pool.getConnection();
    const [rows] = await conn.query(
      'SELECT 1 AS ok, VERSION() AS version, DATABASE() AS db',
    );
    res.json({
      connected: true,
      database: rows[0].db,
      mysqlVersion: rows[0].version,
      responseTimeMs: Date.now() - started,
    });
  } catch (err) {
    res.status(500).json({
      connected: false,
      error: err.code || 'UNKNOWN',
      message: err.message,
      responseTimeMs: Date.now() - started,
    });
  } finally {
    if (conn) conn.release();
  }
});
// ---------- helpers ----------
// Protects write routes. Set ADMIN_TOKEN in .env and send: Authorization: Bearer <token>
function requireAdmin(req, res, next) {
  const token = process.env.ADMIN_TOKEN;
  if (!token) return next(); // no token configured = open (dev only)
  const header = req.headers.authorization || '';
  if (header === `Bearer ${token}`) return next();
  res.status(401).json({ error: 'Unauthorized' });
}

app.use(
  '/api/orders',
  createOrdersRouter(pool, requireAdmin, createOrderEmailService()),
);

function validate(body, partial = false) {
  const errors = [];
  if (!partial || body.name !== undefined) {
    if (!body.name || !String(body.name).trim())
      errors.push('name is required');
  }
  if (!partial || body.price !== undefined) {
    const p = Number(body.price);
    if (
      body.price === undefined ||
      body.price === '' ||
      Number.isNaN(p) ||
      p < 0
    )
      errors.push('price must be a number >= 0');
  }
  if (!partial || body.discount !== undefined) {
    if (body.discount !== '' && body.discount != null) {
      const d = Number(body.discount);
      if (Number.isNaN(d) || d < 0)
        errors.push('discount must be a number >= 0');
    }
  }
  if (!partial || body.sizes !== undefined) {
    const sizes = parseSizes(body.sizes);
    if (sizes === null)
      errors.push(
        'sizes must be a list like 39,40,41 (max 20 sizes, each up to 10 characters)',
      );
    else if (sizes.length === 0) errors.push('at least one size is required');
  }
  if (body.category_id !== undefined) {
    const categoryId = parseCategoryId(body.category_id);
    if (categoryId.error) errors.push(categoryId.error);
  }
  return errors;
}

function parseCategoryId(value) {
  if (value === undefined) return { value: undefined, error: null };
  if (value === null || value === '') return { value: null, error: null };
  if (typeof value !== 'string' && typeof value !== 'number')
    return {
      value: undefined,
      error: 'category_id must be a positive integer or null',
    };
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1)
    return {
      value: undefined,
      error: 'category_id must be a positive integer or null',
    };
  return { value: id, error: null };
}

function validateCategory(body, partial = false) {
  const errors = [];
  if (!partial || body.name !== undefined) {
    if (typeof body.name !== 'string' || !body.name.trim())
      errors.push('name is required');
    else if (body.name.trim().length > 150)
      errors.push('name must be 150 characters or fewer');
  }
  for (const field of ['tagline']) {
    if (
      body[field] !== undefined &&
      body[field] !== null &&
      typeof body[field] !== 'string'
    )
      errors.push(`${field} must be a string or null`);
  }
  return errors;
}

// Accepts "39,40,41", ["39","40"], '["39","40"]' or repeated form fields.
// Returns a clean, de-duplicated, sorted array of strings, or null if invalid.
function parseSizes(input) {
  if (input === undefined || input === null || input === '') return [];
  let list = input;
  if (typeof list === 'string') {
    const t = list.trim();
    if (t.startsWith('[')) {
      try {
        list = JSON.parse(t);
      } catch {
        return null;
      }
    } else {
      list = t.split(',');
    }
  }
  if (!Array.isArray(list)) return null;
  const out = [...new Set(list.map((s) => String(s).trim()).filter(Boolean))];
  if (out.length > 20 || out.some((s) => s.length > 10)) return null;
  return out.sort((a, b) => {
    const x = Number(a);
    const y = Number(b);
    return !Number.isNaN(x) && !Number.isNaN(y) ? x - y : a.localeCompare(b);
  });
}

function parseImageUrls(value) {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (Array.isArray(value))
    return value.filter((url) => typeof url === 'string');
  return [];
}

function getUploadedImages(req) {
  return (req.files || []).map((file) => `/uploads/${file.filename}`);
}

async function deleteImages(imageUrls) {
  await Promise.all([...new Set(imageUrls)].map(deleteImage));
}

// Makes sure "sizes" and "images" always come back to the frontend as arrays.
function toProduct(row) {
  let sizes = row.sizes;
  if (typeof sizes === 'string') {
    try {
      sizes = JSON.parse(sizes);
    } catch {
      sizes = [];
    }
  }
  return {
    ...row,
    sizes: Array.isArray(sizes) ? sizes : [],
    images: parseImageUrls(row.images),
  };
}

async function getProductById(id) {
  const [rows] = await pool.query(
    `SELECT products.*, categories.name AS category_name
     FROM products
     LEFT JOIN categories ON categories.id = products.category_id
     WHERE products.id = ? AND products.is_active = 1`,
    [id],
  );
  return rows[0];
}

// ---------- routes ----------
app.get('/api/health', (req, res) => res.json({ ok: true }));

// Category CRUD
app.get('/api/categories', async (req, res, next) => {
  try {
    const [rows] = await pool.query(
      'SELECT id, name, tagline, image FROM categories ORDER BY id DESC',
    );
    res.json(rows);
  } catch (e) {
    next(e);
  }
});

app.get('/api/categories/:id', async (req, res, next) => {
  try {
    const [rows] = await pool.query(
      'SELECT id, name, tagline, image FROM categories WHERE id = ?',
      [req.params.id],
    );
    if (!rows.length)
      return res.status(404).json({ error: 'Category not found' });
    res.json(rows[0]);
  } catch (e) {
    next(e);
  }
});

app.post('/api/categories', upload.single('image'), async (req, res, next) => {
  const uploadedImage = req.file ? `/uploads/${req.file.filename}` : null;
  let imageSaved = false;
  try {
    const errors = validateCategory(req.body);
    if (errors.length) {
      await deleteImage(uploadedImage);
      return res.status(400).json({ errors });
    }
    const [result] = await pool.query(
      'INSERT INTO categories (name, tagline, image) VALUES (?, ?, ?)',
      [
        String(req.body.name).trim(),
        req.body.tagline ?? null,
        uploadedImage,
      ],
    );
    imageSaved = true;
    const [rows] = await pool.query(
      'SELECT id, name, tagline, image FROM categories WHERE id = ?',
      [result.insertId],
    );
    res.status(201).json(rows[0]);
  } catch (e) {
    if (!imageSaved) await deleteImage(uploadedImage);
    next(e);
  }
});

app.put(
  '/api/categories/:id',
  upload.single('image'),
  async (req, res, next) => {
    const uploadedImage = req.file ? `/uploads/${req.file.filename}` : null;
    let imageSaved = false;
    try {
      const errors = validateCategory(req.body, true);
      if (errors.length) {
        await deleteImage(uploadedImage);
        return res.status(400).json({ errors });
      }
      const [existing] = await pool.query(
        'SELECT id, name, tagline, image FROM categories WHERE id = ?',
        [req.params.id],
      );
      if (!existing.length) {
        await deleteImage(uploadedImage);
        return res.status(404).json({ error: 'Category not found' });
      }

      const category = existing[0];
      const image = uploadedImage ?? category.image;
      await pool.query(
        'UPDATE categories SET name = ?, tagline = ?, image = ? WHERE id = ?',
        [
          req.body.name !== undefined ? req.body.name.trim() : category.name,
          req.body.tagline !== undefined ? req.body.tagline : category.tagline,
          image,
          req.params.id,
        ],
      );
      imageSaved = true;
      if (uploadedImage) await deleteImage(category.image);
      const [rows] = await pool.query(
        'SELECT id, name, tagline, image FROM categories WHERE id = ?',
        [req.params.id],
      );
      res.json(rows[0]);
    } catch (e) {
      if (!imageSaved) await deleteImage(uploadedImage);
      next(e);
    }
  },
);

app.delete('/api/categories/:id', async (req, res, next) => {
  try {
    const [result] = await pool.query('DELETE FROM categories WHERE id = ?', [
      req.params.id,
    ]);
    if (!result.affectedRows)
      return res.status(404).json({ error: 'Category not found' });
    res.json({ deleted: true });
  } catch (e) {
    next(e);
  }
});

// List products (supports ?search=, ?category=<name>, ?size=42, ?limit=, & ?offset=)
app.get('/api/products', async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 50, 100);
    const offset = Number(req.query.offset) || 0;
    const where = ['products.is_active = 1'];
    const params = [];
    if (req.query.search) {
      where.push('products.name LIKE ?');
      params.push(`%${req.query.search}%`);
    }
    if (req.query.category) {
      where.push('categories.name = ?');
      params.push(String(req.query.category));
    }
    if (req.query.size) {
      where.push('JSON_CONTAINS(products.sizes, JSON_QUOTE(?))');
      params.push(String(req.query.size));
    }
    const [rows] = await pool.query(
      `SELECT products.*, categories.name AS category_name
       FROM products
       LEFT JOIN categories ON categories.id = products.category_id
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
       ORDER BY products.id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );
    res.json(rows.map(toProduct));
  } catch (e) {
    next(e);
  }
});

// Get one product
app.get('/api/products/:id', async (req, res, next) => {
  try {
    const row = await getProductById(req.params.id);
    if (!row) return res.status(404).json({ error: 'Product not found' });
    res.json(toProduct(row));
  } catch (e) {
    next(e);
  }
});

// Create (multipart/form-data: name, price, discount, sizes, description, repeated images)
app.post(
  '/api/products',
  upload.array('images', 10),
  async (req, res, next) => {
    const newImages = getUploadedImages(req);
    let imagesSaved = false;
    try {
      const errors = validate(req.body);
      if (errors.length) {
        await deleteImages(newImages);
        return res.status(400).json({ errors });
      }
      const { name, price } = req.body;
      const categoryId = parseCategoryId(req.body.category_id).value ?? null;
      if (categoryId !== null) {
        const [categories] = await pool.query(
          'SELECT id FROM categories WHERE id = ?',
          [categoryId],
        );
        if (!categories.length) {
          await deleteImages(newImages);
          return res.status(400).json({ error: 'category_id does not exist' });
        }
      }
      const discount =
        (
          req.body.discount === undefined ||
          req.body.discount === null ||
          req.body.discount === ''
        ) ?
          null
        : req.body.discount;
      const description = req.body.description || null;
      const sizes = parseSizes(req.body.sizes);
      const [result] = await pool.query(
        'INSERT INTO products (name, description, price, discount, sizes, images, category_id, is_active) VALUES (?, ?, ?, ?, ?, ?, ?, 1)',
        [
          String(name).trim(),
          description,
          price,
          discount,
          JSON.stringify(sizes),
          JSON.stringify(newImages),
          categoryId,
        ],
      );
      imagesSaved = true;
      const row = await getProductById(result.insertId);
      if (!row)
        return res
          .status(500)
          .json({ error: 'Product was created but could not be loaded' });
      res.status(201).json(toProduct(row));
    } catch (e) {
      if (!imagesSaved) await deleteImages(newImages); // do not leave orphan files if the insert failed
      next(e);
    }
  },
);

// Update (multipart/form-data; send only the fields to change)
// New "images" files replace the old ones. Send remove_images=true to clear them.
app.put(
  '/api/products/:id',
  upload.array('images', 10),
  async (req, res, next) => {
    const newImages = getUploadedImages(req);
    let imagesSaved = false;
    try {
      const id = Number(req.params.id);
      const errors = validate(req.body, true);
      if (errors.length) {
        await deleteImages(newImages);
        return res.status(400).json({ errors });
      }
      const [existing] = await pool.query(
        'SELECT * FROM products WHERE id = ? AND is_active = 1',
        [id],
      );
      if (!existing.length) {
        await deleteImages(newImages);
        return res.status(404).json({ error: 'Product not found' });
      }

      const cur = existing[0];
      const parsedCategoryId = parseCategoryId(req.body.category_id);
      const categoryId =
        req.body.category_id === undefined ?
          cur.category_id
        : parsedCategoryId.value;
      if (categoryId !== null && categoryId !== undefined) {
        const [categories] = await pool.query(
          'SELECT id FROM categories WHERE id = ?',
          [categoryId],
        );
        if (!categories.length) {
          await deleteImages(newImages);
          return res.status(400).json({ error: 'category_id does not exist' });
        }
      }
      const oldImages = parseImageUrls(cur.images);
      let images = oldImages;
      if (newImages.length) images = newImages;
      else if (req.body.remove_images === 'true') images = [];

      const sizes =
        req.body.sizes !== undefined ?
          parseSizes(req.body.sizes)
        : toProduct(cur).sizes;
      const discount =
        req.body.discount === undefined ? cur.discount
        : req.body.discount === null || req.body.discount === '' ? null
        : req.body.discount;

      await pool.query(
        'UPDATE products SET name=?, description=?, price=?, discount=?, sizes=?, images=?, category_id=? WHERE id=? AND is_active=1',
        [
          req.body.name !== undefined ? String(req.body.name).trim() : cur.name,
          req.body.description !== undefined ?
            req.body.description || null
          : cur.description,
          req.body.price !== undefined ? req.body.price : cur.price,
          discount,
          JSON.stringify(sizes),
          JSON.stringify(images),
          categoryId,
          id,
        ],
      );
      imagesSaved = true;

      // DB updated successfully, now it is safe to remove the old files.
      if (images !== oldImages) await deleteImages(oldImages);

      const row = await getProductById(id);
      res.json(toProduct(row));
    } catch (e) {
      if (!imagesSaved) await deleteImages(newImages);
      next(e);
    }
  },
);

// Soft-delete product
app.delete('/api/products/:id', async (req, res, next) => {
  try {
    const [result] = await pool.query(
      'UPDATE products SET is_active = 0, deleted_at = CURRENT_TIMESTAMP WHERE id = ? AND is_active = 1',
      [req.params.id],
    );
    if (!result.affectedRows)
      return res.status(404).json({ error: 'Product not found' });
    res.json({ deleted: true });
  } catch (e) {
    next(e);
  }
});

// ---------- errors ----------
app.use((req, res) => res.status(404).json({ error: 'Not found' }));
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const msg =
      err.code === 'LIMIT_FILE_SIZE' ?
        'Image must be 5 MB or smaller'
      : err.message;
    return res.status(400).json({ error: msg });
  }
  if (err.status === 400) return res.status(400).json({ error: err.message });
  console.error(err);
  res.status(500).json({ error: 'Server error' });
});

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`API running on http://localhost:${port}`));
