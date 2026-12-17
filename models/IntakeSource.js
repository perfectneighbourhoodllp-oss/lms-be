const mongoose = require('mongoose');

/**
 * An IntakeSource is a website (or any external form) authorised to push leads
 * into the CRM via POST /api/intake. Each source has its own secret API key and
 * is tied to a default project, so leads land assigned + routed just like Meta
 * leads. Add a new website → create a source here; revoke access → toggle
 * `active` off or delete it. No backend redeploy needed.
 *
 * The raw API key is NEVER stored — only its SHA-256 hash (keyHash). The plain
 * key is shown exactly once, at creation/rotation. `keyPreview` keeps the last
 * 4 chars so admins can tell their keys apart in the UI.
 */
const intakeSourceSchema = new mongoose.Schema(
  {
    // Human label for the website/form, e.g. "Main Website", "Diwali Landing Page".
    name: { type: String, required: true, trim: true },

    // SHA-256 of the secret key. Indexed for O(1) lookup on each inbound request.
    keyHash: { type: String, required: true, unique: true, index: true },
    // Last 4 chars of the raw key, for display only (e.g. "…a3f9").
    keyPreview: { type: String, default: '' },

    // Default project every lead from this source is tagged with + routed to
    // (weighted round-robin among that project's agents). Null → unassigned.
    project: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', default: null },

    // The Lead `source` label to stamp (must be a valid Lead SOURCES value).
    source: { type: String, default: 'Website' },

    // When false, the endpoint rejects this key with 403 — a soft kill-switch
    // that doesn't lose the source's history/counters.
    active: { type: Boolean, default: true },

    // The user recorded as the lead's createdBy (required on Lead). The admin
    // who created the source; falls back to any admin at ingest time if unset.
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },

    // Lightweight telemetry — handy in the admin list.
    leadCount: { type: Number, default: 0 },
    lastUsedAt: { type: Date },
  },
  { timestamps: true }
);

module.exports = mongoose.model('IntakeSource', intakeSourceSchema);
