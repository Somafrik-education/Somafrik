"use strict";

const crypto = require("node:crypto");
const {
  CLIENTS_ERROR,
  asTrimmed,
  createClientsError,
  formatDateTime,
  ignoreClientScope,
} = require("./clientsManagement");
const {
  requireSchool,
  actorUserId,
  displayName,
} = require("./communicationsMessagesService");
const {
  validateUploadBuffer,
  persistAttachmentBytes,
  removeStoredAttachment,
  readAttachmentBytes,
  mapAttachmentRow,
} = require("./communicationsAttachments");
const { enabledChannelsForUser } = require("./communicationsPreferences");
const { isPaymentDueEligible } = require("./communicationsPaymentDueEligibility");
const { sanitizeNavigationTargets } = require("./communicationsNavigationTargets");
const {
  isPedagoOutboxEventType,
  pedagoNotificationSpec,
  pedagoRecipientNavigation,
  reauthorizePedagoRecipients,
} = require("./pedagogicalProgressNotifications");
const {
  resolveAllowedChannels,
  getSchoolPolicyEventsBySchoolId,
  isSchoolWideRecipientKind,
  recipientCategoriesFromContext,
  resolveUserRecipientCategories,
  expandSchoolWideRecipientKinds,
} = require("./schoolNotificationPolicy");

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_ATTACHMENTS = 10;
const TITLE_MAX_LENGTH = 200;
const BODY_MAX_LENGTH = 8000;
const SYSTEM_SENDER_NAME = "Somafrik";
const RECIPIENT_KINDS = new Set(["parent", "teacher", "student", "staff"]);

function openTx(store) {
  return typeof store.bind === "function" ? store.bind({}) : store;
}

function isoOf(value) {
  if (!value) return "";
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? formatDateTime(value) : parsed.toISOString();
}

function parseLimit(query) {
  const n = Number(query?.limit ?? DEFAULT_LIMIT);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.floor(n));
}

function parseCursor(raw) {
  const value = asTrimmed(raw);
  if (!value) return null;
  const idx = value.lastIndexOf("|");
  if (idx < 0) return null;
  return { at: value.slice(0, idx), id: value.slice(idx + 1) };
}

function makeCursor(at, id) {
  if (!at || !id) return null;
  return `${isoOf(at)}|${id}`;
}

function notFound() {
  return createClientsError(404, "Notification introuvable.", CLIENTS_ERROR.FORBIDDEN);
}

function normalizeKind(raw) {
  const value = asTrimmed(raw).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  if (["parent", "parents"].includes(value)) return "parent";
  if (["teacher", "teachers", "enseignant", "enseignants"].includes(value)) return "teacher";
  if (["student", "students", "eleve", "eleves"].includes(value)) return "student";
  if (["staff", "personnel"].includes(value)) return "staff";
  return "";
}

function parseAudience(payload) {
  const classIds = [...new Set((Array.isArray(payload?.classIds) ? payload.classIds : [])
    .map(asTrimmed).filter(Boolean))];
  const kinds = [...new Set((Array.isArray(payload?.recipientKinds) ? payload.recipientKinds : [])
    .map(normalizeKind).filter((kind) => RECIPIENT_KINDS.has(kind)))];
  if (!classIds.length && !kinds.length) return { scope: "school", classIds: [], recipientKinds: [] };
  if (!classIds.length) return { scope: "roles", classIds: [], recipientKinds: kinds };
  if (!kinds.length) throw createClientsError(400, "Catégories de destinataires obligatoires pour les classes.");
  return { scope: "classes", classIds, recipientKinds: kinds };
}

async function snapshotRecipientKinds(tx, { userId, schoolId, kind, context = {} }) {
  const rawKinds = Array.isArray(context.kinds) && context.kinds.length
    ? context.kinds
    : [kind].filter(Boolean);
  const kinds = await expandSchoolWideRecipientKinds(tx, {
    userId,
    schoolId,
    kind,
    kinds: rawKinds,
  });
  return kinds;
}

async function resolveManualRecipients(tx, schoolId, audience) {
  const ids = new Map();
  const add = (userId, kind, context = {}) => {
    const id = asTrimmed(userId);
    if (id) ids.set(id, { userId: id, kind, context });
  };
  if (audience.scope === "school") {
    const rows = typeof tx.listSchoolActiveUserIds === "function" ? await tx.listSchoolActiveUserIds(schoolId) : [];
    for (const row of rows) {
      const userId = row.user_id || row.id;
      const kinds = await snapshotRecipientKinds(tx, {
        userId,
        schoolId,
        kind: "school",
        context: { kinds: ["school"] },
      });
      if (!kinds.length) continue;
      add(userId, "school", { scope: "school", kinds });
    }
    return [...ids.values()];
  }
  if (audience.scope === "roles") {
    for (const kind of audience.recipientKinds) {
      for (const row of await tx.listSchoolUserIdsByRecipientKind(schoolId, kind)) {
        add(row.user_id || row.id, kind, { scope: "roles", kinds: [kind] });
      }
    }
    return [...ids.values()];
  }
  const classes = await tx.listSchoolClassesByIds(schoolId, audience.classIds);
  if (classes.length !== audience.classIds.length) throw notFound();
  for (const kind of audience.recipientKinds) {
    let rows = [];
    if (kind === "parent") rows = await tx.listClassParentUserIds(schoolId, audience.classIds);
    if (kind === "teacher") rows = await tx.listClassTeacherUserIds(schoolId, audience.classIds);
    if (kind === "student") rows = await tx.listClassStudentUserIds(schoolId, audience.classIds);
    if (kind === "staff") rows = await tx.listSchoolUserIdsByRecipientKind(schoolId, "staff");
    for (const row of rows) {
      add(row.user_id || row.id, kind, { scope: "classes", classIds: audience.classIds, kinds: [kind] });
    }
  }
  return [...ids.values()];
}

async function hydrateAttachments(tx, notificationIds) {
  if (!notificationIds.length || typeof tx.listAttachmentsForEntities !== "function") return new Map();
  const rows = await tx.listAttachmentsForEntities("notification", notificationIds);
  const result = new Map();
  for (const row of rows) {
    const key = String(row.entity_id);
    const list = result.get(key) ?? [];
    list.push(mapAttachmentRow(row));
    result.set(key, list);
  }
  return result;
}

/** Notification pédagogique devenue inaccessible : visible, mais vidée de toute donnée scolaire. */
const PEDAGO_REVOKED_TITLE = "Notification indisponible";
const PEDAGO_REVOKED_BODY = "Cette information n'est plus accessible avec vos droits actuels.";

