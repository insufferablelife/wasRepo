const express = require('express');

// Asset request routes, mounted at /assets in app.js
// (checkAuthenticated + the global CSRF check are applied before this router)
module.exports = (db) => {
    const router = express.Router();
    const p = db.promise();

    const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

    // Positive integer id from a string, or null
    const toId = (v) => (typeof v === 'string' && /^\d{1,10}$/.test(v) && Number(v) > 0 ? Number(v) : null);

    // Real calendar date in YYYY-MM-DD form
    const isDate = (v) => {
        if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
        const d = new Date(v + 'T00:00:00Z');
        return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
    };

    // A unit (asset row) is available when it has no Approved request.
    // asset_id IS NOT NULL matters: a NULL inside NOT IN would make the whole test fail.
    // (constant SQL fragment - it contains no user input)
    const UNIT_AVAILABLE = `a.id NOT IN (
        SELECT asset_id FROM asset_requests WHERE status = 'Approved' AND asset_id IS NOT NULL
    )`;

    // Models of a chosen type that still have at least one available unit
    router.get('/models', wrap(async (req, res) => {
        const type = typeof req.query.type === 'string' ? req.query.type.trim() : '';
        if (!type || type.length > 20) {
            return res.json([]);
        }

        const sql = `
            SELECT m.id, m.name, m.type, m.specs, m.image_url,
                   (SELECT COUNT(*) FROM asset a
                    WHERE a.model_id = m.id AND ${UNIT_AVAILABLE}) AS available
            FROM asset_models m
            WHERE m.type = ?
            HAVING available > 0
            ORDER BY m.name
        `;

        const [rows] = await p.execute(sql, [type]);
        res.json(rows);
    }));

    // Show the request form + the logged-in user's own requests
    router.get('/request', wrap(async (req, res) => {
        const userId = req.session.user.id;

        // Only list types that have at least one model with an available unit
        const typesSql = `
            SELECT DISTINCT m.type FROM asset_models m
            WHERE EXISTS (SELECT 1 FROM asset a WHERE a.model_id = m.id AND ${UNIT_AVAILABLE})
            ORDER BY m.type
        `;

        const requestsSql = `
            SELECT r.id, m.name, m.type, m.specs, a.serial_no,
                   r.start_date, r.end_date, r.purpose, r.status, r.created_at
            FROM asset_requests r
            LEFT JOIN asset a ON a.id = r.asset_id
            LEFT JOIN asset_models m ON m.id = COALESCE(r.model_id, a.model_id)
            WHERE r.user_id = ?
            ORDER BY r.created_at DESC
        `;

        const [types] = await p.query(typesSql);
        const [requests] = await p.execute(requestsSql, [userId]);

        res.render('assetrequest', {
            user: req.session.user,
            types,
            requests,
            messages: req.flash('success'),
            errors: req.flash('error')
        });
    }));

    // Submit a borrow request for a model (asset_id is assigned on approval)
    router.post('/request', wrap(async (req, res) => {
        const userId = req.session.user.id;
        const body = req.body || {};
        const modelId = toId(body.model_id);
        const { start_date, end_date } = body;
        const purpose = typeof body.purpose === 'string' ? body.purpose.trim() : '';
        const comments = typeof body.comments === 'string' ? body.comments.trim() : '';

        const back = (message) => {
            req.flash('error', message);
            return res.redirect('/assets/request');
        };

        if (!modelId || !start_date || !end_date || !purpose) {
            return back('Please select a model, choose the dates and state the purpose of the loan.');
        }

        if (!isDate(start_date) || !isDate(end_date)) {
            return back('Please enter valid dates.');
        }

        const today = new Date().toISOString().slice(0, 10);
        if (start_date < today) {
            return back('The start date cannot be in the past.');
        }

        if (end_date < start_date) {
            return back('End date cannot be before the start date.');
        }

        if (purpose.length > 255) {
            return back('Purpose must be at most 255 characters.');
        }

        if (comments.length > 1000) {
            return back('Comments must be at most 1000 characters.');
        }

        const [existing] = await p.execute(
            "SELECT id FROM asset_requests WHERE user_id = ? AND model_id = ? AND status = 'Pending'",
            [userId, modelId]
        );

        if (existing.length > 0) {
            return back('You already have a pending request for this model.');
        }

        // INSERT ... SELECT so that a model id that does not exist inserts nothing
        const [result] = await p.execute(
            `INSERT INTO asset_requests (user_id, model_id, start_date, end_date, purpose, comments)
             SELECT ?, id, ?, ?, ?, ? FROM asset_models WHERE id = ?`,
            [userId, start_date, end_date, purpose, comments || null, modelId]
        );

        if (result.affectedRows === 0) {
            return back('Selected model does not exist.');
        }

        req.flash('success', 'Request submitted. A device will be assigned when an admin approves it.');
        res.redirect('/assets/request');
    }));

    return router;
};
