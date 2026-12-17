const router = require('express').Router();
const { protect, authorize } = require('../middleware/auth');
const {
  receiveLead,
  listSources,
  createSource,
  updateSource,
  rotateKey,
  deleteSource,
} = require('../controllers/intakeController');

// ─── PUBLIC ───────────────────────────────────────────────
// Website forms POST here with an x-api-key header. No JWT.
router.post('/', receiveLead);

// ─── ADMIN: manage intake sources (one per website/form) ──
router.get('/sources', protect, authorize('admin'), listSources);
router.post('/sources', protect, authorize('admin'), createSource);
router.patch('/sources/:id', protect, authorize('admin'), updateSource);
router.post('/sources/:id/rotate-key', protect, authorize('admin'), rotateKey);
router.delete('/sources/:id', protect, authorize('admin'), deleteSource);

module.exports = router;