function mapRevokedPedagoNotification(row, extras = {}) {
  return {
    type: "notification",
    id: row.id,
    schoolCode: row.school_code ?? extras.schoolCode ?? "",
    eventType: row.event_type,
    sourceEntityType: null,
    sourceEntityId: null,
    senderType: row.sender_type,
    senderUserId: null,
    senderName: SYSTEM_SENDER_NAME,
    title: PEDAGO_REVOKED_TITLE,
    body: PEDAGO_REVOKED_BODY,
    message: PEDAGO_REVOKED_BODY,
    createdAt: isoOf(row.created_at),
    publishedAt: isoOf(row.published_at || row.created_at),
    readAt: row.read_at ? isoOf(row.read_at) : "",
    archivedAt: row.recipient_archived_at ? isoOf(row.recipient_archived_at) : "",
    status: row.read_at ? "Lu" : "Non lu",
    attachments: [],
    navigationTarget: {},
    metadataSafe: {},
    accessRevoked: true,
  };
}

/**
 * PEDAGO-PROGRESSION-01 / PR 3 — réautorisation à chaque lecture : droits pédagogiques,
 * affectation, rattachement Parent–Élève, module et mode « validée uniquement » relus par les
 * fonctions canoniques du module. Contexte réduit aux accès encore valides, ou accès perdu.
 */
async function withCurrentPedagoAccess(tx, schoolId, userId, rows) {
  const decisions = await reauthorizePedagoRecipients(tx, { schoolId, userId }, rows);
  if (!decisions.size) return rows;
  return rows.map((row) => {
    const decision = decisions.get(String(row?.id));
    if (!decision) return row;
    return decision.allowed
      ? { ...row, recipient_context: decision.context }
      : { ...row, recipient_context: {}, pedago_access_revoked: true };
  });
}

function mapNotification(row, extras = {}) {
  if (row?.pedago_access_revoked) return mapRevokedPedagoNotification(row, extras);
  return {
    type: "notification",
    id: row.id,
    schoolCode: row.school_code ?? extras.schoolCode ?? "",
    eventType: row.event_type,
    sourceEntityType: row.source_entity_type,
    sourceEntityId: row.source_entity_id,
    senderType: row.sender_type,
    senderUserId: row.sender_user_id ?? null,
    senderName: row.sender_name || (row.sender_type === "system" ? SYSTEM_SENDER_NAME : ""),
    title: row.title,
    body: row.body,
    message: row.body,
    createdAt: isoOf(row.created_at),
    publishedAt: isoOf(row.published_at || row.created_at),
    readAt: row.read_at ? isoOf(row.read_at) : "",
    archivedAt: row.recipient_archived_at ? isoOf(row.recipient_archived_at) : "",
    status: row.read_at ? "Lu" : "Non lu",
    attachments: extras.attachments ?? [],
    navigationTarget: recipientNavigationTarget(row),
    metadataSafe: typeof row.metadata === "string" ? JSON.parse(row.metadata || "{}") : (row.metadata ?? {}),
    ...concernedStudentsOf(row),
  };
}

/**
 * Cible servie au destinataire. Pédagogie : vue d'arrivée calculée depuis le contexte de CE
 * destinataire (valideur, enseignant, parent, élève), puis contrôlée par
 * `sanitizeNavigationTargets` (identifiants d'un autre établissement ⇒ cible vidée).
 */
function recipientNavigationTarget(row) {
  const raw = typeof row.navigation_target === "string" ? JSON.parse(row.navigation_target || "{}") : (row.navigation_target ?? {});
  if (!isPedagoOutboxEventType(row?.event_type)) return raw;
  return pedagoRecipientNavigation(raw, row?.recipient_context);
}

/**
 * PEDAGO-PROGRESSION-01 / PR 3 — enfants concernés, tirés du contexte du destinataire courant
 * uniquement (jamais celui d'un autre destinataire). Champ additif, absent hors pédagogie.
 */
function concernedStudentsOf(row) {
  if (!isPedagoOutboxEventType(row?.event_type)) return {};
  let context = row?.recipient_context ?? {};
  if (typeof context === "string") {
    try {
      context = JSON.parse(context || "{}");
    } catch {
      context = {};
    }
  }
  const ids = Array.isArray(context?.studentIds)
    ? context.studentIds.filter((id) => /^[0-9a-f-]{36}$/i.test(String(id)))
    : [];
  return ids.length ? { concernedStudentIds: ids } : {};
}

async function loadVisible(tx, notificationId, schoolId, userId) {
  const row = await tx.one(
    `SELECT n.*, s.school_code, r.user_id AS recipient_user_id,
            r.read_at, r.archived_at AS recipient_archived_at, r.recipient_kind, r.recipient_context
     FROM communication_notifications n
     JOIN schools s ON s.id = n.school_id
     LEFT JOIN notification_recipients r ON r.notification_id = n.id AND r.user_id = $2 AND r.school_id = n.school_id
     WHERE n.id::text = $1 AND n.school_id = $3::uuid`,
    [notificationId, userId, schoolId],
  );
  // Notifications:UPDATE n'autorise jamais la lecture des notifications privées d'autrui.
  // Seul l'auteur d'une notification manuelle conserve le droit de consulter son propre envoi.
  const authorOfManual = row?.event_type === "notification.manual"
    && row?.sender_user_id != null && String(row.sender_user_id) === String(userId);
  if (!row || (!row.recipient_user_id && !authorOfManual)) throw notFound();
  return row;
}

async function isInAppVisible(store, { userId, schoolId } = {}) {
  try {
    const enabled = await enabledChannelsForUser(store, { userId, schoolId });
    return enabled.includes("IN_APP");
  } catch {
    return false;
  }
}

function rowPolicyCategories(row, viewerCategories) {
  const fromSnapshot = recipientCategoriesFromContext(row.recipient_context);
  if (fromSnapshot.length) return fromSnapshot;
  if (isSchoolWideRecipientKind(row.recipient_kind)) return viewerCategories;
  return undefined;
}

function rowAllowsInApp(row, schoolPolicy, viewerCategories) {
  const channels = resolveAllowedChannels({
    eventType: row.event_type,
    recipient: row.recipient_kind,
    recipientCategories: rowPolicyCategories(row, viewerCategories),
    schoolPolicy,
    userPreferences: { IN_APP: true, PUSH: true, EMAIL: true },
  });
  return channels.includes("IN_APP");
}

