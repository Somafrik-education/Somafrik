"use strict";

/**
 * Politique mince IN_APP | PUSH | EMAIL.
 *
 * Unique caller C4 : communicationsNotificationsWorker.runOnce, après drainOutbox.
 * Délègue PUSH/EMAIL à communicationChannelFanout (aucun SDK provider ici).
 * IN_APP n'est pas re-persisté : le propriétaire reste processOneEvent.
 *
 * Préférences = canaux (IN_APP | PUSH | EMAIL), jamais des fournisseurs.
 */

const { fanOutNotificationChannels } = require("./communicationChannelFanout");
const {
  defaultEnabledChannels,
  enabledChannelsForUser,
  isMissingPrefsTable,
} = require("./communicationsPreferences");
const {
  resolveAllowedChannels,
  getDefaultSchoolNotificationSettings,
  getSchoolPolicyEventsBySchoolId,
  isSchoolWideRecipientKind,
  recipientCategoriesFromContext,
  resolveUserRecipientCategories,
  SCHOOL_POLICY_UNAVAILABLE,
} = require("./schoolNotificationPolicy");

const SUPPORTED_CHANNELS = Object.freeze(["IN_APP", "PUSH", "EMAIL"]);
const EXTERNAL_CHANNELS = Object.freeze(["PUSH", "EMAIL"]);
const COMMUNICATION_PREFS_UNAVAILABLE = "communication_preferences_unavailable";

const EVENT_EXTERNAL_CHANNEL_POLICY = Object.freeze({
  "communication.message.created": ["PUSH", "EMAIL"],
  "communication.announcement.published": ["PUSH", "EMAIL"],
  "attendance.student.absent": ["PUSH", "EMAIL"],
  "attendance.student.late": ["PUSH", "EMAIL"],
  "pedagogy.grade.published": ["PUSH", "EMAIL"],
  "pedagogy.report_card.published": ["PUSH", "EMAIL"],
  "finance.payment.recorded": ["PUSH", "EMAIL"],
  "finance.payment.due": ["PUSH", "EMAIL"],
  "planning.timetable.changed": ["PUSH", "EMAIL"],
  "planning.teacher.replacement": ["PUSH", "EMAIL"],
  "notification.manual": ["PUSH", "EMAIL"],
  // PEDAGO-PROGRESSION-01 / PR 3 : IN_APP (persisté par processOneEvent) + PUSH ; jamais EMAIL.
  "pedagogy.chapter.started": ["PUSH"],
  "pedagogy.chapter.completed": ["PUSH"],
  "pedagogy.progress.submitted": ["PUSH"],
  "pedagogy.progress.validated": ["PUSH"],
  "pedagogy.progress.correction_requested": ["PUSH"],
  "pedagogy.chapter.reopened": ["PUSH"],
});

const EVENT_MANDATORY_CHANNEL_POLICY = Object.freeze({
  "auth.password.reset": ["EMAIL"],
});

function asTrimmed(value) {
  return String(value ?? "").trim();
}

function unsupportedChannel(channel) {
  const label = asTrimmed(channel) || (channel === undefined ? "undefined" : "empty");
  const error = new Error(`unsupported_channel:${label}`);
  error.code = "unsupported_channel";
  return error;
}

function normalizeChannels(channels) {
  if (channels == null) {
    throw unsupportedChannel(channels === undefined ? "undefined" : "null");
  }
  if (!Array.isArray(channels)) {
    throw unsupportedChannel("malformed");
  }
  const normalized = [];
  for (const raw of channels) {
    if (typeof raw !== "string") {
      throw unsupportedChannel(raw);
    }
    const channel = asTrimmed(raw).toUpperCase();
    if (!channel) throw unsupportedChannel(raw);
    if (!SUPPORTED_CHANNELS.includes(channel)) {
      throw unsupportedChannel(channel);
    }
    if (!normalized.includes(channel)) normalized.push(channel);
  }
  return normalized;
}

function externalChannelsOf(channels) {
  return normalizeChannels(channels).filter((channel) => EXTERNAL_CHANNELS.includes(channel));
}

function policyChannelsForEventType(eventType) {
  const key = asTrimmed(eventType);
  const policy = EVENT_EXTERNAL_CHANNEL_POLICY[key];
  if (!policy) throw unsupportedChannel(key || "unknown_event");
  return [...policy];
}

function mandatoryChannelsForEvent(eventType) {
  const key = asTrimmed(eventType);
  const mandatory = EVENT_MANDATORY_CHANNEL_POLICY[key];
  return mandatory ? [...mandatory] : [];
}

