require('dotenv').config();

const express = require('express');
const mysql = require('mysql2');
const multer = require('multer');
const sharp = require('sharp');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { randomUUID } = crypto;
const session = require('express-session');
const flash = require('connect-flash');
const helmet = require('helmet');
const bcrypt = require('bcryptjs');
const { rateLimit } = require('express-rate-limit');

const app = express();
const isProd = process.env.NODE_ENV === 'production';

// ---------------------------------------------------------------------------
// Configuration: secrets come from the environment, never from source code.
// ---------------------------------------------------------------------------
const requireEnv = (name) => {
    const value = process.env[name];
    if (!value) {
        console.error(`Missing required environment variable: ${name}`);
        process.exit(1);
    }
    return value;
};

const SESSION_SECRET = requireEnv('SESSION_SECRET');
if (SESSION_SECRET.length < 32) {
    console.error('SESSION_SECRET must be at least 32 characters long.');
    process.exit(1);
}

const SESSION_COOKIE_NAME = 'gitsas.sid';
const SESSION_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours of inactivity (rolling)
const BCRYPT_ROUNDS = 12;

// Field limits - keep these in line with your column sizes.
const LIMITS = { username: 50, email: 100, contact: 20, address: 255, aboutMe: 2000 };
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// If the app sits behind a TLS-terminating reverse proxy (needed for secure cookies there)
if (process.env.TRUST_PROXY === '1') {
    app.set('trust proxy', 1);
}

// ---------------------------------------------------------------------------
// Profile picture uploads: validate and convert images before storing them publicly.
// ---------------------------------------------------------------------------
const profilePictureFolder = path.join(__dirname, 'public', 'uploads', 'profile-pictures');
fs.mkdirSync(profilePictureFolder, { recursive: true });

const uploadProfilePicture = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 3 * 1024 * 1024, files: 1, fields: 5, fieldSize: 1024 },
    fileFilter: (req, file, callback) => {
        if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
            return callback(new Error('Only JPG, PNG and WebP pictures are accepted.'));
        }
        callback(null, true);
    }
}).single('profile_picture');

// ---------------------------------------------------------------------------
// Database: pool, credentials from the environment, NO multipleStatements
// (it turns any SQL injection into stacked-query injection).
// Use a dedicated least-privilege MySQL user, not root.
// ---------------------------------------------------------------------------
const db = mysql.createPool({
    host: process.env.DB_HOST || '127.0.0.1',
    user: requireEnv('DB_USER'),
    password: requireEnv('DB_PASSWORD'),
    database: process.env.DB_NAME || 'fypdb',
    waitForConnections: true,
    connectionLimit: 10,
    multipleStatements: false
});

db.getConnection((err, connection) => {
    if (err) {
        console.error('Database connection failed:', err.message);
        process.exit(1);
    }
    connection.release();
    console.log('\x1b[32mConnected to database\x1b[0m');
});

// ---------------------------------------------------------------------------
// Security headers + CSP (per-request nonce for the few inline scripts)
// ---------------------------------------------------------------------------
app.use((req, res, next) => {
    res.locals.cspNonce = crypto.randomBytes(16).toString('base64');
    next();
});

app.use(helmet({
    contentSecurityPolicy: {
        useDefaults: true,
        directives: {
            'default-src': ["'self'"],
            'script-src': ["'self'", 'https://cdn.jsdelivr.net', (req, res) => `'nonce-${res.locals.cspNonce}'`],
            'style-src': ["'self'", 'https://cdn.jsdelivr.net', "'unsafe-inline'"],
            'img-src': ["'self'", 'data:'],
            'font-src': ["'self'", 'https://cdn.jsdelivr.net'],
            'connect-src': ["'self'"],
            'object-src': ["'none'"],
            'base-uri': ["'self'"],
            'form-action': ["'self'"],
            'frame-ancestors': ["'none'"],
            'upgrade-insecure-requests': isProd ? [] : null
        }
    },
    crossOriginEmbedderPolicy: false
}));

app.use(express.static(path.join(__dirname, 'public'), { dotfiles: 'ignore' }));

// Authenticated pages must not be stored by browsers/proxies
app.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
});

app.use(express.urlencoded({ extended: false, limit: '100kb' }));

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------
const sessionCookieOptions = {
    httpOnly: true,
    sameSite: 'lax',
    secure: isProd, // requires HTTPS in production
    path: '/'
};