async function allowsInAppForRow(store, schoolId, row, userVisible, viewerCategories) {
  if (!userVisible) return false;
  try {
    const schoolPolicy = await getSchoolPolicyEventsBySchoolId(store, schoolId);
    const categories = viewerCategories
      || (isSchoolWideRecipientKind(row.recipient_kind)
        ? await resolveUserRecipientCategories(store, { userId: row.user_id, schoolId })
        : undefined);
    return rowAllowsInApp(row, schoolPolicy, categories);
  } catch {
    return false;
  }
}

async function fetchRecipientPage(tx, { schoolId, userId, cursor, limit }) {
  const params = [schoolId, userId];
  let cursorSql = "";
  if (cursor?.at && cursor?.id) {
    params.push(cursor.at, cursor.id);
    cursorSql = `AND (n.created_at, n.id) < ($3::timestamptz, $4::uuid)`;
  }
  params.push(limit + 1);
  return tx.all(
    `SELECT n.*, n.school_id::text AS scoped_school_id, s.school_code,
            r.read_at, r.archived_at AS recipient_archived_at, r.recipient_kind, r.recipient_context
     FROM notification_recipients r
     JOIN communication_notifications n ON n.id = r.notification_id AND n.school_id = r.school_id
     JOIN schools s ON s.id = n.school_id
     WHERE r.school_id = $1::uuid AND r.user_id = $2::uuid AND r.archived_at IS NULL
       ${cursorSql}
     ORDER BY n.created_at DESC, n.id DESC
     LIMIT $${params.length}`,
    params,
  );
}

async function list(store, principal, query = {}) {
  const userId = actorUserId(principal);
  if (!userId) throw createClientsError(403, "Non authentifié.", CLIENTS_ERROR.FORBIDDEN);
  const { school, schoolCode, tx } = await requireSchool(store, principal, query);
  if (!(await isInAppVisible(tx, { userId, schoolId: school.id }))) {
    return { items: [], nextCursor: null };
  }
  const limit = parseLimit(query);
  let scanCursor = parseCursor(query.cursor);
  const schoolPolicy = await getSchoolPolicyEventsBySchoolId(tx, school.id);
  const viewerCategories = await resolveUserRecipientCategories(tx, { userId, schoolId: school.id });
  const visible = [];
  let rawExhausted = false;
  while (visible.length <= limit && !rawExhausted) {
    const rows = await fetchRecipientPage(tx, {
      schoolId: school.id,
      userId,
      cursor: scanCursor,
      limit,
    });
    if (rows.length < limit + 1) rawExhausted = true;
    if (!rows.length) break;
    const last = rows.at(-1);
    scanCursor = { at: last.created_at, id: last.id };
    for (const row of rows) {
      const allowed = resolveAllowedChannels({
        eventType: row.event_type,
        recipient: row.recipient_kind,
        recipientCategories: rowPolicyCategories(row, viewerCategories),
        schoolPolicy,
        userPreferences: { IN_APP: true, PUSH: true, EMAIL: true },
      });
      if (!allowed.includes("IN_APP")) continue;
      visible.push(row);
      if (visible.length > limit) break;
    }
  }
  const page = await withCurrentPedagoAccess(tx, school.id, userId, visible.slice(0, limit));
  const attachments = await hydrateAttachments(tx, page.map((row) => row.id));
  const items = page.map((row) => mapNotification(row, { schoolCode, attachments: attachments.get(String(row.id)) ?? [] }));
  return {
    items: await sanitizeNavigationTargets(tx, school.id, items),
    nextCursor: visible.length > limit ? makeCursor(page.at(-1)?.created_at, page.at(-1)?.id) : null,
  };
}

// Un tap Push ne donne pas accès au contenu IN_APP. Ce mode ne sert que le pointeur
// pédagogique d'une livraison effectivement envoyée au destinataire courant.
const PEDAGO_PUSH_OPEN = "pedago-push-open";

async function pedagoPushTarget(tx, school, userId, row, schoolCode) {
  if (!isPedagoOutboxEventType(row.event_type) || !row.recipient_user_id || row.recipient_archived_at) throw notFound();
  const [current] = await withCurrentPedagoAccess(tx, school.id, userId, [row]);
  if (current.pedago_access_revoked) throw notFound();
  const enabled = await enabledChannelsForUser(tx, { userId, schoolId: school.id });
  const schoolPolicy = await getSchoolPolicyEventsBySchoolId(tx, school.id);
  const categories = await resolveUserRecipientCategories(tx, { userId, schoolId: school.id });
  const allowed = resolveAllowedChannels({
    eventType: row.event_type,
    recipient: row.recipient_kind,
    recipientCategories: rowPolicyCategories(current, categories),
    schoolPolicy,
    userPreferences: { IN_APP: enabled.includes("IN_APP"), PUSH: enabled.includes("PUSH"), EMAIL: false },
  });
  if (!allowed.includes("PUSH")) throw notFound();
  const delivery = await tx.one(
    `SELECT id FROM communication_channel_deliveries
      WHERE notification_id = $1::uuid AND school_id = $2::uuid AND user_id = $3::uuid
        AND channel = 'PUSH' AND status = 'sent' LIMIT 1`,
    [row.id, school.id, userId],
  );
  if (!delivery) throw notFound();
  const [result] = await sanitizeNavigationTargets(tx, school.id, [{
    id: row.id,
    schoolCode: row.school_code ?? schoolCode,
    navigationTarget: recipientNavigationTarget(current),
  }]);
  if (!Object.keys(result.navigationTarget ?? {}).length) throw notFound();
  return result;
}

async function get(store, notificationId, principal, query = {}) {
  const userId = actorUserId(principal);
  if (!userId) throw createClientsError(403, "Non authentifié.", CLIENTS_ERROR.FORBIDDEN);
  const { school, schoolCode, tx } = await requireSchool(store, principal, query);
  if (query.purpose === PEDAGO_PUSH_OPEN) {
    const row = await loadVisible(tx, notificationId, school.id, userId);
    return pedagoPushTarget(tx, school, userId, row, schoolCode);
  }
  if (!(await isInAppVisible(tx, { userId, schoolId: school.id }))) throw notFound();
  const row = await loadVisible(tx, notificationId, school.id, userId);
  const viewerCategories = await resolveUserRecipientCategories(tx, { userId, schoolId: school.id });
  if (!(await allowsInAppForRow(tx, school.id, row, true, viewerCategories))) throw notFound();
  const [current] = await withCurrentPedagoAccess(tx, school.id, userId, [row]);
  const attachments = (await hydrateAttachments(tx, [row.id])).get(String(row.id)) ?? [];
  const [item] = await sanitizeNavigationTargets(tx, school.id, [mapNotification(current, { schoolCode, attachments })]);
  return item;
}

