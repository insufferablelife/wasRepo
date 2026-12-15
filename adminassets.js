const express = require('express');
const multer = require('multer');
const sharp = require('sharp');
const path = require('path');
const fs = require('fs');
const { randomUUID } = require('crypto');

// Admin asset management, mounted at /admin/assets in app.js
// (checkAuthenticated + checkAdmin + the global CSRF check are applied before this router)
module.exports = (db) => {
    const router = express.Router();
    const p = db.promise();

    // Device images are served by express.static from public/images
    const uploadDir = path.join(__dirname, 'public', 'images');
    fs.mkdirSync(uploadDir, { recursive: true });

    // ---------------------------------------------------------
    // Helpers
    // ---------------------------------------------------------
    const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

    // Positive integer id from a string, or null
    const toId = (v) => (typeof v === 'string' && /^\d{1,10}$/.test(v) && Number(v) > 0 ? Number(v) : null);

    // Trimmed string within [min, max] characters, or null
    const text = (v, min, max) => {
        if (typeof v !== 'string') return null;
        const t = v.trim();
        return t.length >= min && t.length <= max ? t : null;
    };

    // Real calendar date in YYYY-MM-DD form
    const isDate = (v) => {
        if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
        const d = new Date(v + 'T00:00:00Z');
        return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
    };

    const escapeLike = (s) => s.replace(/[\\%_]/g, '\\$&');

    const IMAGE_EXT = '(?:jpe?g|png|webp|gif)';
    const IMAGE_FILENAME_RE = new RegExp(`^[A-Za-z0-9][A-Za-z0-9._-]{0,150}\\.${IMAGE_EXT}$`, 'i');
    const IMAGE_PATH_RE = new RegExp(`^/images/[A-Za-z0-9][A-Za-z0-9._-]{0,150}\\.${IMAGE_EXT}$`, 'i');

    const withTransaction = async (fn) => {
        const conn = await p.getConnection();
        try {
            await conn.beginTransaction();
            const result = await fn(conn);
            await conn.commit();
            return result;
        } catch (err) {
            try { await conn.rollback(); } catch (_) { /* ignore */ }
            throw err;
        } finally {
            conn.release();
        }
    };

    // A unit (asset row) is free when it has no Approved (i.e. currently on loan) request
    const UNIT_FREE = `a.id NOT IN (
        SELECT asset_id FROM asset_requests WHERE status = 'Approved' AND asset_id IS NOT NULL
    )`;

    // ---------------------------------------------------------
    // Secure image upload
    //  - memory storage, 3MB / 1 file limit, JPG/PNG/WebP only
    //  - the bytes are decoded and re-encoded with sharp, so a file that is not
    //    really an image (HTML, SVG, scripts, polyglots) is rejected and nothing
    //    the client sent is ever written to disk as-is
    //  - the client's file name is ignored: files are saved as <uuid>.webp
    // ---------------------------------------------------------
    const imageUpload = multer({
        storage: multer.memoryStorage(),
        limits: { fileSize: 3 * 1024 * 1024, files: 1, fields: 10, fieldSize: 64 * 1024 },
        fileFilter: (req, file, cb) => {
            if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
                return cb(new Error('Only JPG, PNG and WebP images are accepted.'));
            }
            cb(null, true);
        }
    }).single('image');

    const acceptImage = (failRedirect) => (req, res, next) => {
        imageUpload(req, res, async (uploadErr) => {
            const fail = (message) => {
                req.flash('error', message);
                return res.redirect(failRedirect(req));
            };

            if (uploadErr) {
                return fail(uploadErr instanceof multer.MulterError
                    ? 'Image must be a JPG, PNG or WebP file of 3MB or less.'
                    : uploadErr.message);
            }
            if (!req.file) return next();

            try {
                const image = sharp(req.file.buffer, { limitInputPixels: 16000000 });
                const meta = await image.metadata();
                if (!['jpeg', 'png', 'webp'].includes(meta.format)) {
                    return fail('The uploaded file is not a valid JPG, PNG or WebP image.');
                }

                const filename = randomUUID() + '.webp';
                const output = await image
                    .rotate()
                    .resize(1024, 1024, { fit: 'inside', withoutEnlargement: true })
                    .webp({ quality: 85 })
                    .toBuffer();
                await fs.promises.writeFile(path.join(uploadDir, filename), output, { flag: 'wx' });

                req.uploadedImageUrl = '/images/' + filename;
                next();
            } catch (err) {
                console.error('Image processing failed:', err.message);
                fail('The uploaded file is not a valid JPG, PNG or WebP image.');
            }
        });
    };

    const discardUploadedImage = (req) => {
        if (req.uploadedImageUrl) {
            fs.promises.unlink(path.join(uploadDir, path.basename(req.uploadedImageUrl))).catch(() => {});
        }
    };

    // Uploaded file wins; otherwise a typed path must be an existing image inside /images
    const resolveImageUrl = async (req) => {
        if (req.uploadedImageUrl) return { url: req.uploadedImageUrl };

        const typed = typeof req.body.image_url === 'string' ? req.body.image_url.trim() : '';
        if (!typed) return { url: null };

        if (!IMAGE_PATH_RE.test(typed) || typed.includes('..')) {
            return { error: 'Image path must look like /images/name.jpg.' };
        }
        try {
            await fs.promises.access(path.join(uploadDir, path.basename(typed)));
        } catch (_) {
            return { error: 'That image file does not exist in /images.' };
        }
        return { url: typed };
    };

    // Validates the model form; returns { values } or { error }
    const readModelForm = (req) => {
        const name = text(req.body.name, 1, 45);
        const type = text(req.body.type, 1, 20);
        const specsRaw = typeof req.body.specs === 'string' ? req.body.specs.trim() : '';

        if (!name || !type) return { error: 'Model name (max 45 characters) and type (max 20 characters) are required.' };
        if (specsRaw.length > 2000) return { error: 'Specifications must be at most 2000 characters.' };
        return { values: { name, type, specs: specsRaw || null } };
    };

    // ---------------------------------------------------------
    // Assets overview: models + units
    // ---------------------------------------------------------
    router.get('/', wrap(async (req, res) => {
        const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
        const like = `%${escapeLike(q)}%`;

        const modelsSql = `
            SELECT m.*,
                   (SELECT COUNT(*) FROM asset a WHERE a.model_id = m.id) AS total_units,
                   (SELECT COUNT(*) FROM asset a WHERE a.model_id = m.id AND ${UNIT_FREE}) AS free_units
            FROM asset_models m
            WHERE m.name LIKE ? OR m.type LIKE ?
            ORDER BY m.type, m.name
        `;

        const unitsSql = `
            SELECT a.id, a.serial_no, a.start_date, a.end_date, m.name AS model_name, m.type,
                   (SELECT u.username FROM asset_requests r
                    JOIN users u ON u.id = r.user_id
                    WHERE r.asset_id = a.id AND r.status = 'Approved' LIMIT 1) AS borrower
            FROM asset a
            LEFT JOIN asset_models m ON m.id = a.model_id
            ORDER BY m.type, m.name, a.serial_no
        `;

        const [models] = await p.query(modelsSql, [like, like]);
        const [units] = await p.query(unitsSql);

        res.render('adminassets', {
            user: req.session.user,
            models,
            units,
            q,
            messages: req.flash('success'),
            errors: req.flash('error')
        });
    }));

    // ---------------------------------------------------------
    // View an uploaded image by name.
    // The name is whitelisted and sent with `root`, which refuses to leave uploadDir.
    // ---------------------------------------------------------
    router.get('/view-image', (req, res) => {
        const file = req.query.file;
        if (typeof file !== 'string' || file === '') {
            req.flash('error', 'No file specified.');
            return res.redirect('/admin/assets');
        }
        if (!IMAGE_FILENAME_RE.test(file) || file.includes('..')) {
            req.flash('error', 'Invalid file name.');
            return res.redirect('/admin/assets');
        }

        res.sendFile(file, { root: uploadDir, dotfiles: 'deny' }, (err) => {
            if (err && !res.headersSent) {
                res.status(404).send('File not found.'); // never echo user input back
            }
        });
    });

    // ---------------------------------------------------------
    // Models
    // ---------------------------------------------------------
    router.post('/models', acceptImage(() => '/admin/assets'), wrap(async (req, res) => {
        const { values, error } = readModelForm(req);
        const image = error ? {} : await resolveImageUrl(req);
        const problem = error || image.error;

        if (problem) {
            discardUploadedImage(req);
            req.flash('error', problem);
            return res.redirect('/admin/assets');
        }

        try {
            await p.execute(
                'INSERT INTO asset_models (name, type, specs, image_url) VALUES (?, ?, ?, ?)',
                [values.name, values.type, values.specs, image.url]
            );
        } catch (err) {
            discardUploadedImage(req);
            throw err;
        }

        req.flash('success', 'Model added.');
        res.redirect('/admin/assets');
    }));

    router.get('/models/:id/edit', wrap(async (req, res) => {
        const id = toId(req.params.id);
        const [rows] = id ? await p.execute('SELECT * FROM asset_models WHERE id = ?', [id]) : [[]];

        if (rows.length === 0) {
            req.flash('error', 'Model not found.');
            return res.redirect('/admin/assets');
        }

        const [types] = await p.query('SELECT DISTINCT type FROM asset_models ORDER BY type');

        res.render('adminmodeledit', {
            user: req.session.user,
            model: rows[0],
            types,
            messages: req.flash('success'),
            errors: req.flash('error')
        });
    }));

    router.post('/models/:id/edit',
        (req, res, next) => {
            // the id must be valid before we accept (and store) any upload
            if (!toId(req.params.id)) {
                req.flash('error', 'Model not found.');
                return res.redirect('/admin/assets');
            }
            next();
        },
        acceptImage((req) => `/admin/assets/models/${toId(req.params.id)}/edit`),
        wrap(async (req, res) => {
            const id = toId(req.params.id);
            const editUrl = `/admin/assets/models/${id}/edit`;

            const { values, error } = readModelForm(req);
            const image = error ? {} : await resolveImageUrl(req);
            const problem = error || image.error;

            if (problem) {
                discardUploadedImage(req);
                req.flash('error', problem);
                return res.redirect(editUrl);
            }

            try {
                const found = await withTransaction(async (conn) => {
                    const [rows] = await conn.execute('SELECT id FROM asset_models WHERE id = ? FOR UPDATE', [id]);
                    if (rows.length === 0) return false;

                    await conn.execute(
                        'UPDATE asset_models SET name = ?, type = ?, specs = ?, image_url = ? WHERE id = ?',
                        [values.name, values.type, values.specs, image.url, id]
                    );
                    // Keep the name/type copied onto each unit in sync with its model
                    await conn.execute(
                        'UPDATE asset SET name = ?, type = ? WHERE model_id = ?',
                        [values.name, values.type, id]
                    );
                    return true;
                });

                if (!found) {
                    discardUploadedImage(req);
                    req.flash('error', 'Model not found.');
                    return res.redirect('/admin/assets');
                }
            } catch (err) {
                discardUploadedImage(req);
                throw err;
            }

            req.flash('success', 'Model updated.');
            res.redirect('/admin/assets');
        })
    );

    router.post('/models/:id/delete', wrap(async (req, res) => {
        const id = toId(req.params.id);
        if (!id) {
            req.flash('error', 'Model not found.');
            return res.redirect('/admin/assets');
        }

        try {
            await p.execute('DELETE FROM asset_models WHERE id = ?', [id]);
        } catch (err) {
            if (err.errno === 1451) {
                req.flash('error', 'Cannot delete a model that still has units or requests.');
                return res.redirect('/admin/assets');
            }
            throw err;
        }

        req.flash('success', 'Model deleted.');
        res.redirect('/admin/assets');
    }));

    // ---------------------------------------------------------
    // Units (individual devices with serial numbers)
    // ---------------------------------------------------------
    router.post('/units', wrap(async (req, res) => {
        const modelId = toId(req.body.model_id);
        const serialNo = text(req.body.serial_no, 1, 45);
        const { start_date, end_date } = req.body;

        if (!modelId || !serialNo || !start_date || !end_date) {
            req.flash('error', 'Model, serial number (max 45 characters) and availability dates are required.');
            return res.redirect('/admin/assets');
        }

        if (!isDate(start_date) || !isDate(end_date)) {
            req.flash('error', 'Please enter valid dates.');
            return res.redirect('/admin/assets');
        }

        if (end_date < start_date) {
            req.flash('error', 'End date cannot be before the start date.');
            return res.redirect('/admin/assets');
        }

        const [existing] = await p.execute('SELECT id FROM asset WHERE serial_no = ?', [serialNo]);
        if (existing.length > 0) {
            req.flash('error', 'A unit with that serial number already exists.');
            return res.redirect('/admin/assets');
        }

        // name and type are copied from the model
        let result;
        try {
            [result] = await p.execute(
                `INSERT INTO asset (model_id, name, type, serial_no, start_date, end_date)
                 SELECT id, name, type, ?, ?, ? FROM asset_models WHERE id = ?`,
                [serialNo, start_date, end_date, modelId]
            );
        } catch (err) {
            if (err.code === 'ER_DUP_ENTRY') {
                req.flash('error', 'A unit with that serial number already exists.');
                return res.redirect('/admin/assets');
            }
            throw err;
        }

        if (result.affectedRows === 0) {
            req.flash('error', 'Selected model does not exist.');
            return res.redirect('/admin/assets');
        }

        req.flash('success', 'Unit added.');
        res.redirect('/admin/assets');
    }));

    router.post('/units/:id/delete', wrap(async (req, res) => {
        const id = toId(req.params.id);
        if (!id) {
            req.flash('error', 'Unit not found.');
            return res.redirect('/admin/assets');
        }

        try {
            await p.execute('DELETE FROM asset WHERE id = ?', [id]);
        } catch (err) {
            if (err.errno === 1451) {
                req.flash('error', 'Cannot delete a unit that has loan requests or comments attached.');
                return res.redirect('/admin/assets');
            }
            throw err;
        }

        req.flash('success', 'Unit deleted.');
        res.redirect('/admin/assets');
    }));

    // ---------------------------------------------------------
    // Loan requests: review, assign a unit, return
    // ---------------------------------------------------------
    router.get('/requests', wrap(async (req, res) => {
        const pendingSql = `
            SELECT r.id, r.model_id, r.start_date, r.end_date, r.purpose, r.comments, r.created_at,
                   u.username, u.email, m.name AS model_name, m.type, m.specs
            FROM asset_requests r
            JOIN users u ON u.id = r.user_id
            LEFT JOIN asset_models m ON m.id = r.model_id
            WHERE r.status = 'Pending'
            ORDER BY r.created_at
        `;

        const freeUnitsSql = `
            SELECT a.id, a.model_id, a.serial_no FROM asset a
            WHERE ${UNIT_FREE}
            ORDER BY a.serial_no
        `;

        const activeSql = `
            SELECT r.id, r.start_date, r.end_date, u.username, a.serial_no,
                   m.name AS model_name, m.type
            FROM asset_requests r
            JOIN users u ON u.id = r.user_id
            LEFT JOIN asset a ON a.id = r.asset_id
            LEFT JOIN asset_models m ON m.id = COALESCE(r.model_id, a.model_id)
            WHERE r.status = 'Approved'
            ORDER BY r.end_date
        `;

        const historySql = `
            SELECT r.id, r.status, r.start_date, r.end_date, r.reviewed_at, u.username, a.serial_no,
                   m.name AS model_name, m.type
            FROM asset_requests r
            JOIN users u ON u.id = r.user_id
            LEFT JOIN asset a ON a.id = r.asset_id
            LEFT JOIN asset_models m ON m.id = COALESCE(r.model_id, a.model_id)
            WHERE r.status NOT IN ('Pending', 'Approved')
            ORDER BY r.created_at DESC
            LIMIT 50
        `;

        const [pending] = await p.query(pendingSql);
        const [freeUnits] = await p.query(freeUnitsSql);
        const [active] = await p.query(activeSql);
        const [history] = await p.query(historySql);

        res.render('adminrequests', {
            user: req.session.user,
            pending,
            freeUnits,
            active,
            history,
            messages: req.flash('success'),
            errors: req.flash('error')
        });
    }));

    // Approve: assign a specific unit (serial number) of the requested model.
    // Runs in a transaction that locks the unit row, so two admins can never
    // assign the same device to two requests at the same time.
    router.post('/requests/:id/approve', wrap(async (req, res) => {
        const reqId = toId(req.params.id);
        const assetId = toId(req.body.asset_id);
        const adminId = req.session.user.id;

        if (!reqId) {
            req.flash('error', 'Request not found.');
            return res.redirect('/admin/assets/requests');
        }
        if (!assetId) {
            req.flash('error', 'Please choose a unit to assign.');
            return res.redirect('/admin/assets/requests');
        }

        const approved = await withTransaction(async (conn) => {
            const [units] = await conn.execute('SELECT id, model_id FROM asset WHERE id = ? FOR UPDATE', [assetId]);
            if (units.length === 0) return false;

            // the unit must belong to the requested model and the request must still be pending
            const [reqs] = await conn.execute(
                "SELECT id FROM asset_requests WHERE id = ? AND status = 'Pending' AND model_id = ? FOR UPDATE",
                [reqId, units[0].model_id]
            );
            if (reqs.length === 0) return false;

            const [busy] = await conn.execute(
                "SELECT id FROM asset_requests WHERE asset_id = ? AND status = 'Approved' LIMIT 1",
                [assetId]
            );
            if (busy.length > 0) return false;

            await conn.execute(
                `UPDATE asset_requests
                 SET asset_id = ?, status = 'Approved', reviewed_by = ?, reviewed_at = NOW()
                 WHERE id = ? AND status = 'Pending'`,
                [assetId, adminId, reqId]
            );
            return true;
        });

        if (!approved) {
            req.flash('error', 'That unit is not available for this request.');
            return res.redirect('/admin/assets/requests');
        }

        req.flash('success', 'Request approved and unit assigned.');
        res.redirect('/admin/assets/requests');
    }));

    router.post('/requests/:id/reject', wrap(async (req, res) => {
        const reqId = toId(req.params.id);
        if (!reqId) {
            req.flash('error', 'Request not found.');
            return res.redirect('/admin/assets/requests');
        }

        await p.execute(
            `UPDATE asset_requests
             SET status = 'Rejected', reviewed_by = ?, reviewed_at = NOW()
             WHERE id = ? AND status = 'Pending'`,
            [req.session.user.id, reqId]
        );

        req.flash('success', 'Request rejected.');
        res.redirect('/admin/assets/requests');
    }));

    // Mark a loaned device as returned (frees the unit for new requests)
    router.post('/requests/:id/return', wrap(async (req, res) => {
        const reqId = toId(req.params.id);
        if (!reqId) {
            req.flash('error', 'Request not found.');
            return res.redirect('/admin/assets/requests');
        }

        await p.execute("UPDATE asset_requests SET status = 'Returned' WHERE id = ? AND status = 'Approved'", [reqId]);

        req.flash('success', 'Device marked as returned.');
        res.redirect('/admin/assets/requests');
    }));

    return router;
};