// NOTE: express-session's default MemoryStore is not meant for production.
// Use a persistent store (e.g. express-mysql-session or connect-redis) when deploying.
app.use(session({
    name: SESSION_COOKIE_NAME,
    secret: SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: { ...sessionCookieOptions, maxAge: SESSION_TTL_MS }
}));

app.use(flash());

// ---------------------------------------------------------------------------
// CSRF protection (synchroniser token stored in the session).
// Every state-changing request must send the token as the `_csrf` form field,
// the `_csrf` query parameter (used by multipart/upload forms) or `X-CSRF-Token`.
// ---------------------------------------------------------------------------
app.use((req, res, next) => {
    if (!req.session.csrfToken) {
        req.session.csrfToken = crypto.randomBytes(32).toString('hex');
    }
    res.locals.csrfToken = req.session.csrfToken;
    next();
});

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const verifyCsrf = (req, res, next) => {
    if (SAFE_METHODS.has(req.method)) return next();

    const supplied = (req.body && req.body._csrf) || req.query._csrf || req.get('x-csrf-token') || '';
    const expected = req.session.csrfToken || '';
    const a = Buffer.from(String(supplied));
    const b = Buffer.from(expected);

    if (b.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b)) {
        return next();
    }
    return res.status(403).send('Invalid or missing CSRF token. Please go back, refresh the page and try again.');
};
app.use(verifyCsrf);

// Setting up EJS
app.set('view engine', 'ejs');

// ---------------------------------------------------------------------------
// Auth middleware
// ---------------------------------------------------------------------------
const checkAuthenticated = (req, res, next) => {
    if (req.session.user) {
        return next();
    }
    req.flash('error', 'Please log in to view this resource');
    res.redirect('/login');
};

// The role is re-read from the database on every admin request, so demoting
// (or deleting) an admin takes effect immediately instead of when their session expires.
const checkAdmin = (req, res, next) => {
    const sessionUser = req.session.user;
    if (!sessionUser) {
        return res.redirect('/login');
    }

    db.query('SELECT role FROM users WHERE id = ?', [sessionUser.id], (err, rows) => {
        if (err) return next(err);

        if (rows.length > 0 && rows[0].role === 'admin') {
            return next();
        }
        req.flash('error', 'Access denied');
        res.redirect('/dashboard');
    });
};

const redirectIfAuthenticated = (req, res, next) => {
    if (req.session && req.session.user) {
        return res.redirect('/dashboard');
    }
    next();
};

// ---------------------------------------------------------------------------
// Input helpers
// ---------------------------------------------------------------------------
const str = (v) => (typeof v === 'string' ? v.trim() : '');

// Validates the user-editable fields shared by registration and profile editing.
// Returns { values, error }.
function cleanUserFields(body) {
    const b = body || {};
    const values = {
        username: str(b.username),
        email: str(b.email),
        contact: str(b.contact),
        home_address: str(b.home_address),
        work_address: str(b.work_address)
    };

    if (!values.username || !values.email || !values.contact || !values.home_address) {
        return { values, error: 'All fields are required.' };
    }
    if (values.username.length > LIMITS.username) {
        return { values, error: `Username must be at most ${LIMITS.username} characters.` };
    }
    if (values.email.length > LIMITS.email || !EMAIL_RE.test(values.email)) {
        return { values, error: 'Please enter a valid email address.' };
    }
    if (values.contact.length > LIMITS.contact) {
        return { values, error: `Contact number must be at most ${LIMITS.contact} characters.` };
    }
    if (values.home_address.length > LIMITS.address || values.work_address.length > LIMITS.address) {
        return { values, error: `Addresses must be at most ${LIMITS.address} characters.` };
    }
    return { values, error: null };
}

// ---------------------------------------------------------------------------
// Passwords: bcrypt. Existing unsalted SHA-256 hashes still work and are
// upgraded to bcrypt transparently the next time that user logs in.
// ---------------------------------------------------------------------------
const LEGACY_SHA256_RE = /^[a-f0-9]{64}$/i;
const DUMMY_HASH = bcrypt.hashSync(randomUUID(), BCRYPT_ROUNDS); // equalises timing for unknown emails

async function verifyPassword(plain, stored) {
    if (typeof stored !== 'string' || !stored) return { ok: false, upgrade: false };

    if (stored.startsWith('$2')) {
        return { ok: await bcrypt.compare(plain, stored), upgrade: false };
    }

    if (LEGACY_SHA256_RE.test(stored)) {
        const digest = crypto.createHash('sha256').update(plain, 'utf8').digest('hex');
        const ok = crypto.timingSafeEqual(Buffer.from(digest), Buffer.from(stored.toLowerCase()));
        return { ok, upgrade: ok };
    }
    return { ok: false, upgrade: false };
}