function eventTypeFromKey(eventKey) {
  const key = asTrimmed(eventKey);
  if (!key) return "";
  const known = [
    ...Object.keys(EVENT_EXTERNAL_CHANNEL_POLICY),
    ...Object.keys(EVENT_MANDATORY_CHANNEL_POLICY),
  ].sort((left, right) => right.length - left.length);
  return known.find((type) => key === type || key.startsWith(`${type}:`)) || "";
}

function resolvePolicyChannels({ channels, eventType, eventPolicyChannels } = {}) {
  if (eventPolicyChannels !== undefined) return normalizeChannels(eventPolicyChannels);
  if (channels !== undefined) return normalizeChannels(channels);
  const key = asTrimmed(eventType);
  if (EVENT_EXTERNAL_CHANNEL_POLICY[key]) return policyChannelsForEventType(key);
  const mandatory = mandatoryChannelsForEvent(key);
  if (mandatory.length) return [...mandatory];
  if (eventType) return policyChannelsForEventType(eventType);
  throw unsupportedChannel("undefined");
}

function resolveUserEnabledChannels(userEnabledChannels) {
  if (userEnabledChannels == null) return defaultEnabledChannels();
  if (!Array.isArray(userEnabledChannels)) throw unsupportedChannel("malformed");
  if (!userEnabledChannels.length) return [];
  return normalizeChannels(userEnabledChannels);
}

function resolveEffectiveChannels({
  eventType,
  eventPolicyChannels,
  userEnabledChannels,
  channels,
} = {}) {
  const policy = resolvePolicyChannels({ channels, eventType, eventPolicyChannels });
  const mandatory = mandatoryChannelsForEvent(eventType);
  const enabled = new Set(resolveUserEnabledChannels(userEnabledChannels));
  const optional = policy.filter((channel) => enabled.has(channel));
  const effective = [];
  for (const channel of [...mandatory, ...optional]) {
    if (!SUPPORTED_CHANNELS.includes(channel)) continue;
    if (!effective.includes(channel)) effective.push(channel);
  }
  return effective;
}

function resolveChannels({ channels, eventType } = {}) {
  return resolvePolicyChannels({ channels, eventType });
}

async function loadSchoolPolicyEvents({ adapter, store, schoolId }) {
  if (adapter?.schoolNotificationPolicy) return adapter.schoolNotificationPolicy;
  if (typeof adapter?.loadSchoolNotificationPolicy === "function") {
    return adapter.loadSchoolNotificationPolicy({ schoolId });
  }
  if (store) return getSchoolPolicyEventsBySchoolId(store, schoolId);
  return getDefaultSchoolNotificationSettings().events;
}

async function resolveTargetPolicyInput({ adapter, store, target, schoolId }) {
  const kind = target.recipient_kind;
  const fromSnapshot = recipientCategoriesFromContext(
    target.recipient_context || target.recipientContext,
  );
  if (fromSnapshot.length) {
    return { recipient: kind, recipientCategories: fromSnapshot };
  }
  if (isSchoolWideRecipientKind(kind)) {
    const recipientCategories = await resolveUserRecipientCategories(store, {
      userId: target.user_id,
      schoolId: target.school_id || schoolId,
      adapter,
    });
    return { recipient: kind, recipientCategories };
  }
  return { recipient: kind };
}

async function loadEnabledChannels({ adapter, store, userId, schoolId }) {
  try {
    if (typeof adapter?.listEnabledChannels === "function") {
      return adapter.listEnabledChannels({ userId, schoolId });
    }
    if (store) return enabledChannelsForUser(store, { userId, schoolId });
    return defaultEnabledChannels();
  } catch (error) {
    if (isMissingPrefsTable(error)) return defaultEnabledChannels();
    if (error?.code === COMMUNICATION_PREFS_UNAVAILABLE) throw error;
    const wrapped = new Error(String(error?.message || COMMUNICATION_PREFS_UNAVAILABLE));
    wrapped.code = COMMUNICATION_PREFS_UNAVAILABLE;
    wrapped.cause = error;
    throw wrapped;
  }
}

