const crypto = require('crypto');
const IntakeSource = require('../models/IntakeSource');
const Project = require('../models/Project');
const ingestWebLead = require('../utils/ingestWebLead');
const logActivity = require('../utils/logActivity');
const { SOURCES } = require('../models/Lead');

/* ─── Key helpers ─────────────────────────────────────────── */

// Raw key shape: "pnh_live_<40 hex>". Opaque secret; only its hash is stored.
const generateKey = () => `pnh_live_${crypto.randomBytes(20).toString('hex')}`;
const hashKey = (key) => crypto.createHash('sha256').update(String(key)).digest('hex');

/* ─── PUBLIC: receive a lead from a website form ──────────────
 * POST /api/intake
 * Header: x-api-key: <source secret>
 * Body:   { name, phone, email?, message?, project?, customFields? }
 *
 * No JWT. Auth is the API key. The matched source decides the project (its
 * default) unless the body overrides with a project this is NOT allowed to do
 * for safety — the source's project always wins. Returns 202 on success.
 */
exports.receiveLead = async (req, res) => {
  try {
    const rawKey =
      req.get('x-api-key') ||
      (req.get('authorization') || '').replace(/^Bearer\s+/i, '') ||
      req.body?.apiKey;

    if (!rawKey) {
      return res.status(401).json({ message: 'Missing API key' });
    }

    const source = await IntakeSource.findOne({ keyHash: hashKey(rawKey) });
    if (!source || !source.active) {
      // Same message either way — don't leak whether the key exists.
      return res.status(403).json({ message: 'Invalid or inactive API key' });
    }

    const { name, phone, email, message, customFields } = req.body || {};
    if (!phone) {
      return res.status(400).json({ message: 'phone is required' });
    }

    const result = await ingestWebLead({
      name,
      phone,
      email,
      message,
      customFields,
      projectId: source.project ? String(source.project) : null,
      source: source.source || 'Website',
      createdBy: source.createdBy,
    });

    // Telemetry — best-effort.
    IntakeSource.updateOne(
      { _id: source._id },
      { $inc: { leadCount: 1 }, $set: { lastUsedAt: new Date() } }
    ).catch(() => {});

    return res.status(202).json({ ok: true, status: result.status });
  } catch (err) {
    const code = err.statusCode || 500;
    if (code >= 500) console.error('[INTAKE] error:', err.message);
    return res.status(code).json({ message: err.message || 'Failed to accept lead' });
  }
};

/* ─── ADMIN CRUD ──────────────────────────────────────────── */

const shape = (s) => ({
  _id: s._id,
  name: s.name,
  keyPreview: s.keyPreview,
  project: s.project,
  source: s.source,
  active: s.active,
  leadCount: s.leadCount,
  lastUsedAt: s.lastUsedAt,
  createdAt: s.createdAt,
});

// GET /api/intake/sources
exports.listSources = async (_req, res, next) => {
  try {
    const sources = await IntakeSource.find()
      .populate('project', 'name developer')
      .sort({ createdAt: -1 })
      .lean();
    res.json(sources.map(shape));
  } catch (err) {
    next(err);
  }
};

// POST /api/intake/sources  { name, project? }  → returns the key ONCE.
exports.createSource = async (req, res, next) => {
  try {
    const { name, project, source } = req.body || {};
    if (!name || !String(name).trim()) {
      return res.status(400).json({ message: 'name is required' });
    }
    if (project) {
      const exists = await Project.exists({ _id: project });
      if (!exists) return res.status(400).json({ message: 'project not found' });
    }
    const src = source && SOURCES.includes(source) ? source : 'Website';

    const key = generateKey();
    const doc = await IntakeSource.create({
      name: String(name).trim(),
      keyHash: hashKey(key),
      keyPreview: key.slice(-4),
      project: project || null,
      source: src,
      createdBy: req.user.id,
    });

    logActivity({
      req,
      action: 'intake.create',
      resource: 'intakeSource',
      resourceId: doc._id,
      details: `Created lead intake source "${doc.name}"`,
    });

    // The raw key is returned exactly once — it cannot be recovered later.
    res.status(201).json({ ...shape(doc), apiKey: key });
  } catch (err) {
    next(err);
  }
};

// PATCH /api/intake/sources/:id  { name?, project?, active? }
exports.updateSource = async (req, res, next) => {
  try {
    const { name, project, active, source } = req.body || {};
    const set = {};
    if (typeof name === 'string' && name.trim()) set.name = name.trim();
    if (typeof active === 'boolean') set.active = active;
    if (source !== undefined) set.source = SOURCES.includes(source) ? source : 'Website';
    if (project !== undefined) {
      if (project && !(await Project.exists({ _id: project }))) {
        return res.status(400).json({ message: 'project not found' });
      }
      set.project = project || null;
    }

    const doc = await IntakeSource.findByIdAndUpdate(req.params.id, { $set: set }, { new: true });
    if (!doc) return res.status(404).json({ message: 'Source not found' });

    logActivity({
      req,
      action: 'intake.update',
      resource: 'intakeSource',
      resourceId: doc._id,
      details: `Updated lead intake source "${doc.name}"`,
    });
    res.json(shape(doc));
  } catch (err) {
    next(err);
  }
};

// POST /api/intake/sources/:id/rotate-key  → issues a new key (old one dies).
exports.rotateKey = async (req, res, next) => {
  try {
    const key = generateKey();
    const doc = await IntakeSource.findByIdAndUpdate(
      req.params.id,
      { $set: { keyHash: hashKey(key), keyPreview: key.slice(-4) } },
      { new: true }
    );
    if (!doc) return res.status(404).json({ message: 'Source not found' });

    logActivity({
      req,
      action: 'intake.rotateKey',
      resource: 'intakeSource',
      resourceId: doc._id,
      details: `Rotated API key for "${doc.name}"`,
    });
    res.json({ ...shape(doc), apiKey: key });
  } catch (err) {
    next(err);
  }
};

// DELETE /api/intake/sources/:id
exports.deleteSource = async (req, res, next) => {
  try {
    const doc = await IntakeSource.findByIdAndDelete(req.params.id);
    if (!doc) return res.status(404).json({ message: 'Source not found' });
    logActivity({
      req,
      action: 'intake.delete',
      resource: 'intakeSource',
      resourceId: doc._id,
      details: `Deleted lead intake source "${doc.name}"`,
    });
    res.json({ message: 'Source deleted' });
  } catch (err) {
    next(err);
  }
};