// ---------------------------------------------------------------------------
// Rate limiting for credential endpoints
// ---------------------------------------------------------------------------
const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    // A failed login is also a 302 redirect, so "success" must mean "was sent to the dashboard";
    // only successful logins are skipped, every failed attempt counts towards the limit.
    skipSuccessfulRequests: true,
    requestWasSuccessful: (req, res) => res.statusCode < 400 && res.getHeader('location') === '/dashboard',
    handler: (req, res) => {
        req.flash('error', 'Too many login attempts. Please try again in 15 minutes.');
        res.redirect('/login');
    }
});

const registerLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) => {
        req.flash('error', 'Too many registration attempts. Please try again later.');
        res.redirect('/register');
    }
});

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
app.get('/', redirectIfAuthenticated, (req, res) => {
    res.render('index', { user: req.session.user, messages: req.flash('success') });
});

app.get('/register', (req, res) => {
    res.render('register', { messages: req.flash('error'), formData: req.flash('formData')[0] });
});

const validateRegistration = (req, res, next) => {
    const { values, error } = cleanUserFields(req.body);
    const password = typeof (req.body || {}).password === 'string' ? req.body.password : '';

    // The password is deliberately never put back into the flashed form data.
    const fail = (message) => {
        req.flash('error', message);
        req.flash('formData', values);
        return res.redirect('/register');
    };

    if (error) return fail(error);
    if (!password) return fail('All fields are required.');
    if (password.length < 8) return fail('Password should be at least 8 characters long');
    if (Buffer.byteLength(password, 'utf8') > 72) return fail('Password must be at most 72 bytes long.');

    req.cleanBody = { ...values, password };
    next();
};

app.post('/register', registerLimiter, validateRegistration, (req, res, next) => {
    const { username, email, contact, home_address, work_address, password } = req.cleanBody;

    db.query('SELECT id FROM users WHERE email = ?', [email], (selectErr, existing) => {
        if (selectErr) return next(selectErr);

        if (existing.length > 0) {
            req.flash('error', 'An account with that email already exists.');
            req.flash('formData', { username, email, contact, home_address, work_address });
            return res.redirect('/register');
        }

        bcrypt.hash(password, BCRYPT_ROUNDS, (hashErr, hash) => {
            if (hashErr) return next(hashErr);

            const sql = `
                INSERT INTO users (username, email, password, contact, role, home_address, work_address)
                VALUES (?, ?, ?, ?, ?, ?, ?)
            `;
            const params = [username, email, hash, contact, 'user', home_address, work_address || null];

            db.query(sql, params, (err) => {
                if (err) {
                    if (err.code === 'ER_DUP_ENTRY') {
                        req.flash('error', 'An account with those details already exists.');
                        req.flash('formData', { username, email, contact, home_address, work_address });
                        return res.redirect('/register');
                    }
                    return next(err);
                }

                req.flash('success', 'Registration successful! Please log in.');
                res.redirect('/login');
            });
        });
    });
});

app.get('/login', (req, res) => {
    res.render('login', {
        messages: req.flash('success'),
        errors: req.flash('error')
    });
});

app.post('/login', loginLimiter, (req, res, next) => {
    const email = (req.body || {}).email;
    const password = (req.body || {}).password;

    const invalid = () => {
        req.flash('error', 'Invalid email or password.');
        res.redirect('/login');
    };

    if (typeof email !== 'string' || typeof password !== 'string' || !email || !password ||
        email.length > LIMITS.email || password.length > 1024) {
        return invalid();
    }

    db.query('SELECT * FROM users WHERE email = ? LIMIT 1', [email], async (err, results) => {
        if (err) return next(err);

        try {
            const row = results[0];
            if (!row) {
                await bcrypt.compare(password, DUMMY_HASH); // same work whether or not the user exists
                return invalid();
            }

            const { ok, upgrade } = await verifyPassword(password, row.password);
            if (!ok) return invalid();

            if (upgrade) {
                bcrypt.hash(password, BCRYPT_ROUNDS, (hashErr, newHash) => {
                    if (hashErr) return console.error('Password upgrade failed:', hashErr);
                    db.query('UPDATE users SET password = ? WHERE id = ?', [newHash, row.id], (updErr) => {
                        if (updErr) console.error('Password upgrade failed:', updErr);
                    });
                });
            }

            // Never keep the password hash in the session
            const { password: _omit, ...safeUser } = row;

            // New session id on login prevents session fixation
            req.session.regenerate((regenErr) => {
                if (regenErr) return next(regenErr);

                req.session.user = safeUser;
                req.flash('success', 'Login successful!');
                req.session.save((saveErr) => {
                    if (saveErr) return next(saveErr);
                    res.redirect('/dashboard');
                });
            });
        } catch (e) {
            next(e);
        }
    });
});