async function unreadCount(store, principal, query = {}) {
  const userId = actorUserId(principal);
  if (!userId) throw createClientsError(403, "Non authentifié.", CLIENTS_ERROR.FORBIDDEN);
  const { school, tx } = await requireSchool(store, principal, query);
  if (!(await isInAppVisible(tx, { userId, schoolId: school.id }))) return { count: 0 };
  const rows = await tx.all(
    `SELECT n.event_type, r.recipient_kind, r.recipient_context
     FROM notification_recipients r
     JOIN communication_notifications n ON n.id = r.notification_id AND n.school_id = r.school_id
     WHERE r.school_id = $1::uuid AND r.user_id = $2::uuid AND r.read_at IS NULL AND r.archived_at IS NULL`,
    [school.id, userId],
  );
  const schoolPolicy = await getSchoolPolicyEventsBySchoolId(tx, school.id);
  const viewerCategories = await resolveUserRecipientCategories(tx, { userId, schoolId: school.id });
  let count = 0;
  for (const row of rows) {
    const allowed = resolveAllowedChannels({
      eventType: row.event_type,
      recipient: row.recipient_kind,
      recipientCategories: rowPolicyCategories(row, viewerCategories),
      schoolPolicy,
      userPreferences: { IN_APP: true, PUSH: true, EMAIL: true },
    });
    if (allowed.includes("IN_APP")) count += 1;
  }
  return { count };
}

async function markRead(store, notificationId, principal, auditMeta, query = {}) {
  const userId = actorUserId(principal);
  if (!userId) throw createClientsError(403, "Non authentifié.", CLIENTS_ERROR.FORBIDDEN);
  const { school, schoolCode } = await requireSchool(store, principal, query);
  return store.withTransaction(async (tx) => {
    const before = await loadVisible(tx, notificationId, school.id, userId);
    const pushOpen = query.purpose === PEDAGO_PUSH_OPEN;
    if (pushOpen) {
      await pedagoPushTarget(tx, school, userId, before, schoolCode);
    } else if (isPedagoOutboxEventType(before.event_type)) {
      const userVisible = await isInAppVisible(tx, { userId, schoolId: school.id });
      const categories = await resolveUserRecipientCategories(tx, { userId, schoolId: school.id });
      if (!(await allowsInAppForRow(tx, school.id, before, userVisible, categories))) throw notFound();
      const [current] = await withCurrentPedagoAccess(tx, school.id, userId, [before]);
      const [item] = await sanitizeNavigationTargets(tx, school.id, [mapNotification(current, { schoolCode })]);
      // Le refus doit précéder l'UPDATE et l'audit : une notification inaccessible reste non lue.
      if (current.pedago_access_revoked || !Object.keys(item.navigationTarget ?? {}).length) {
        if (before.recipient_archived_at) throw notFound();
        return item;
      }
    }
    const recipient = await tx.one(
      `UPDATE notification_recipients
       SET read_at = COALESCE(read_at, NOW())
       WHERE notification_id = $1::uuid AND user_id = $2::uuid AND school_id = $3::uuid AND archived_at IS NULL
       RETURNING *`,
      [notificationId, userId, school.id],
    );
    if (!recipient) throw notFound();
    if (typeof tx.recordClientsAudit === "function" && auditMeta) {
      await tx.recordClientsAudit({
        schoolCode,
        userId,
        action: "mark_notification_read",
        entityType: "notification",
        entityId: notificationId,
        newValue: { readAt: isoOf(recipient.read_at) },
        ipAddress: auditMeta.ipAddress,
        userAgent: auditMeta.userAgent,
      });
    }
    if (pushOpen) {
      const row = await loadVisible(tx, notificationId, school.id, userId);
      // Réautorisation après UPDATE : une perte d'accès annule toute la transaction.
      return { ...await pedagoPushTarget(tx, school, userId, row, schoolCode), readAt: isoOf(recipient.read_at) };
    }
    const row = await loadVisible(tx, notificationId, school.id, userId, false);
    const userVisible = await isInAppVisible(tx, { userId, schoolId: school.id });
    const viewerCategories = await resolveUserRecipientCategories(tx, { userId, schoolId: school.id });
    if (!(await allowsInAppForRow(tx, school.id, row, userVisible, viewerCategories))) throw notFound();
    const [current] = await withCurrentPedagoAccess(tx, school.id, userId, [row]);
    if (current.pedago_access_revoked) throw notFound();
    const attachments = (await hydrateAttachments(tx, [row.id])).get(String(row.id)) ?? [];
    const [item] = await sanitizeNavigationTargets(tx, school.id, [mapNotification(current, { schoolCode, attachments })]);
    if (isPedagoOutboxEventType(row.event_type) && !Object.keys(item.navigationTarget ?? {}).length) throw notFound();
    return item;
  });
}

async function archive(store, notificationId, principal, auditMeta, query = {}) {
  const userId = actorUserId(principal);
  if (!userId) throw createClientsError(403, "Non authentifié.", CLIENTS_ERROR.FORBIDDEN);
  const { school, schoolCode } = await requireSchool(store, principal, query);
  return store.withTransaction(async (tx) => {
    const recipient = await tx.one(
      `UPDATE notification_recipients
       SET archived_at = COALESCE(archived_at, NOW())
       WHERE notification_id = $1::uuid AND user_id = $2::uuid AND school_id = $3::uuid
       RETURNING *`,
      [notificationId, userId, school.id],
    );
    if (!recipient) throw notFound();
    if (typeof tx.recordClientsAudit === "function" && auditMeta) {
      await tx.recordClientsAudit({
        schoolCode,
        userId,
        action: "archive_notification",
        entityType: "notification",
        entityId: notificationId,
        newValue: { archivedAt: isoOf(recipient.archived_at) },
        ipAddress: auditMeta.ipAddress,
        userAgent: auditMeta.userAgent,
      });
    }
    return { id: notificationId, archivedAt: isoOf(recipient.archived_at) };
  });
}

async function uploadAttachment(store, principal, { buffer, fileName, mimeType }, query = {}) {
  const userId = actorUserId(principal);
  if (!userId) throw createClientsError(403, "Non authentifié.", CLIENTS_ERROR.FORBIDDEN);
  const { school } = await requireSchool(store, principal, query);
  const safe = validateUploadBuffer(buffer, mimeType, fileName);
  let storageKey = null;
  try {
    storageKey = await persistAttachmentBytes(school.id, buffer);
    const tx = openTx(store);
    const row = await tx.insertAttachment({
      schoolId: school.id,
      entityType: "notification",
      entityId: null,
      fileName: safe.fileName,
      mimeType: safe.mimeType,
      fileSize: safe.fileSize,
      storageKey,
      uploadedByUserId: userId,
      status: "uploaded",
    });
    return mapAttachmentRow(row);
  } catch (error) {
    if (storageKey) await removeStoredAttachment(storageKey);
    throw error;
  }
}

