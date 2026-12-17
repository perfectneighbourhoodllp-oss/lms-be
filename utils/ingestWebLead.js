const Lead = require('../models/Lead');
const User = require('../models/User');
const Project = require('../models/Project');
const cleanPhone = require('./cleanPhone');
const resolveProjectAgent = require('./resolveProjectAgent');
const notifyAssignment = require('./notifyAssignment');
const notifyUnassigned = require('./notifyUnassigned');
const notifyReInquiry = require('./notifyReInquiry');
const notifyNewLeadAdmins = require('./notifyNewLeadAdmins');
const sendCapiEvent = require('./sendCapiEvent');
const { shouldRequireAcceptance, initialAcceptanceFields } = require('./leadAcceptance');

/**
 * Ingest a lead that arrived from an external website form (via /api/intake).
 *
 * Behaves exactly like the Meta Lead Ads path (controllers/webhookController):
 *   • Validates + canonicalises the phone (E.164).
 *   • Dedup by phone + project — a repeat submission for the SAME project is a
 *     re-inquiry: we tag the existing lead, note it, and ping its agent (no dupe).
 *   • Otherwise creates the lead, weighted round-robin assigns an agent on the
 *     project, applies the 15-min acceptance timer, notifies the agent (or the
 *     unassigned fallback), pings admins, and fires the CAPI "Lead" event.
 *
 * Pure + self-contained so the Meta path stays untouched. Throws on bad input
 * (the caller maps that to a 4xx); side-effects (notify/CAPI) are best-effort.
 *
 * @param {object} input
 * @param {string} input.name
 * @param {string} input.phone            raw phone (any format; India assumed)
 * @param {string} [input.email]
 * @param {string} [input.message]        free-text message → kept as a remark
 * @param {object} [input.customFields]   extra form answers → Lead.customFields
 * @param {string|null} input.projectId   project to tag + route to
 * @param {string} [input.source]         Lead source label (default "Website")
 * @param {string|ObjectId} input.createdBy  user to record as createdBy
 * @returns {Promise<{ status: 'created'|'reinquiry', leadId: string }>}
 */
module.exports = async function ingestWebLead(input) {
  const {
    name,
    phone,
    email = '',
    message = '',
    customFields = {},
    projectId = null,
    source = 'Website',
    createdBy,
  } = input || {};

  // 1. Validate phone (required + canonicalise).
  const cleanedPhone = cleanPhone(phone);
  if (!cleanedPhone) {
    const err = new Error('A valid phone number is required');
    err.statusCode = 400;
    throw err;
  }

  // createdBy is required on Lead — fall back to any active admin.
  let owner = createdBy || null;
  if (!owner) {
    const admin = await User.findOne({ role: 'admin', isActive: true }).select('_id').lean();
    owner = admin?._id || null;
  }
  if (!owner) {
    const err = new Error('No admin user available to own the lead');
    err.statusCode = 500;
    throw err;
  }

  const cleanName = String(name || '').trim() || 'Website Lead';
  const cleanCustom =
    customFields && typeof customFields === 'object' && !Array.isArray(customFields)
      ? customFields
      : {};

  // 2. Dedup by phone + project — same person, same project = re-inquiry.
  const existing = await Lead.findOne({ phone: cleanedPhone, project: projectId || null });
  if (existing) {
    const now = new Date();
    const note = `🔁 Re-inquiry via ${source} (website form)${message ? ` — "${message}"` : ''}`;
    await Lead.findByIdAndUpdate(existing._id, {
      $set: {
        email: email || existing.email,
        source,
        customFields: { ...(existing.customFields || {}), ...cleanCustom },
        lastContactedAt: now,
        lastReInquiryAt: now,
      },
      $inc: { reInquiryCount: 1 },
      $push: { remarks: { text: note, addedBy: owner, createdAt: now } },
    });

    if (existing.assignedTo) {
      notifyReInquiry(existing.assignedTo, { ...existing.toObject(), source });
    }
    return { status: 'reinquiry', leadId: String(existing._id) };
  }

  // 3. Genuinely new — assign via the project's weighted round-robin.
  const assignedTo = projectId ? await resolveProjectAgent(projectId) : null;

  // Auto-assigned leads require the agent to Accept within 15 min (business hrs).
  const acceptance = shouldRequireAcceptance(assignedTo)
    ? initialAcceptanceFields(assignedTo)
    : {};

  const remarks = message
    ? [{ text: `📝 Website form message: ${message}`, addedBy: owner, createdAt: new Date() }]
    : [];

  const lead = await Lead.create({
    name: cleanName,
    phone: cleanedPhone,
    email: email || undefined,
    source,
    status: 'New',
    leadType: 'live',
    customFields: Object.keys(cleanCustom).length ? cleanCustom : undefined,
    project: projectId || null,
    assignedTo: assignedTo || null,
    createdBy: owner,
    remarks,
    ...acceptance,
  });

  // 4. Notify (best-effort) — assigned agent, or the unassigned fallback.
  if (assignedTo) {
    notifyAssignment(assignedTo, lead);
  } else {
    const project = projectId ? await Project.findById(projectId).select('name').lean() : null;
    notifyUnassigned({ ...lead.toObject(), project });
  }
  // Admins get the Android push for every inbound lead.
  notifyNewLeadAdmins(lead);
  // CAPI "Lead" event — no-op until the dataset id + token are configured.
  sendCapiEvent(lead, 'Lead').catch(() => {});

  console.log(
    `[INTAKE] ✅ New website lead: ${lead._id} (${cleanName} / ${cleanedPhone}) — ${assignedTo ? 'assigned' : 'UNASSIGNED'}`
  );
  return { status: 'created', leadId: String(lead._id) };
};