app.get('/dashboard', checkAuthenticated, (req, res, next) => {
    const user = req.session.user;
    const recentPostsSql = `
        SELECT p.id, p.title, p.content, p.created_at, u.username
        FROM forum_posts p
        JOIN users u ON u.id = p.user_id
        ORDER BY p.created_at DESC, p.id DESC
        LIMIT 5
    `;

    const userRequestsSql = `
        SELECT r.id, m.name, m.type, m.specs, a.serial_no,
               r.start_date, r.end_date, r.purpose, r.status, r.created_at
        FROM asset_requests r
        LEFT JOIN asset a ON a.id = r.asset_id
        LEFT JOIN asset_models m ON m.id = COALESCE(r.model_id, a.model_id)
        WHERE r.user_id = ?
        ORDER BY r.created_at DESC, r.id DESC
    `;

    db.query(recentPostsSql, (postsError, recentPosts) => {
        if (postsError) return next(postsError);

        db.query(userRequestsSql, [user.id], (requestsError, requests) => {
            if (requestsError) return next(requestsError);

            res.render('dashboard', {
                user,
                username: user.username,
                recentPosts,
                requests,
                messages: req.flash('success'),
                errors: req.flash('error')
            });
        });
    });
});

app.get('/admin', checkAuthenticated, checkAdmin, (req, res, next) => {
    const user = req.session.user;
    const recentPostsSql = `
        SELECT p.id, p.title, p.content, p.created_at, u.username
        FROM forum_posts p
        JOIN users u ON u.id = p.user_id
        ORDER BY p.created_at DESC, p.id DESC
        LIMIT 5
    `;

    const pendingRequestsSql = `
        SELECT r.id, r.user_id, u.username AS requester_username, m.name, m.type, m.specs,
               a.serial_no, r.start_date, r.end_date, r.purpose, r.status, r.created_at
        FROM asset_requests r
        LEFT JOIN users u ON u.id = r.user_id
        LEFT JOIN asset a ON a.id = r.asset_id
        LEFT JOIN asset_models m ON m.id = COALESCE(r.model_id, a.model_id)
        WHERE LOWER(r.status) = 'pending'
        ORDER BY r.created_at DESC, r.id DESC
    `;

    const userRequestsSql = `
        SELECT r.id, m.name, m.type, m.specs, a.serial_no,
               r.start_date, r.end_date, r.purpose, r.status, r.created_at
        FROM asset_requests r
        LEFT JOIN asset a ON a.id = r.asset_id
        LEFT JOIN asset_models m ON m.id = COALESCE(r.model_id, a.model_id)
        WHERE r.user_id = ?
        ORDER BY r.created_at DESC, r.id DESC
    `;

    db.query(recentPostsSql, (postsError, recentPosts) => {
        if (postsError) return next(postsError);

        db.query(pendingRequestsSql, (pendingError, pendingRequests) => {
            if (pendingError) return next(pendingError);

            db.query(userRequestsSql, [user.id], (requestsError, requests) => {
                if (requestsError) return next(requestsError);

                res.render('admin', {
                    user,
                    username: user.username,
                    recentPosts,
                    pendingRequests,
                    requests,
                    messages: req.flash('success'),
                    errors: req.flash('error')
                });
            });
        });
    });
});

// Profile routes
app.get('/profile', checkAuthenticated, (req, res) => {
    res.redirect('/profile/' + req.session.user.id);
});

app.get('/profile/edit', checkAuthenticated, (req, res, next) => {
    const userId = req.session.user.id;
    const sql = `
        SELECT u.id, u.username, u.email, u.contact, u.home_address, u.work_address, p.about_me, p.profile_picture
        FROM users u
        LEFT JOIN user_profiles p ON p.user_id = u.id
        WHERE u.id = ?
    `;
    db.query(sql, [userId], (err, results) => {
        if (err) return next(err);
        if (results.length === 0) {
            return res.status(404).send('User not found.');
        }
        res.render('profile-edit', {
            formData: results[0],
            errors: req.flash('error'),
            success: req.flash('success'),
            error: [],
            user: req.session.user
        });
    });
});