async function bindAttachments(tx, { schoolId, notificationId, uploadedByUserId, attachmentIds }) {
  const ids = [...new Set((attachmentIds ?? []).map(asTrimmed).filter(Boolean))];
  if (!ids.length) return [];
  if (ids.length > MAX_ATTACHMENTS) throw createClientsError(400, `Trop de pièces jointes (max ${MAX_ATTACHMENTS}).`);
  const rows = await tx.all(
    `UPDATE communication_attachments
     SET entity_id = $2, status = 'attached'
     WHERE id = ANY($1::uuid[]) AND school_id = $3 AND uploaded_by_user_id = $4
       AND entity_type = 'notification' AND entity_id IS NULL AND status = 'uploaded'
     RETURNING *`,
    [ids, notificationId, schoolId, uploadedByUserId],
  );
  if (rows.length !== ids.length) throw createClientsError(400, "Pièce jointe invalide ou déjà associée.");
  return rows.map(mapAttachmentRow);
}

async function createManual(store, rawPayload, principal, auditMeta, idempotencyKey) {
  const payload = ignoreClientScope(rawPayload);
  const userId = actorUserId(principal);
  const key = asTrimmed(idempotencyKey);
  if (!userId) throw createClientsError(403, "Non authentifié.", CLIENTS_ERROR.FORBIDDEN);
  if (!key) throw createClientsError(400, "Idempotency-Key obligatoire.");
  const title = asTrimmed(payload.title);
  const body = asTrimmed(payload.body || payload.message);
  if (!title || !body) throw createClientsError(400, "Titre et message obligatoires.");
  if (title.length > TITLE_MAX_LENGTH || body.length > BODY_MAX_LENGTH) throw createClientsError(400, "Notification trop longue.");
  const audience = parseAudience(payload);
  const { school, schoolCode } = await requireSchool(store, principal, rawPayload);
  return store.withTransaction(async (tx) => {
    const author = await tx.getUserById(userId);
    if (!author || (author.school_id && String(author.school_id) !== String(school.id))) {
      throw createClientsError(403, "Auteur non autorisé.", CLIENTS_ERROR.FORBIDDEN);
    }
    // C4-09 — sender spoof ignoré : seul le principal authentifié fait autorité.
    const eventKey = `notification.manual:${school.id}:${key}`;
    let row = await tx.one(`SELECT * FROM communication_notifications WHERE event_key = $1`, [eventKey]);
    if (!row) {
      row = await tx.one(
        `INSERT INTO communication_notifications (
           school_id, event_key, event_type, source_entity_type, source_entity_id,
           title, body, sender_type, sender_user_id, sender_name,
           navigation_target, metadata, status, created_at, published_at
         ) VALUES ($1,$2,'notification.manual','notification',$3,$4,$5,'user',$6,$7,$8::jsonb,$9::jsonb,'published',NOW(),NOW())
         RETURNING *`,
        [school.id, eventKey, crypto.randomUUID(), title, body, userId, displayName(author), JSON.stringify(payload.navigationTarget ?? {}), JSON.stringify({ audience })],
      );
      const recipients = await resolveManualRecipients(tx, school.id, audience);
      for (const recipient of recipients) {
        await tx.query(
          `INSERT INTO notification_recipients (
             notification_id, school_id, user_id, recipient_kind, recipient_context, created_at
           ) VALUES ($1,$2,$3,$4,$5::jsonb,NOW())
           ON CONFLICT (notification_id, user_id) DO NOTHING`,
          [row.id, school.id, recipient.userId, recipient.kind, JSON.stringify(recipient.context ?? {})],
        );
      }
      await bindAttachments(tx, {
        schoolId: school.id,
        notificationId: row.id,
        uploadedByUserId: userId,
        attachmentIds: payload.attachmentIds,
      });
      if (typeof tx.recordClientsAudit === "function") {
        await tx.recordClientsAudit({
          schoolCode,
          userId,
          action: "create_internal_notification",
          entityType: "notification",
          entityId: row.id,
          newValue: { eventKey, recipientCount: recipients.length },
          ipAddress: auditMeta?.ipAddress,
          userAgent: auditMeta?.userAgent,
        });
      }
    }
    await tx.query(
      `INSERT INTO communication_event_outbox (
         event_key, event_type, school_id, actor_user_id, source_entity_type, source_entity_id, payload, status
       ) VALUES ($1,'notification.manual',$2,$3,'notification',$4,$5::jsonb,'pending')
       ON CONFLICT (event_key) DO NOTHING`,
      [eventKey, school.id, userId, row.source_entity_id || row.id, JSON.stringify({ audience })],
    );
    const recipientRow = await tx.one(
      `SELECT n.*, s.school_code, r.read_at, r.archived_at AS recipient_archived_at
       FROM communication_notifications n JOIN schools s ON s.id = n.school_id
       LEFT JOIN notification_recipients r ON r.notification_id = n.id AND r.user_id = $2
       WHERE n.id = $1`,
      [row.id, userId],
    );
    const attachments = (await hydrateAttachments(tx, [row.id])).get(String(row.id)) ?? [];
    return mapNotification(recipientRow || { ...row, school_code: schoolCode }, { schoolCode, attachments });
  });
}

async function downloadAttachment(store, attachmentId, principal, query = {}) {
  const userId = actorUserId(principal);
  if (!userId) throw createClientsError(403, "Non authentifié.", CLIENTS_ERROR.FORBIDDEN);
  const { school, tx } = await requireSchool(store, principal, query);
  const attachment = await tx.getAttachmentById(attachmentId);
  if (!attachment || attachment.school_id !== school.id || attachment.entity_type !== "notification") throw notFound();
  if (attachment.status === "uploaded" && !attachment.entity_id) {
    if (String(attachment.uploaded_by_user_id) !== String(userId)) throw notFound();
  } else {
    const authorized = await tx.one(
      `SELECT 1 FROM communication_notifications n
       LEFT JOIN notification_recipients r
         ON r.notification_id = n.id AND r.user_id = $2::uuid AND r.school_id = n.school_id
       WHERE n.id = $1::uuid AND n.school_id = $3::uuid
         AND (r.user_id IS NOT NULL OR (n.event_type = 'notification.manual' AND n.sender_user_id = $2::uuid))`,
      [attachment.entity_id, userId, school.id],
    );
    if (!authorized) throw notFound();
  }
  const bytes = await readAttachmentBytes(attachment.storage_key);
  return { bytes, fileName: attachment.file_name, mimeType: attachment.mime_type };
}