async function schoolPolicyForTarget({ adapter, store, schoolId }) {
  try {
    return await loadSchoolPolicyEvents({ adapter, store, schoolId });
  } catch (error) {
    if (isMissingPrefsTable(error)) return getDefaultSchoolNotificationSettings().events;
    if (error?.code === SCHOOL_POLICY_UNAVAILABLE) throw error;
    const wrapped = new Error(String(error?.message || SCHOOL_POLICY_UNAVAILABLE));
    wrapped.code = SCHOOL_POLICY_UNAVAILABLE;
    wrapped.cause = error;
    throw wrapped;
  }
}

/**
 * Lecture des préférences / politique au moment du fan-out. Le store Clients du worker n'expose
 * pas `one`/`all` directement : on utilise sa liaison SQL (comme l'adaptateur de livraison), faute
 * de quoi les préférences utilisateur et la politique établissement seraient lues comme absentes
 * (valeurs par défaut : tous canaux ouverts).
 */
function policyQueryable(store) {
  if (store && typeof store.bind === "function" && typeof store.all !== "function") return store.bind({});
  return store;
}

async function dispatchCommunication({
  eventKey,
  eventType,
  schoolId,
  recipients,
  channels,
  payload,
  adapter,
  store,
  repository,
  pushStore,
  pushClient,
  mailer,
  env,
  now,
  logger = console,
} = {}) {
  const resolved = resolveChannels({ channels, eventType });
  const providerChannels = resolved.filter((channel) => EXTERNAL_CHANNELS.includes(channel));
  void payload;
  if (!providerChannels.length) {
    return { channels: resolved, enqueued: 0, drained: [] };
  }
  const processed = eventKey ? [{ event_key: eventKey, eventKey, event_type: eventType }] : [];
  const drained = await fanOutNotificationChannels({
    store,
    repository,
    processed,
    adapter,
    pushStore,
    pushClient,
    mailer,
    env,
    now,
    logger,
    channels: providerChannels,
    resolveRecipientChannels: async (target) => {
      const policyStore = policyQueryable(store);
      const resolvedType = target.event_type || eventType || eventTypeFromKey(target.event_key);
      const enabled = await loadEnabledChannels({
        adapter,
        store: policyStore,
        userId: target.user_id,
        schoolId: target.school_id || schoolId,
      });
      const schoolPolicy = await schoolPolicyForTarget({
        adapter,
        store: policyStore,
        schoolId: target.school_id || schoolId,
      });
      const recipientInput = await resolveTargetPolicyInput({
        adapter,
        store: policyStore,
        target,
        schoolId,
      });
      return resolveAllowedChannels({
        eventType: resolvedType,
        schoolPolicy,
        userPreferences: enabled,
        ...recipientInput,
      }).filter((channel) => EXTERNAL_CHANNELS.includes(channel) && resolved.includes(channel));
    },
  });
  void recipients;
  return { channels: resolved, drained };
}

async function dispatchProcessedEvents({
  store,
  repository,
  processed = [],
  adapter,
  pushStore,
  pushClient,
  mailer,
  env,
  now,
  logger = console,
} = {}) {
  const policyChannels = externalChannelsOf(["PUSH", "EMAIL"]);
  return fanOutNotificationChannels({
    store,
    repository,
    processed,
    adapter,
    pushStore,
    pushClient,
    mailer,
    env,
    now,
    logger,
    channels: policyChannels,
    resolveRecipientChannels: async (target) => {
      const policyStore = policyQueryable(store);
      const eventType = target.event_type || eventTypeFromKey(target.event_key);
      const enabled = await loadEnabledChannels({
        adapter,
        store: policyStore,
        userId: target.user_id,
        schoolId: target.school_id,
      });
      const schoolPolicy = await schoolPolicyForTarget({
        adapter,
        store: policyStore,
        schoolId: target.school_id,
      });
      const recipientInput = await resolveTargetPolicyInput({
        adapter,
        store: policyStore,
        target,
        schoolId: target.school_id,
      });
      return resolveAllowedChannels({
        eventType,
        schoolPolicy,
        userPreferences: enabled,
        ...recipientInput,
      }).filter((channel) => EXTERNAL_CHANNELS.includes(channel) && policyChannels.includes(channel));
    },
  });
}

module.exports = {
  SUPPORTED_CHANNELS,
  EXTERNAL_CHANNELS,
  EVENT_EXTERNAL_CHANNEL_POLICY,
  EVENT_MANDATORY_CHANNEL_POLICY,
  COMMUNICATION_PREFS_UNAVAILABLE,
  normalizeChannels,
  policyChannelsForEventType,
  mandatoryChannelsForEvent,
  resolveEffectiveChannels,
  dispatchCommunication,
  dispatchProcessedEvents,
};