app.post('/profile/edit', checkAuthenticated, (req, res, next) => {
    const userId = req.session.user.id;
    const { values, error } = cleanUserFields(req.body);
    const aboutMe = typeof (req.body || {}).about_me === 'string' ? req.body.about_me.trim() : '';

    if (error || aboutMe.length > LIMITS.aboutMe) {
        req.flash('error', error || `About me must be at most ${LIMITS.aboutMe} characters.`);
        return res.redirect('/profile/edit');
    }

    const updateUserSql = `
        UPDATE users SET username = ?, email = ?, contact = ?, home_address = ?, work_address = ?
        WHERE id = ?
    `;
    const upsertProfileSql = `
        INSERT INTO user_profiles (user_id, about_me) VALUES (?, ?)
        ON DUPLICATE KEY UPDATE about_me = ?
    `;

    const params = [values.username, values.email, values.contact, values.home_address, values.work_address || null, userId];
    db.query(updateUserSql, params, (err) => {
        if (err) {
            console.error(err);
            req.flash('error', err.code === 'ER_DUP_ENTRY'
                ? 'That email or username is already in use.'
                : 'Failed to update profile.');
            return res.redirect('/profile/edit');
        }

        db.query(upsertProfileSql, [userId, aboutMe, aboutMe], (err2) => {
            if (err2) console.error(err2);
            req.session.user.username = values.username;
            req.session.user.email = values.email;
            req.flash('success', 'Profile updated successfully.');
            res.redirect('/profile/' + userId);
        });
    });
});

app.get('/profile/:id', checkAuthenticated, (req, res, next) => {
    const profileId = req.params.id;
    if (!/^\d{1,10}$/.test(profileId)) {
        return res.status(404).send('User profile not found.');
    }

    const currentUserId = req.session.user.id;
    const isOwnProfile = String(profileId) === String(currentUserId);
    const isAdminViewer = req.session.user.role === 'admin';

    const userSql = `
        SELECT u.id, u.username, u.email, u.contact, u.role, u.home_address, u.work_address, p.about_me, p.profile_picture
        FROM users u
        LEFT JOIN user_profiles p ON p.user_id = u.id
        WHERE u.id = ?
    `;

    const postsSql = `
        SELECT p.id, p.title, p.content, p.created_at, c.name AS category_name,
               (SELECT COUNT(*) FROM forum_comments fc WHERE fc.post_id = p.id) AS reply_count
        FROM forum_posts p
        LEFT JOIN forum_categories c ON c.id = p.category_id
        WHERE p.user_id = ?
        ORDER BY p.created_at DESC
        LIMIT 10
    `;

    const repliesSql = `
        SELECT fc.id, fc.post_id, fc.content, fc.created_at, fp.title AS post_title
        FROM forum_comments fc
        JOIN forum_posts fp ON fp.id = fc.post_id
        WHERE fc.user_id = ?
        ORDER BY fc.created_at DESC
        LIMIT 10
    `;

    const assetCommentsSql = `
        SELECT ac.id, ac.asset_id, ac.content, ac.type, ac.is_pinned, ac.created_at, a.name AS asset_name
        FROM asset_comments ac
        JOIN asset a ON a.id = ac.asset_id
        WHERE ac.user_id = ?
        ORDER BY ac.created_at DESC
        LIMIT 10
    `;

    db.query(userSql, [profileId], (err, userResults) => {
        if (err) return next(err);
        if (userResults.length === 0) {
            return res.status(404).send('User profile not found.');
        }

        const profile = userResults[0];

        // Other people's contact details, addresses and role are private:
        // only the owner and admins may see them (fixes IDOR / data exposure).
        if (!isOwnProfile && !isAdminViewer) {
            delete profile.email;
            delete profile.contact;
            delete profile.home_address;
            delete profile.work_address;
            delete profile.role;
        }

        db.query(postsSql, [profileId], (errPosts, posts) => {
            if (errPosts) posts = [];
            db.query(repliesSql, [profileId], (errReplies, replies) => {
                if (errReplies) replies = [];
                db.query(assetCommentsSql, [profileId], (errAsset, assetComments) => {
                    if (errAsset) assetComments = [];

                    res.render('profile', {
                        profile,
                        isOwnProfile,
                        user: req.session.user,
                        success: req.flash('success'),
                        error: req.flash('error'),
                        activity: {
                            posts,
                            replies,
                            assetComments
                        }
                    });
                });
            });
        });
    });
});