/**
 * Résolution fail-closed du compte d'un enseignant.
 * `teachers.user_id` est un FK nu vers `users(id)` : aucune contrainte n'impose
 * que le compte lié appartienne à l'école de la fiche enseignant. La jointure
 * sur `users.school_id` rend l'invariant tenant obligatoire côté requête.
 */
async function resolveTenantTeacherUserId(tx, teacherId, schoolId) {
  const tid = String(teacherId ?? "").trim();
  if (!tid) return null;
  const row = await tx.one(
    `SELECT u.id AS user_id
     FROM teachers t
     JOIN users u
       ON u.id = t.user_id
      AND u.school_id = t.school_id
      AND COALESCE(u.status, 'active') = 'active'
     WHERE t.id = $1
       AND t.school_id = $2
       AND COALESCE(t.status, 'active') = 'active'`,
    [tid, schoolId],
  );
  return row?.user_id ?? null;
}

async function eventSpec(tx, event) {
  const sourceId = event.source_entity_id;
  const schoolId = event.school_id;
  const eventType = event.event_type;
  const recipients = new Map();
  const add = (id, kind = "user", context = {}) => {
    if (id && String(id) !== String(event.actor_user_id || "")) recipients.set(String(id), { userId: id, kind, context });
  };
  // Une annonce reprend exactement le snapshot C3, y compris son auteur s'il est destinataire.
  const addExact = (id, kind = "user", context = {}) => {
    if (id) recipients.set(String(id), { userId: id, kind, context });
  };
  let title = "Nouvelle notification";
  let body = "Une nouvelle information est disponible dans Somafrik.";
  let navigationTarget = {};
  let metadata = {};

  if (eventType === "communication.message.created") {
    const message = await tx.one(
      `SELECT m.*, c.id AS conversation_id FROM school_messages m
       JOIN school_conversations c ON c.id = m.conversation_id
       WHERE m.id = $1 AND m.school_id = $2`, [sourceId, schoolId]);
    if (!message) throw new Error("Message source introuvable");
    const rows = await tx.all(
      `SELECT user_id FROM school_conversation_participants
       WHERE conversation_id = $1 AND school_id = $2 AND COALESCE(status,'active')='active'`,
      [message.conversation_id, schoolId],
    );
    for (const row of rows) add(row.user_id, "participant", { conversationId: message.conversation_id });
    title = "Nouveau message";
    body = "Vous avez reçu un nouveau message.";
    navigationTarget = { type: "conversation", conversationId: message.conversation_id, messageId: message.id };
  } else if (eventType === "communication.announcement.published") {
    const announcement = await tx.one(`SELECT id, title FROM announcements WHERE id = $1 AND school_id = $2`, [sourceId, schoolId]);
    if (!announcement) throw new Error("Annonce source introuvable");
    const rows = await tx.all(
      `SELECT user_id, recipient_kind, audience_reason FROM announcement_recipients WHERE announcement_id = $1 AND school_id = $2`,
      [sourceId, schoolId],
    );
    for (const row of rows) {
      const parsed = typeof row.audience_reason === "string"
        ? (() => {
          try {
            return JSON.parse(row.audience_reason || "{}");
          } catch {
            return {};
          }
        })()
        : (row.audience_reason || {});
      const rawKinds = Array.isArray(parsed.kinds) && parsed.kinds.length
        ? parsed.kinds
        : [row.recipient_kind].filter(Boolean);
      const kinds = await snapshotRecipientKinds(tx, {
        userId: row.user_id,
        schoolId,
        kind: row.recipient_kind,
        context: { kinds: rawKinds },
      });
      if (!kinds.length) continue;
      addExact(row.user_id, row.recipient_kind, { announcementId: sourceId, kinds });
    }
    title = "Nouvelle annonce";
    body = announcement.title ? `Une nouvelle annonce est disponible : ${announcement.title}` : "Une nouvelle annonce est disponible.";
    navigationTarget = { type: "announcement", announcementId: sourceId };
  } else if (eventType === "attendance.student.absent") {
    const attendance = await tx.one(
      `SELECT a.*, trim(concat(st.first_name,' ',st.last_name)) AS student_name
       FROM attendance a JOIN students st ON st.id = a.student_id
       WHERE a.id = $1 AND a.school_id = $2`, [sourceId, schoolId]);
    if (!attendance) throw new Error("Présence source introuvable");
    const parentIds = await tx.listParentUserIdsForStudent(schoolId, attendance.student_id);
    for (const id of parentIds) add(id, "parent", { studentId: attendance.student_id });
    title = "Absence enregistrée";
    body = `${attendance.student_name || "Un élève"} a été signalé(e) absent(e).`;
    navigationTarget = { type: "attendance", studentId: attendance.student_id, attendanceId: sourceId };
    metadata = { attendanceDate: attendance.attendance_date };
  } else if (eventType === "attendance.student.late") {
    const attendance = await tx.one(
      `SELECT a.*, trim(concat(st.first_name,' ',st.last_name)) AS student_name
       FROM attendance a JOIN students st ON st.id = a.student_id
       WHERE a.id = $1 AND a.school_id = $2`, [sourceId, schoolId]);
    if (!attendance) throw new Error("Présence source introuvable");
    const parentIds = await tx.listParentUserIdsForStudent(schoolId, attendance.student_id);
    for (const id of parentIds) add(id, "parent", { studentId: attendance.student_id });
    title = "Retard enregistré";
    body = "Un retard a été enregistré pour votre enfant.";
    navigationTarget = { type: "attendance", studentId: attendance.student_id, attendanceId: sourceId };
    metadata = { attendanceDate: attendance.attendance_date };
  } else if (eventType === "pedagogy.grade.published") {
    const grade = await tx.one(
      `SELECT g.*, st.student_code, trim(concat(st.first_name,' ',st.last_name)) AS student_name
       FROM grades g JOIN students st ON st.id = g.student_id
       WHERE g.id = $1 AND g.school_id = $2`, [sourceId, schoolId]);
    if (!grade) throw new Error("Note source introuvable");
    const parentIds = await tx.listParentUserIdsForStudent(schoolId, grade.student_id);
    for (const id of parentIds) add(id, "parent", { studentId: grade.student_id });
    const studentUser = await tx.one(
      `SELECT id FROM users WHERE school_id = $1 AND user_code = $2 AND COALESCE(status,'active')='active' LIMIT 1`,
      [schoolId, grade.student_code],
    );
    if (studentUser) add(studentUser.id, "student", { studentId: grade.student_id });
    title = "Nouvelle note disponible";
    body = "Une nouvelle note est disponible dans Somafrik.";
    navigationTarget = { type: "grade", studentId: grade.student_id, gradeId: sourceId };
  } else if (eventType === "pedagogy.report_card.published") {
    const card = await tx.one(
      `SELECT rc.*, st.student_code
       FROM report_cards rc JOIN students st ON st.id = rc.student_id
       WHERE rc.id = $1 AND rc.school_id = $2`, [sourceId, schoolId]);
    if (!card) throw new Error("Bulletin source introuvable");
    const parentIds = await tx.listParentUserIdsForStudent(schoolId, card.student_id);
    for (const id of parentIds) add(id, "parent", { studentId: card.student_id });
    const studentUser = await tx.one(
      `SELECT id FROM users WHERE school_id = $1 AND user_code = $2 AND COALESCE(status,'active')='active' LIMIT 1`,
      [schoolId, card.student_code],
    );
    if (studentUser) add(studentUser.id, "student", { studentId: card.student_id });
    title = "Bulletin disponible";
    body = "Un nouveau bulletin scolaire est disponible.";
    navigationTarget = {
      type: "report_card",
      studentId: card.student_id,
      reportCardId: sourceId,
      termId: card.term_id,
      academicYearId: card.academic_year_id,
    };
    metadata = { termId: card.term_id, academicYearId: card.academic_year_id };
  } else if (eventType === "finance.payment.recorded") {
    const payment = await tx.one(
      `SELECT p.*, trim(concat(st.first_name,' ',st.last_name)) AS student_name
       FROM payments p JOIN students st ON st.id = p.student_id
       WHERE p.id = $1 AND p.school_id = $2`, [sourceId, schoolId]);
    if (!payment) throw new Error("Paiement source introuvable");
    const parentIds = await tx.listParentUserIdsForStudent(schoolId, payment.student_id);
    for (const id of parentIds) add(id, "parent", { studentId: payment.student_id });
    title = "Paiement enregistré";
    body = `Un paiement a été enregistré pour ${payment.student_name || "l'élève"}.`;
    navigationTarget = { type: "payment", studentId: payment.student_id, paymentId: sourceId };
    metadata = { paymentCode: payment.payment_code, paymentDate: payment.payment_date };
  } else if (eventType === "finance.payment.due") {
    const obligation = await tx.one(
      `SELECT o.*, trim(concat(st.first_name,' ',st.last_name)) AS student_name
       FROM student_fee_obligations o JOIN students st ON st.id = o.student_id
       WHERE o.id = $1 AND o.school_id = $2
       FOR UPDATE OF o`, [sourceId, schoolId]);
    if (!isPaymentDueEligible(obligation)) {
      return { title: "", body: "", navigationTarget: {}, metadata: {}, recipients: [] };
    }
    const parentIds = await tx.listParentUserIdsForStudent(schoolId, obligation.student_id);
    for (const id of parentIds) add(id, "parent", { studentId: obligation.student_id });
    if (typeof tx.listSchoolAdminUserIds === "function") {
      for (const id of await tx.listSchoolAdminUserIds(schoolId)) {
        add(id, "school_admin", { studentId: obligation.student_id });
      }
    }
    title = "Paiement arrivé à échéance";
    body = "Un paiement scolaire est arrivé à échéance.";
    navigationTarget = {
      type: "finance_obligation",
      studentId: obligation.student_id,
      obligationId: sourceId,
    };
    metadata = {
      dueDate: obligation.due_date,
      feeType: obligation.fee_type,
      periodLabel: obligation.period_label,
    };
  } else if (eventType === "planning.timetable.changed") {
    const payload = (() => {
      const raw = event.payload;
      if (raw && typeof raw === "object") return raw;
      if (typeof raw === "string") {
        try {
          return JSON.parse(raw);
        } catch {
          return {};
        }
      }
      return {};
    })();
    const classId = String(payload.classId ?? "").trim();
    const teacherId = String(payload.teacherId ?? "").trim();
    const previousTeacherId = String(payload.previousTeacherId ?? "").trim();
    const resolveTeacherUser = (tid) => resolveTenantTeacherUserId(tx, tid, schoolId);
    const assigneeUserId = await resolveTeacherUser(teacherId);
    if (assigneeUserId) {
      add(assigneeUserId, "teacher", { weeklySlotId: sourceId, classId, role: "assignee" });
    }
    if (previousTeacherId && previousTeacherId !== teacherId) {
      const previousUserId = await resolveTeacherUser(previousTeacherId);
      if (previousUserId) {
        add(previousUserId, "teacher", { weeklySlotId: sourceId, classId, role: "previous_assignee" });
      }
    }
    if (typeof tx.listSchoolAdminUserIds === "function") {
      for (const id of await tx.listSchoolAdminUserIds(schoolId)) {
        add(id, "school_admin", { weeklySlotId: sourceId, classId });
      }
    }
    title = "Emploi du temps modifié";
    body = "Une modification a été apportée à l'emploi du temps.";
    navigationTarget = {
      type: "timetable",
      weeklySlotId: sourceId,
      classId: classId || null,
    };
    metadata = {
      weeklySlotId: sourceId,
      changeRevision: payload.changeRevision ?? null,
      classId: classId || null,
      academicYearId: payload.academicYearId ?? null,
      dayOfWeek: payload.dayOfWeek ?? null,
      startTime: payload.startTime ?? null,
      endTime: payload.endTime ?? null,
      teacherId: teacherId || null,
      previousTeacherId: previousTeacherId || null,
    };
  } else if (eventType === "planning.teacher.replacement") {
    const payload = (() => {
      const raw = event.payload;
      if (raw && typeof raw === "object") return raw;
      if (typeof raw === "string") {
        try {
          return JSON.parse(raw);
        } catch {
          return {};
        }
      }
      return {};
    })();
    const action = String(payload.action ?? "").trim();
    const classId = String(payload.classId ?? "").trim();
    const originalTeacherId = String(payload.originalTeacherId ?? "").trim();
    const substituteTeacherId = String(payload.substituteTeacherId ?? "").trim();
    const previousSubstituteTeacherId = String(payload.previousSubstituteTeacherId ?? "").trim();
    const resolveTeacherUser = (tid) => resolveTenantTeacherUserId(tx, tid, schoolId);
    const teacherIds = new Set();
    if (originalTeacherId) teacherIds.add(originalTeacherId);
    if (substituteTeacherId) teacherIds.add(substituteTeacherId);
    if (action === "reassigned" && previousSubstituteTeacherId) {
      teacherIds.add(previousSubstituteTeacherId);
    }
    for (const tid of teacherIds) {
      const userId = await resolveTeacherUser(tid);
      if (userId) {
        addExact(userId, "teacher", { replacementId: sourceId, classId, teacherId: tid });
      }
    }
    if (classId && typeof tx.listClassParentUserIds === "function") {
      for (const row of await tx.listClassParentUserIds(schoolId, [classId])) {
        addExact(row.user_id || row.id, "parent", { replacementId: sourceId, classId });
      }
    }
    if (typeof tx.listSchoolAdminUserIds === "function") {
      for (const id of await tx.listSchoolAdminUserIds(schoolId)) {
        addExact(id, "school_admin", { replacementId: sourceId, classId });
      }
    }
    if (action === "reassigned") {
      title = "Remplacement d'enseignant modifié";
      body = "Un remplacement d'enseignant a été modifié.";
    } else if (action === "cancelled") {
      title = "Remplacement d'enseignant annulé";
      body = "Un remplacement d'enseignant a été annulé.";
    } else {
      title = "Remplacement d'enseignant";
      body = "Un remplacement d'enseignant a été planifié.";
    }
    navigationTarget = {
      type: "teacher_replacement",
      replacementId: sourceId,
      classId: classId || null,
      weeklySlotId: payload.weeklySlotId ?? null,
      occurrenceDate: payload.occurrenceDate ?? null,
    };
    metadata = {
      replacementId: sourceId,
      changeRevision: payload.changeRevision ?? null,
      action: action || null,
      weeklySlotId: payload.weeklySlotId ?? null,
      classId: classId || null,
      academicYearId: payload.academicYearId ?? null,
      occurrenceDate: payload.occurrenceDate ?? null,
      originalTeacherId: originalTeacherId || null,
      substituteTeacherId: substituteTeacherId || null,
      previousSubstituteTeacherId: previousSubstituteTeacherId || null,
      startTime: payload.startTime ?? null,
      endTime: payload.endTime ?? null,
      status: payload.status ?? null,
    };
  } else if (isPedagoOutboxEventType(eventType)) {
    // PEDAGO-PROGRESSION-01 / PR 3 : destinataires relus et réautorisés au moment du traitement.
    const spec = await pedagoNotificationSpec(tx, event);
    return { title: spec.title, body: spec.body, navigationTarget: spec.navigationTarget, metadata: spec.metadata, recipients: spec.recipients };
  } else {
    throw new Error(`Type d'événement C4 non supporté: ${eventType}`);
  }

  return { title, body, navigationTarget, metadata, recipients: [...recipients.values()] };
}