// Upload or replace a profile picture (separate from the existing text edit form).
app.post('/profile/picture', checkAuthenticated, (req, res) => {
    uploadProfilePicture(req, res, async (uploadErr) => {
        if (uploadErr) {
            req.flash('error', uploadErr instanceof multer.MulterError
                ? 'Invalid picture. Please upload a valid JPG, PNG or WebP image (3MB max).'
                : uploadErr.message);
            return res.redirect('/profile/edit');
        }
        if (!req.file) {
            req.flash('error', 'Please choose a picture to upload.');
            return res.redirect('/profile/edit');
        }

        let newFilePath;
        try {
            const newFilename = randomUUID() + '.webp';
            const newUrl = '/uploads/profile-pictures/' + newFilename;
            newFilePath = path.join(profilePictureFolder, newFilename);

            // Decoding and re-encoding prevents uploaded content from being served as code.
            const picture = await sharp(req.file.buffer, { limitInputPixels: 16000000 })
                .rotate()
                .resize(512, 512, { fit: 'cover', withoutEnlargement: true })
                .webp({ quality: 85 })
                .toBuffer();
            await fs.promises.writeFile(newFilePath, picture, { flag: 'wx' });

            db.query('SELECT profile_picture FROM user_profiles WHERE user_id = ?',
                [req.session.user.id], (selectErr, rows) => {
                    if (selectErr) {
                        console.error(selectErr);
                        fs.promises.unlink(newFilePath).catch(console.error);
                        req.flash('error', 'Unable to update profile picture.');
                        return res.redirect('/profile/edit');
                    }
                    const previousPicture = rows.length ? rows[0].profile_picture : null;
                    db.query(`INSERT INTO user_profiles (user_id, profile_picture) VALUES (?, ?)
                              ON DUPLICATE KEY UPDATE profile_picture = VALUES(profile_picture)`,
                        [req.session.user.id, newUrl], (saveErr) => {
                            if (saveErr) {
                                console.error(saveErr);
                                fs.promises.unlink(newFilePath).catch(console.error);
                                req.flash('error', 'Unable to update profile picture.');
                                return res.redirect('/profile/edit');
                            }
                            if (previousPicture && /^\/uploads\/profile-pictures\/[a-f0-9-]{36}\.webp$/.test(previousPicture)) {
                                fs.promises.unlink(path.join(profilePictureFolder, path.basename(previousPicture))).catch(console.error);
                            }
                            req.flash('success', 'Profile picture updated successfully.');
                            res.redirect('/profile/' + req.session.user.id);
                        });
                });
        } catch (err) {
            if (newFilePath) fs.promises.unlink(newFilePath).catch(() => {});
            console.error('Profile picture upload failed:', err);
            req.flash('error', 'Invalid picture. Please upload a valid JPG, PNG or WebP image (3MB max).');
            res.redirect('/profile/edit');
        }
    });
});

// ******** Integration for Asset Request Router ******** //
const assetRequestRouter = require('./assetrequests')(db);
app.use('/assets', checkAuthenticated, assetRequestRouter);

// ******** Integration for User Management Router ******** //
const userManagementRouter = require('./usermanagement')(db);
app.use('/admin/users', checkAuthenticated, checkAdmin, userManagementRouter);

// ******** Integration for Admin Asset Management Router ******** //
const adminAssetsRouter = require('./adminassets')(db);
app.use('/admin/assets', checkAuthenticated, checkAdmin, adminAssetsRouter);

// ******** Integration for Forum Router ******** //
const forumRouter = require('./forum')(db);
app.use('/forum', checkAuthenticated, forumRouter);

// Logout is POST-only and protected by the global CSRF check above.
app.post('/logout', (req, res) => {
    req.session.destroy((err) => {
        if (err) {
            console.error('Session destruction failed:', err);
            return res.redirect('/dashboard');
        }
        res.clearCookie(SESSION_COOKIE_NAME, sessionCookieOptions);
        return res.redirect('/');
    });
});

// ---------------------------------------------------------------------------
// 404 + central error handler (details are logged, never sent to the browser)
// ---------------------------------------------------------------------------
app.use((req, res) => {
    res.status(404).send('Page not found.');
});

app.use((err, req, res, next) => {
    console.error(err);
    if (res.headersSent) return next(err);
    res.status(err.status || 500).send('Something went wrong. Please try again later.');
});

// Starting the server
app.listen(3000, () => {
    console.log('\x1b[32mServer started on port 3000\x1b[0m');
});