async function processOneEvent(store) {
  let currentEvent = null;
  try {
    return await store.withTransaction(async (tx) => {
      currentEvent = await tx.one(
        `SELECT * FROM communication_event_outbox
         WHERE (
           (status IN ('pending','failed') AND available_at <= NOW())
           OR (status = 'processing' AND claimed_at < NOW() - INTERVAL '2 minutes')
         )
         ORDER BY occurred_at, id
         FOR UPDATE SKIP LOCKED LIMIT 1`,
      );
      if (!currentEvent) return null;
      await tx.query(
        `UPDATE communication_event_outbox SET status='processing', claimed_at=NOW(), attempts=attempts+1, updated_at=NOW()
         WHERE id=$1`, [currentEvent.id]);
      let notification = await tx.one(`SELECT * FROM communication_notifications WHERE event_key=$1`, [currentEvent.event_key]);
      if (!notification) {
        const spec = await eventSpec(tx, currentEvent);
        if (spec.recipients.length) {
          notification = await tx.one(
            `INSERT INTO communication_notifications (
               school_id,event_id,event_key,event_type,source_entity_type,source_entity_id,
               title,body,sender_type,sender_user_id,sender_name,navigation_target,metadata,status,created_at,published_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'system',NULL,$9,$10::jsonb,$11::jsonb,'published',NOW(),NOW())
             ON CONFLICT (event_key) DO UPDATE SET event_key=EXCLUDED.event_key
             RETURNING *`,
            [currentEvent.school_id,currentEvent.id,currentEvent.event_key,currentEvent.event_type,currentEvent.source_entity_type,currentEvent.source_entity_id,
             spec.title,spec.body,SYSTEM_SENDER_NAME,JSON.stringify(spec.navigationTarget),JSON.stringify(spec.metadata)],
          );
          for (const recipient of spec.recipients) {
            await tx.query(
              `INSERT INTO notification_recipients (notification_id,school_id,user_id,recipient_kind,recipient_context,created_at)
               VALUES ($1,$2,$3,$4,$5::jsonb,NOW()) ON CONFLICT (notification_id,user_id) DO NOTHING`,
              [notification.id,currentEvent.school_id,recipient.userId,recipient.kind,JSON.stringify(recipient.context ?? {})],
            );
          }
        }
      }
      await tx.query(
        `UPDATE communication_event_outbox SET status='processed', processed_at=NOW(), last_error=NULL, updated_at=NOW() WHERE id=$1`,
        [currentEvent.id],
      );
      return notification || { id: currentEvent.id, eventKey: currentEvent.event_key };
    });
  } catch (error) {
    if (currentEvent?.id) {
      await store.withTransaction(async (tx) => {
        await tx.query(
          `UPDATE communication_event_outbox
           SET status='failed', last_error=$2, available_at=NOW() + INTERVAL '5 seconds', updated_at=NOW()
           WHERE id=$1`,
          [currentEvent.id, String(error?.message || error).slice(0, 500)],
        );
      });
    }
    throw error;
  }
}

async function drainOutbox(store, { limit = 50, logger = console } = {}) {
  const processed = [];
  for (let i = 0; i < Math.max(1, Math.min(500, Number(limit) || 50)); i += 1) {
    try {
      const row = await processOneEvent(store);
      if (row === null) break;
      processed.push(row);
    } catch (error) {
      logger.error?.("[communications-c4] event skipped, continuing drain", {
        message: String(error?.message || error).slice(0, 300),
      });
    }
  }
  return processed;
}

module.exports = {
  SYSTEM_SENDER_NAME,
  list,
  get,
  unreadCount,
  markRead,
  archive,
  createManual,
  uploadAttachment,
  downloadAttachment,
  drainOutbox,
  processOneEvent,
  mapNotification,
};