/** NFC enrollment only; no attendance/finance calls, no persisted capability. */
export type NtagIdentity = { uid: string; tagType: "NTAG213" | "NTAG216" };
export type EnrollmentCard = {
  id: string; publicId: string; medium: string; status: string; revokeReason?: string | null;
  /** Advisory only; UID is never released by R3-3. */ nfcRecoverable?: boolean;
  nfc: (NtagIdentity & { state: "pending" | "encoded" | "locked"; operationId: string | null; expiresAt: string | null; replacesCardId?: string | null }) | null;
};
export type IssuedNfcCard = EnrollmentCard & { cardToken?: string; tokenAvailable?: boolean; idempotentReplay?: boolean; reissued?: boolean };
export const NFC_FOREIGN_CARD = "Cette carte n’est pas une carte NTAG213 ou NTAG216 prise en charge par Somafrik.";
export const NDEF_PREFIX = "somafrik:card:";

export function normalizeNtagUid(value: unknown): string {
  const uid = typeof value === "string" ? value.replace(/[: -]/g, "").toUpperCase() : "";
  if (!/^04[0-9A-F]{12}$/.test(uid)) throw nfcFailure("NFC_FOREIGN");
  return uid;
}
export function identifyNtag(uid: unknown, version: number[]): NtagIdentity {
  const normalized = normalizeNtagUid(uid);
  const prefix = [0, 4, 4, 2, 1, 0];
  if (version.length !== 8 || prefix.some((byte, i) => version[i] !== byte) || version[7] !== 3) throw nfcFailure("NFC_FOREIGN");
  const tagType = version[6] === 0x0f ? "NTAG213" : version[6] === 0x13 ? "NTAG216" : null;
  if (!tagType) throw nfcFailure("NFC_FOREIGN");
  return { uid: normalized, tagType };
}
export function cardTokenFromNdef(value: string): string {
  const token = value.startsWith(NDEF_PREFIX) ? value.slice(NDEF_PREFIX.length) : "";
  // Current canonical issuance: 16 bytes publicId + 32 bytes secret, base64url.
  if (!/^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/.test(token)) throw nfcFailure("NFC_FOREIGN");
  return token;
}
export function ndefForCard(token: string): string {
  const value = `${NDEF_PREFIX}${token}`;
  cardTokenFromNdef(value);
  return value;
}
export interface NfcEncoderHardware {
  availability(): Promise<void>;
  inspect(): Promise<NtagIdentity>;
  openNdef(expectedUid: string): Promise<void>;
  readText(): Promise<string>;
  writeText(value: string): Promise<void>;
  isReadOnly(): Promise<boolean>;
  close(): Promise<void>;
  /** Libération complète (Reader Mode compris) à la fermeture de l'écran d'encodage. */
  end?(): Promise<void>;
}
/** CARTE-FIX-QR-NFC (#974) — begin : défi serveur ; rejeu si la même puce est déjà enregistrée. */
export type NfcProvisionBegin = { cardId: string; alreadyProvisioned: boolean; challenge?: string; expiresAt?: string; card?: EnrollmentCard };
export type NfcProvisionBody = { cardToken: string; nfc: NtagIdentity; operationId: string };
export type CardRereadCheck = { card?: { valid?: boolean; medium?: string }; scope?: string; matchesCard?: boolean };
export type CardRereadInput = { medium: "qr"; cardToken: string } | { medium: "nfc" };
export type CardRereadResult = { verified: boolean; valid: boolean; matchesCard: boolean; medium: "qr" | "nfc" };
export interface NfcEnrollmentApi {
  list(studentId: string): Promise<{ cards: EnrollmentCard[]; nfcEnabled: boolean }>;
  issue(studentId: string, identity: NtagIdentity, operationId: string): Promise<IssuedNfcCard>;
  replace(previous: EnrollmentCard, studentId: string, identity: NtagIdentity, operationId: string): Promise<IssuedNfcCard>;
  retry(card: EnrollmentCard, identity: NtagIdentity, operationId: string): Promise<IssuedNfcCard>;
  confirm(card: EnrollmentCard, token: string, locked: boolean, studentId: string): Promise<EnrollmentCard>;
  recover?(card: EnrollmentCard, token: string, studentId: string, operationId: string): Promise<EnrollmentCard>;
  reencode?(card: EnrollmentCard, identity: NtagIdentity, studentId: string, operationId: string): Promise<IssuedNfcCard>;
  provision?(card: EnrollmentCard, body: NfcProvisionBody, studentId?: string): Promise<NfcProvisionBegin>;
  confirmProvision?(card: EnrollmentCard, body: NfcProvisionBody & { challenge: string }, studentId?: string): Promise<EnrollmentCard & { idempotentReplay?: boolean }>;
  /** Lecture seule : POST /student-cards/verify avec cardId → matchesCard. */
  verify?(card: EnrollmentCard, cardToken: string): Promise<CardRereadCheck>;
  revokeReservation?(card: EnrollmentCard, reason: "nfc_cancelled" | "revoked"): Promise<EnrollmentCard>;
}
export type NfcPhase = "initial" | "reservation" | "waiting" | "writing" | "verification" | "confirmation" | "success" | "error" | "expired" | "resume";
export const NFC_PHASE_COPY: Record<NfcPhase, string> = {
  initial: "Programmer une carte NFC", reservation: "Préparation de la carte",
  waiting: "Approchez une carte NFC NTAG213 ou NTAG216 du téléphone.", writing: "Écriture en cours",
  verification: "Vérification de la carte", confirmation: "Activation en cours",
  success: "Carte NFC programmée et activée avec succès.", error: "Opération interrompue. Reprenez l’opération existante.",
  expired: "Réservation expirée. Cette carte ne peut plus être activée.", resume: "Reprendre l’opération",
};
// R3-3 A3/A5 — motif réellement enregistré par le Backend ; une sécurité prime sur une annulation.
const REVOKE_REASON_LABELS: Record<string, string> = {
  revoked: "Révocation de sécurité",
  nfc_cancelled: "Annulation administrative (réservation non confirmée)",
  nfc_reservation_expired: "Réservation expirée",
  nfc_abandoned: "Réservation abandonnée",
  lost: "Perte déclarée",
};
export function nfcRevokeReasonLabel(reason: string | null | undefined): string | null {
  if (!reason) return null;
  return REVOKE_REASON_LABELS[reason] ?? "Motif enregistré";
}
export function nfcRevocationResultCopy(card: Pick<EnrollmentCard, "status" | "revokeReason">): string | null {
  if (card.status !== "revoked") return null;
  return card.revokeReason === "nfc_cancelled"
    ? "Annulation administrative enregistrée. L’UID reste réservé ; aucune carte n’a été réattribuée."
    : `${nfcRevokeReasonLabel(card.revokeReason) ?? "Révocation"} enregistrée. L’UID reste réservé ; aucune carte n’a été réattribuée.`;
}
export function nfcFailure(code: string): Error & { code: string } {
  return Object.assign(new Error(code), { code });
}
// Never display native/backend error text: it may contain the physical capability.
export function nfcErrorCopy(error: unknown): string {
  const code = codeOf(error);
  const copies: Record<string, string> = {
    STUDENT_CARD_DISABLED: "La fonctionnalité carte élève est désactivée pour cet établissement.",
    STUDENT_CARD_NFC_DISABLED: "La programmation NFC est désactivée pour cet établissement.",
    STUDENT_CARD_TENANT_DENIED: "Les droits ou l’établissement ne permettent pas cette opération.",
    STUDENT_CARD_NFC_OPERATION_REQUIRED: "Identifiant de réservation manquant ou invalide. Relisez l’état Backend.",
    STUDENT_CARD_NFC_OPERATION_MISMATCH: "La confirmation ne correspond pas à la réservation. Relisez l’état Backend.",
    STUDENT_CARD_NFC_EXPIRED: NFC_PHASE_COPY.expired,
    STUDENT_CARD_INVALID_STATE: "Carte révoquée, remplacée ou réservation indisponible. Actualisez les cartes.",
    NFC_CANCELLED: "Opération annulée. Relisez l’état de la carte avant de reprendre.",
    NFC_UNAVAILABLE: "Ce téléphone ne dispose pas de NFC.", NFC_DISABLED: "Activez le NFC dans les réglages du téléphone.",
    NFC_SCOPE_DENIED: "Les droits, l’établissement ou la fonctionnalité NFC ne permettent pas cette opération.",
    NFC_FOREIGN: "Carte incompatible ou contenant un autre identifiant. Aucune écriture autorisée.",
    NFC_CAPACITY: "Carte non inscriptible ou capacité insuffisante. Aucune activation confirmée.",
    NFC_SAME_CARD: "Présentez la même carte NFC réservée pour cet élève.",
    NFC_NDEF: "Carte sans format NDEF compatible. Aucune écriture effectuée.",
    NFC_STATE: "État NFC indisponible. Relisez la carte avant de confirmer.",
    NFC_READBACK: "Vérification de l’encodage échouée. Aucune activation confirmée.",
    NFC_REWRITE_REQUIRED: "Relisez d’abord la carte. Une réécriture nécessite votre confirmation explicite.",
    NFC_PENDING: "Une réservation existe déjà. Reprenez cette opération.",
    NFC_REPLACE_REQUIRED: "Une carte active existe. Confirmez explicitement son remplacement.",
    NFC_SESSION_BUSY: "Une lecture ou une programmation NFC est déjà en cours. Terminez-la avant de réessayer.",
    NFC_SESSION_CANCELLED: "Session NFC interrompue. Reprenez l’opération existante.",
    NFC_BUSY: "Une opération NFC est déjà en cours.",
    NFC_RESPONSE_INVALID: "Réponse serveur incohérente. Relisez l’état de l’opération.",
    NFC_RECOVERY_UNSUPPORTED_CHIP: "Diagnostic : puce non reconnue comme NTAG213 ou NTAG216. Aucune écriture effectuée.",
    NFC_RECOVERY_UID_MISMATCH: "Diagnostic : cette puce n’est pas celle réservée pour cet élève (UID différent). Aucune écriture effectuée.",
    NFC_RECOVERY_MODEL_MISMATCH: "Diagnostic : le modèle de puce lu ne correspond pas à la réservation. Aucune écriture effectuée.",
    NFC_RECOVERY_EMPTY: "Diagnostic : la carte est vide, l’écriture n’a jamais abouti. Récupération sans écriture impossible. Aucune écriture effectuée.",
    NFC_RECOVERY_FOREIGN_CONTENT: "Diagnostic : la carte contient des données qui ne sont pas Somafrik. Aucune écriture effectuée.",
    NFC_RECOVERY_INVALID_CONTENT: "Diagnostic : contenu Somafrik incomplet ou invalide. Aucune activation, aucune écriture effectuée.",
    NFC_RECOVERY_OTHER_CARD: "Diagnostic : la carte porte l’identifiant d’une autre carte Somafrik. Aucune activation, aucune écriture effectuée.",
    NFC_BACKEND_UNSUPPORTED: "Le serveur Somafrik ne prend pas en charge cette opération NFC (version du serveur incompatible avec cette application). Aucune réservation ni écriture n’a été effectuée.",
    NFC_SERVER_ERROR: "Erreur du serveur Somafrik. Rien n’est confirmé : actualisez l’état de la carte avant de reprendre.",
    TIMEOUT: "Le serveur n’a pas répondu à temps. Rien n’est confirmé : actualisez l’état de la carte avant de reprendre.",
    NETWORK_UNAVAILABLE: "Pas de connexion réseau. Rien n’est confirmé : reconnectez-vous puis actualisez l’état de la carte.",
    BACKEND_UNREACHABLE: "Serveur Somafrik injoignable. Rien n’est confirmé : réessayez plus tard puis actualisez l’état de la carte.",
    STUDENT_CARD_NFC_CONFLICT: "Une opération NFC concurrente existe pour cet élève. Actualisez l’état des cartes.",
    STUDENT_CARD_NFC_OPERATION_CONFLICT: "Une opération NFC concurrente existe pour cet élève. Actualisez l’état des cartes.",
    STUDENT_CARD_NFC_RESERVATION_EXISTS: "Une réservation NFC est déjà en cours pour cet élève. Reprenez-la au lieu d’en créer une nouvelle.",
    STUDENT_CARD_NFC_UID_EXISTS: "Cette carte physique est déjà affectée. Utilisez « Diagnostiquer une carte NFC » en lecture seule ; l’UID reste réservé.",
    STUDENT_CARD_NFC_CANCEL_NOT_ALLOWED: "Annulation refusée : seule une réservation NFC non confirmée peut recevoir ce motif.",
    NFC_WRITE_UNCONFIRMED: "Écriture NFC non confirmée (carte retirée ou session interrompue). Ne considérez pas la carte comme vierge : relisez-la avant toute nouvelle tentative.",
    NFC_CONFIRM_UNCONFIRMED: "La carte a été écrite et relue, mais l’activation serveur n’est pas confirmée. Ne réécrivez pas : actualisez puis utilisez « Reprendre l’opération — relire et confirmer ».",
    NFC_RECOVERY_USE_R1: "Diagnostic : la carte contient déjà le jeton Somafrik de cette carte. Utilisez « Récupérer cette carte NFC sans la réécrire ». Aucune écriture effectuée.",
    NFC_RECOVERY_READ_ONLY: "Diagnostic : la carte est en lecture seule (verrouillée). Réencodage impossible. Aucune écriture effectuée.",
    STUDENT_CARD_NOT_FOUND: "Le contenu de la carte ne correspond pas à cette réservation. Aucune activation.",
    STUDENT_CARD_NFC_MISMATCH: "La carte ou l’élève ne correspond pas à cette affectation. Aucune activation.",
    STUDENT_CARD_ACTIVE_ALREADY_EXISTS: "Cet élève a déjà une carte active ou une réservation en cours. Aucune activation.",
    STUDENT_CARD_NFC_ALREADY_PROVISIONED: "Cette carte possède déjà une puce NFC. Utilisez « Relire la carte » ; un changement de puce passe par le remplacement.",
    STUDENT_CARD_NFC_PROVISION_CHALLENGE_INVALID: "Session d’encodage expirée ou invalide. Recommencez « Encoder NFC sur cette carte ». Aucune activation.",
    STUDENT_CARD_NFC_PROVISION_CHALLENGE_REQUIRED: "Session d’encodage incomplète. Recommencez « Encoder NFC sur cette carte ». Aucune activation.",
    STUDENT_CARD_NFC_PROVISION_UNAVAILABLE: "L’encodage NFC de la carte existante est momentanément indisponible sur le serveur. Aucune activation.",
    NFC_QR_INVALID: "QR code illisible ou incomplet : présentez le QR imprimé de cette carte. Aucune écriture effectuée.",
    NFC_REREAD_EMPTY: "La puce ne contient aucune carte Somafrik. Aucune modification effectuée.",
    NFC_PROVISION_UNCONFIRMED: "La puce a été écrite et relue, mais l’enregistrement serveur n’est pas confirmé. Relancez « Encoder NFC sur cette carte » : la puce ne sera pas réécrite.",
  };
  const status = httpStatusOf(error);
  if (status === 403) return copies.STUDENT_CARD_TENANT_DENIED;
  const written = Boolean(error && typeof error === "object" && "nfcWritten" in error && error.nfcWritten === true);
  if (written && (UNCONFIRMED_TRANSPORT.has(code) || (!code && (status === null || status === 404 || status >= 500)))) return copies.NFC_CONFIRM_UNCONFIRMED;
  if (copies[code]) return copies[code];
  // NFC-P0-R2-SMOKE-FIX-01: an HTTP error without business code is never a card verdict.
  if (!code && status === 404) return copies.NFC_BACKEND_UNSUPPORTED;
  if (!code && status !== null && status >= 500) return copies.NFC_SERVER_ERROR;
  return "Résultat non confirmé. Vérifiez la connexion, relisez l’état puis reprenez l’opération existante.";
}
function codeOf(error: unknown): string {
  return error && typeof error === "object" && "code" in error ? String(error.code ?? "") : "";
}
function httpStatusOf(error: unknown): number | null {
  if (!error || typeof error !== "object") return null;
  const value = "status" in error ? error.status : "statusCode" in error ? error.statusCode : null;
  return typeof value === "number" ? value : null;
}
const UNCONFIRMED_TRANSPORT = new Set(["TIMEOUT", "NETWORK_UNAVAILABLE", "BACKEND_UNREACHABLE"]);
/** NFC-P0-RECOVERY-02 — recovery without write is offered only for a reservation the
 * server expired (never lost, replaced, security-revoked or abandoned cards), never
 * for a replacement, and only when the pupil has no active card or live reservation. */
export function canRecoverExpiredNfcCard(card: EnrollmentCard, cards: EnrollmentCard[]): boolean {
  if (card.status !== "revoked" || card.revokeReason !== "nfc_reservation_expired") return false;
  if (!card.nfc || card.nfc.state !== "pending" || card.nfc.replacesCardId) return false;
  return !cards.some((other) => other.id !== card.id && (other.status === "active" || (other.status === "issued" && other.nfc?.state === "pending")));
}
/** Jeton complet lu sur le QR imprimé (même format que la puce) ; jamais un identifiant public seul. */
export function cardTokenFromQr(value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : "";
  try { return cardTokenFromNdef(raw.startsWith(NDEF_PREFIX) ? raw : `${NDEF_PREFIX}${raw}`); }
  catch { throw nfcFailure("NFC_FOREIGN"); }
}
/** Liste blanche : aucune capacité, défi ni champ inattendu ne sort du flux. */
function publicCard(card: EnrollmentCard): EnrollmentCard {
  return {
    id: card.id, publicId: card.publicId, medium: card.medium, status: card.status, revokeReason: card.revokeReason ?? null,
    nfcRecoverable: card.nfcRecoverable === true,
    nfc: card.nfc ? { uid: card.nfc.uid, tagType: card.nfc.tagType, state: card.nfc.state, operationId: card.nfc.operationId ?? null,
      expiresAt: card.nfc.expiresAt ?? null, replacesCardId: card.nfc.replacesCardId ?? null } : null,
  };
}
/** Résultat serveur accepté seulement s'il s'agit de la MÊME carte, active, avec CETTE puce encodée. */
function assertProvisioned(card: EnrollmentCard | undefined, current: EnrollmentCard, identity: NtagIdentity): EnrollmentCard {
  if (!card || card.id !== current.id || card.publicId !== current.publicId || card.status !== "active" || card.medium !== "nfc_qr"
    || card.nfc?.uid !== identity.uid || card.nfc?.tagType !== identity.tagType || !["encoded", "locked"].includes(card.nfc.state)) throw nfcFailure("NFC_RESPONSE_INVALID");
  return publicCard(card);
}
function requireIdentity(card: EnrollmentCard): NtagIdentity {
  if (card.status === "revoked" && card.revokeReason === "nfc_reservation_expired") throw nfcFailure("STUDENT_CARD_NFC_EXPIRED");
  if (!card.nfc || !["issued", "active"].includes(card.status)) throw nfcFailure("STUDENT_CARD_INVALID_STATE");
  if (card.status === "issued" && (card.nfc.state !== "pending" || !card.nfc.operationId || !card.nfc.expiresAt || !Number.isFinite(Date.parse(card.nfc.expiresAt)))) throw nfcFailure("STUDENT_CARD_INVALID_STATE");
  if (card.status === "active" && !["encoded", "locked"].includes(card.nfc.state)) throw nfcFailure("STUDENT_CARD_INVALID_STATE");
  return { uid: card.nfc.uid, tagType: card.nfc.tagType };
}
function assertActive(card: EnrollmentCard, previous: EnrollmentCard) {
  if (card.id !== previous.id || card.publicId !== previous.publicId || card.status !== "active" || !card.nfc || !["encoded", "locked"].includes(card.nfc.state)
    || card.nfc.uid !== previous.nfc?.uid || card.nfc.tagType !== previous.nfc?.tagType || card.nfc.operationId !== previous.nfc?.operationId) throw nfcFailure("NFC_RESPONSE_INVALID");
  return card;
}
export type FlowControl = { check(): void; phase(phase: NfcPhase): void; studentId: string };
async function checked<T>(control: FlowControl, action: () => Promise<T>): Promise<T> {
  control.check(); const result = await action(); control.check(); return result;
}
async function confirmRead(hardware: NfcEncoderHardware, api: NfcEnrollmentApi, card: EnrollmentCard, payload: string, control: FlowControl) {
  const token = cardTokenFromNdef(payload);
  if (token.split(".")[0] !== card.publicId) throw nfcFailure("NFC_FOREIGN");
  control.phase("verification");
  if (await checked(control, () => hardware.readText()) !== payload) throw nfcFailure("NFC_READBACK");
  const locked = await checked(control, () => hardware.isReadOnly());
  control.phase("confirmation");
  let confirmed: EnrollmentCard;
  try { confirmed = await checked(control, () => api.confirm(card, token, locked, control.studentId)); }
  catch (error) {
    // Token written and re-read: keep the original code (contract), only flag the context
    // so the copy says "written, activation not confirmed" instead of a generic result.
    if (error && typeof error === "object") Object.assign(error, { nfcWritten: true });
    throw error;
  }
  return assertActive(confirmed, card);
}
export async function encodeNfcCard(hardware: NfcEncoderHardware, api: NfcEnrollmentApi, card: IssuedNfcCard, control: FlowControl, allowRewrite = false) {
  try {
    const identity = requireIdentity(card);
    if (card.status !== "issued" || !card.cardToken || card.tokenAvailable === false) throw nfcFailure("NFC_REWRITE_REQUIRED");
    const expected = ndefForCard(card.cardToken);
    if (cardTokenFromNdef(expected).split(".")[0] !== card.publicId) throw nfcFailure("NFC_RESPONSE_INVALID");
    await checked(control, () => hardware.openNdef(identity.uid));
    const previous = await checked(control, () => hardware.readText());
    if (previous && previous !== expected) {
      if (!allowRewrite || card.reissued !== true || cardTokenFromNdef(previous).split(".")[0] !== card.publicId) throw nfcFailure("NFC_FOREIGN");
    }
    if (previous !== expected) {
      if (await checked(control, () => hardware.isReadOnly())) throw nfcFailure("NFC_FOREIGN");
      control.phase("writing");
      await checked(control, () => hardware.writeText(expected)).catch((error) => {
        // Native write failures carry no code: report "not confirmed", never "blank".
        throw codeOf(error) ? error : nfcFailure("NFC_WRITE_UNCONFIRMED");
      });
    }
    control.phase("verification");
    if (await checked(control, () => hardware.readText()) !== expected) throw nfcFailure("NFC_READBACK");
    return await confirmRead(hardware, api, card, expected, control);
  } finally { await hardware.close(); }
}
// Recovery reads the capability from the chip; it never writes or rotates it.
export async function verifyNfcCard(hardware: NfcEncoderHardware, api: NfcEnrollmentApi, card: EnrollmentCard, control: FlowControl) {
  try {
    const identity = requireIdentity(card);
    control.phase("waiting");
    const observed = await checked(control, () => hardware.inspect());
    if (observed.uid !== identity.uid || observed.tagType !== identity.tagType) throw nfcFailure("NFC_FOREIGN");
    await checked(control, () => hardware.openNdef(identity.uid));
    const payload = await checked(control, () => hardware.readText());
    if (!payload) throw nfcFailure("NFC_REWRITE_REQUIRED");
    return await confirmRead(hardware, api, card, payload, control);
  } finally { await hardware.close(); }
}

/** Metadata only survives an interrupted request in RAM. After restart the scoped
 * canonical list supplies reservation/operation IDs; no secret is persisted. */
export function createIndividualNfcFlow(input: {
  studentId: string; api: NfcEnrollmentApi; hardware: NfcEncoderHardware;
  uuid(): string; valid(): boolean; phase(phase: NfcPhase): void;
}) {
  let busy = false;
  let attempt: { operationId: string; identity: NtagIdentity; previous?: EnrollmentCard } | null = null;
  const control: FlowControl = { studentId: input.studentId, phase: input.phase, check() { if (!input.valid()) throw nfcFailure("NFC_CANCELLED"); } };
  async function run<T>(action: () => Promise<T>, needsNfc = true): Promise<T> {
    if (busy) throw nfcFailure("NFC_BUSY");
    busy = true;
    try {
      control.check(); if (needsNfc) await checked(control, () => input.hardware.availability());
      const result = await action(); control.check(); input.phase("success"); if (needsNfc) attempt = null; return result;
    }
    finally { try { await input.hardware.close(); } finally { busy = false; } }
  }
  async function activeCard(card: EnrollmentCard) {
    const current = (await list()).find((item) => item.id === card.id);
    if (!current || current.publicId !== card.publicId) throw nfcFailure("STUDENT_CARD_INVALID_STATE");
    return current;
  }
  async function list() {
    const result = await checked(control, () => input.api.list(input.studentId));
    if (result.nfcEnabled !== true || !Array.isArray(result.cards)) throw nfcFailure("NFC_SCOPE_DENIED");
    return result.cards;
  }
  async function fresh(card: EnrollmentCard) {
    const found = (await list()).find((item) => item.id === card.id);
    if (!found || found.publicId !== card.publicId || found.nfc?.operationId !== card.nfc?.operationId) throw nfcFailure("STUDENT_CARD_INVALID_STATE");
    requireIdentity(found); return found;
  }
  async function reserve() {
    if (!attempt) throw nfcFailure("NFC_RESPONSE_INVALID");
    const intent = attempt;
    control.phase("reservation");
    const card = await checked(control, () => intent.previous
      ? input.api.replace(intent.previous!, input.studentId, intent.identity, intent.operationId)
      : input.api.issue(input.studentId, intent.identity, intent.operationId));
    if (card.nfc?.operationId !== intent.operationId || card.nfc.uid !== intent.identity.uid || card.nfc.tagType !== intent.identity.tagType
      || card.nfc.replacesCardId !== (intent.previous?.id ?? null)) throw nfcFailure("NFC_RESPONSE_INVALID");
    if (!card.cardToken || card.tokenAvailable === false) return verifyNfcCard(input.hardware, input.api, card, control);
    return encodeNfcCard(input.hardware, input.api, card, control);
  }
  return {
    hasUncertainReservation() { return attempt !== null; },
    /** CARTE-FIX-QR-NFC — ajoute une puce à la carte ACTIVE existante (même ligne, même jeton) :
     * QR imprimé (jeton complet) → inspection NTAG → défi serveur → écriture → relecture → confirmation.
     * Jamais d'émission, de remplacement, de rotation du secret ni de réservation. */
    provision(card: EnrollmentCard, qrValue: unknown) { return run(async () => {
      const current = await activeCard(card);
      if (current.status !== "active") throw nfcFailure("STUDENT_CARD_INVALID_STATE");
      if (current.nfc) throw nfcFailure("STUDENT_CARD_NFC_ALREADY_PROVISIONED");
      const token = cardTokenFromQr(qrValue);
      if (token.split(".")[0] !== current.publicId) throw nfcFailure("NFC_FOREIGN");
      const api = input.api;
      if (typeof api.provision !== "function" || typeof api.confirmProvision !== "function") throw nfcFailure("NFC_BACKEND_UNSUPPORTED");
      const expected = ndefForCard(token);
      control.phase("waiting");
      const identity = await checked(control, () => input.hardware.inspect());
      try {
        // Préflight en lecture : vierge, ou déjà porteuse de CE jeton (reprise). Rien d'autre n'est écrasé.
        await checked(control, () => input.hardware.openNdef(identity.uid));
        const existing = await checked(control, () => input.hardware.readText());
        if (existing && existing !== expected) throw nfcFailure("NFC_FOREIGN");
        if (!existing && await checked(control, () => input.hardware.isReadOnly())) throw nfcFailure("NFC_FOREIGN");
      } finally { await input.hardware.close(); }
      const operationId = input.uuid();
      control.phase("reservation");
      const begin = await checked(control, () => api.provision!(current, { cardToken: token, nfc: identity, operationId }, input.studentId));
      if (!begin || begin.cardId !== current.id) throw nfcFailure("NFC_RESPONSE_INVALID");
      const already = begin.alreadyProvisioned === true ? assertProvisioned(begin.card, current, identity) : null;
      if (!already && (typeof begin.challenge !== "string" || !begin.challenge)) throw nfcFailure("NFC_RESPONSE_INVALID");
      // Écriture canonique sur la MÊME puce (UID contrôlé à chaque découverte), puis relecture fraîche.
      await checked(control, () => input.hardware.openNdef(identity.uid));
      const previous = await checked(control, () => input.hardware.readText());
      if (previous && previous !== expected) throw nfcFailure("NFC_FOREIGN");
      if (previous !== expected) {
        if (await checked(control, () => input.hardware.isReadOnly())) throw nfcFailure("NFC_FOREIGN");
        control.phase("writing");
        await checked(control, () => input.hardware.writeText(expected)).catch((error) => {
          throw codeOf(error) ? error : nfcFailure("NFC_WRITE_UNCONFIRMED");
        });
      }
      control.phase("verification");
      const readBack = await checked(control, () => input.hardware.readText());
      if (readBack !== expected) throw nfcFailure("NFC_READBACK");
      if (already) return already;
      control.phase("confirmation");
      try {
        const confirmed = await checked(control, () => api.confirmProvision!(current,
          { cardToken: cardTokenFromNdef(readBack), nfc: identity, operationId, challenge: begin.challenge! }, input.studentId));
        return assertProvisioned(confirmed, current, identity);
      } catch (error) {
        // Puce écrite et relue : une erreur de transport n'est jamais un verdict ; on relance le même parcours.
        const code = codeOf(error);
        if ((!code && httpStatusOf(error) !== 403) || UNCONFIRMED_TRANSPORT.has(code)) throw nfcFailure("NFC_PROVISION_UNCONFIRMED");
        throw error;
      }
    }); },
    /** Relecture strictement en lecture seule (QR imprimé ou puce) : aucune écriture puce, aucune mutation serveur.
     * « Vérifiée » seulement si le serveur reconnaît une carte valide ET qu'il s'agit de cette carte. */
    reread(card: EnrollmentCard, read: CardRereadInput) { return run<CardRereadResult>(async () => {
      const current = await activeCard(card);
      const refused: CardRereadResult = { verified: false, valid: false, matchesCard: false, medium: read.medium };
      if (current.status !== "active") return refused;
      if (typeof input.api.verify !== "function") throw nfcFailure("NFC_BACKEND_UNSUPPORTED");
      let token: string; let sameChip = true;
      if (read.medium === "qr") token = cardTokenFromQr(read.cardToken);
      else {
        control.phase("waiting");
        const observed = await checked(control, () => input.hardware.inspect());
        // Confirmation NFC positive seulement pour LA puce associée et encodée : une copie du jeton
        // sur une puce non associée (ou d'UID/modèle différent) n'est jamais « vérifiée ».
        const bound = current.nfc && ["encoded", "locked"].includes(current.nfc.state) ? current.nfc : null;
        if (!bound || observed.uid !== bound.uid || observed.tagType !== bound.tagType) sameChip = false;
        try {
          await checked(control, () => input.hardware.openNdef(observed.uid));
          const payload = await checked(control, () => input.hardware.readText());
          if (!payload) throw nfcFailure("NFC_REREAD_EMPTY");
          token = cardTokenFromNdef(payload);
        } finally { await input.hardware.close(); }
      }
      control.phase("verification");
      const check = await checked(control, () => input.api.verify!(current, token));
      const valid = check?.card?.valid === true;
      const matchesCard = valid && check?.matchesCard === true;
      return { verified: valid && matchesCard && sameChip, valid, matchesCard, medium: read.medium };
    }, read.medium === "nfc"); },
    program(previous?: EnrollmentCard) { return run(async () => {
      const cards = await list();
      if (attempt || cards.some((c) => c.status === "issued" && c.nfc?.state === "pending")) throw nfcFailure("NFC_PENDING");
      const active = cards.find((c) => c.status === "active");
      if (active && active.id !== previous?.id) throw nfcFailure("NFC_REPLACE_REQUIRED");
      if (previous && (!active || active.id !== previous.id)) throw nfcFailure("STUDENT_CARD_INVALID_STATE");
      // #912 requires UID/model before reservation; preflight also refuses foreign NDEF.
      control.phase("waiting");
      const identity = await checked(control, () => input.hardware.inspect());
      try {
        await checked(control, () => input.hardware.openNdef(identity.uid));
        if (await checked(control, () => input.hardware.readText()) || await checked(control, () => input.hardware.isReadOnly())) throw nfcFailure("NFC_FOREIGN");
      } finally { await input.hardware.close(); }
      control.check(); attempt = { operationId: input.uuid(), identity, previous };
      return reserve();
    }); },
    resume(card?: EnrollmentCard) { return run(async () => {
      control.phase("resume");
      if (card) return verifyNfcCard(input.hardware, input.api, await fresh(card), control);
      const cards = await list();
      if (!attempt) throw nfcFailure("STUDENT_CARD_INVALID_STATE");
      const found = cards.find((c) => c.nfc?.operationId === attempt?.operationId);
      if (found) {
        if (!["issued", "active"].includes(found.status)) attempt = null;
        return verifyNfcCard(input.hardware, input.api, found, control);
      }
      // Same UUID/UID/context only; never create a second reservation automatically.
      if (!attempt) throw nfcFailure("STUDENT_CARD_INVALID_STATE");
      const observed = await checked(control, () => input.hardware.inspect());
      if (observed.uid !== attempt.identity.uid || observed.tagType !== attempt.identity.tagType) throw nfcFailure("NFC_FOREIGN");
      return reserve();
    }); },
    recover(card: EnrollmentCard) { return run(async () => {
      control.phase("resume");
      const cards = await list();
      const current = cards.find((item) => item.id === card.id);
      if (!current || current.publicId !== card.publicId || !canRecoverExpiredNfcCard(current, cards)) throw nfcFailure("STUDENT_CARD_INVALID_STATE");
      const expected = { uid: current.nfc!.uid, tagType: current.nfc!.tagType };
      control.phase("waiting");
      try {
        // Read-only diagnosis: inspect, open and read. No write, format or lock command.
        const observed = await checked(control, () => input.hardware.inspect()).catch((error) => {
          throw codeOf(error) === "NFC_FOREIGN" ? nfcFailure("NFC_RECOVERY_UNSUPPORTED_CHIP") : error;
        });
        if (observed.uid !== expected.uid) throw nfcFailure("NFC_RECOVERY_UID_MISMATCH");
        if (observed.tagType !== expected.tagType) throw nfcFailure("NFC_RECOVERY_MODEL_MISMATCH");
        await checked(control, () => input.hardware.openNdef(expected.uid));
        const value = await checked(control, () => input.hardware.readText()).catch((error) => {
          throw codeOf(error) === "NFC_FOREIGN" ? nfcFailure("NFC_RECOVERY_FOREIGN_CONTENT") : error;
        });
        if (!value) throw nfcFailure("NFC_RECOVERY_EMPTY");
        let token: string;
        try { token = cardTokenFromNdef(value); } catch { throw nfcFailure("NFC_RECOVERY_INVALID_CONTENT"); }
        if (token.split(".")[0] !== current.publicId) throw nfcFailure("NFC_RECOVERY_OTHER_CARD");
        control.phase("confirmation");
        if (typeof input.api.recover !== "function") throw nfcFailure("NFC_RESPONSE_INVALID");
        const result = await checked(control, () => input.api.recover!(current, token, input.studentId, input.uuid()));
        if (result.id !== current.id || result.publicId !== current.publicId || result.status !== "active" ||
            result.nfc?.uid !== expected.uid || result.nfc?.tagType !== expected.tagType ||
            !["encoded", "locked"].includes(result.nfc.state)) throw nfcFailure("NFC_RESPONSE_INVALID");
        return result;
      } finally { await input.hardware.close(); }
    }); },
    /** NFC-P0-R2 — re-encode a physically BLANK card whose expired reservation still
     * holds its UID. Order: read-only diagnosis, explicit consent, server reopening of
     * the same row (new secret), then the canonical write → re-read → confirm. */
    reencode(card: EnrollmentCard, consent: (identity: NtagIdentity) => Promise<boolean>) { return run(async () => {
      control.phase("resume");
      const cards = await list();
      const current = cards.find((item) => item.id === card.id);
      if (!current || current.publicId !== card.publicId || !canRecoverExpiredNfcCard(current, cards)) throw nfcFailure("STUDENT_CARD_INVALID_STATE");
      const expected: NtagIdentity = { uid: current.nfc!.uid, tagType: current.nfc!.tagType };
      control.phase("waiting");
      try {
        const observed = await checked(control, () => input.hardware.inspect()).catch((error) => {
          throw codeOf(error) === "NFC_FOREIGN" ? nfcFailure("NFC_RECOVERY_UNSUPPORTED_CHIP") : error;
        });
        if (observed.uid !== expected.uid) throw nfcFailure("NFC_RECOVERY_UID_MISMATCH");
        if (observed.tagType !== expected.tagType) throw nfcFailure("NFC_RECOVERY_MODEL_MISMATCH");
        await checked(control, () => input.hardware.openNdef(expected.uid));
        const value = await checked(control, () => input.hardware.readText()).catch((error) => {
          throw codeOf(error) === "NFC_FOREIGN" ? nfcFailure("NFC_RECOVERY_FOREIGN_CONTENT") : error;
        });
        if (value) {
          // Never erase content automatically: a Somafrik token of this card goes to R1.
          let token: string;
          try { token = cardTokenFromNdef(value); } catch { throw nfcFailure("NFC_RECOVERY_INVALID_CONTENT"); }
          throw nfcFailure(token.split(".")[0] === current.publicId ? "NFC_RECOVERY_USE_R1" : "NFC_RECOVERY_OTHER_CARD");
        }
        if (await checked(control, () => input.hardware.isReadOnly())) throw nfcFailure("NFC_RECOVERY_READ_ONLY");
      } finally { await input.hardware.close(); }
      if (await consent(expected) !== true) throw nfcFailure("NFC_REWRITE_REQUIRED");
      control.check();
      if (typeof input.api.reencode !== "function") throw nfcFailure("NFC_RESPONSE_INVALID");
      control.phase("reservation");
      const reopened = await checked(control, () => input.api.reencode!(current, expected, input.studentId, input.uuid()));
      if (reopened.id !== current.id || reopened.publicId !== current.publicId || reopened.status !== "issued" ||
          reopened.nfc?.uid !== expected.uid || reopened.nfc?.tagType !== expected.tagType || reopened.nfc.state !== "pending" ||
          reopened.nfc.replacesCardId || !reopened.cardToken || reopened.tokenAvailable === false) throw nfcFailure("NFC_RESPONSE_INVALID");
      // Canonical path: same-card check, blank re-check, read-only re-check, write, re-read, confirm.
      return encodeNfcCard(input.hardware, input.api, reopened, control);
    }); },
    rewrite(card: EnrollmentCard, consent: boolean) { return run(async () => {
      if (consent !== true) throw nfcFailure("NFC_REWRITE_REQUIRED");
      const current = await fresh(card); const identity = requireIdentity(current);
      if (current.status !== "issued") throw nfcFailure("STUDENT_CARD_INVALID_STATE");
      control.phase("waiting");
      const observed = await checked(control, () => input.hardware.inspect());
      if (observed.uid !== identity.uid || observed.tagType !== identity.tagType) throw nfcFailure("NFC_FOREIGN");
      try {
        await checked(control, () => input.hardware.openNdef(identity.uid));
        const previous = await checked(control, () => input.hardware.readText());
        if ((previous && cardTokenFromNdef(previous).split(".")[0] !== current.publicId) || await checked(control, () => input.hardware.isReadOnly())) throw nfcFailure("NFC_FOREIGN");
      } finally { await input.hardware.close(); }
      control.phase("reservation");
      // Explicit user intent creates a retry UUID. A lost retry response leads back
      // to read/confirm; another rotation requires another explicit confirmation.
      const reissued = await checked(control, () => input.api.retry(current, identity, input.uuid()));
      if (reissued.id !== current.id || reissued.publicId !== current.publicId || reissued.nfc?.operationId !== current.nfc?.operationId || reissued.nfc?.uid !== identity.uid || reissued.nfc?.tagType !== identity.tagType
        || reissued.nfc?.expiresAt !== current.nfc?.expiresAt || reissued.nfc?.replacesCardId !== current.nfc?.replacesCardId) throw nfcFailure("NFC_RESPONSE_INVALID");
      if (!reissued.cardToken || reissued.tokenAvailable === false) return verifyNfcCard(input.hardware, input.api, reissued, control);
      return encodeNfcCard(input.hardware, input.api, reissued, control, true);
    }); },
  };
}

export function createNfcEnrollmentApi(request: <T>(path: string, options?: { method?: string; body?: string; cache?: "no-store" }) => Promise<T>): NfcEnrollmentApi {
  const post = <T>(path: string, body: unknown) => request<T>(path, { method: "POST", body: JSON.stringify(body) });
  return {
    list(studentId) { return request(`/students/${encodeURIComponent(studentId)}/cards`, { cache: "no-store" }); },
    issue(studentId, identity, operationId) { return post("/student-cards", { studentId, medium: "nfc", nfc: identity, operationId }); },
    replace(previous, studentId, identity, operationId) { return post(`/student-cards/${encodeURIComponent(previous.id)}/replace`, { studentId, medium: "nfc", nfc: identity, operationId }); },
    retry(card, identity, operationId) { return post(`/student-cards/${encodeURIComponent(card.id)}/nfc-retry`, { ...identity, operationId }); },
    reencode(card, identity, studentId, operationId) {
      return post(`/student-cards/${encodeURIComponent(card.id)}/nfc-reencode`, { ...identity, studentId, operationId });
    },
    recover(card, cardToken, studentId, operationId) {
      if (!card.nfc) throw nfcFailure("STUDENT_CARD_INVALID_STATE");
      return post(`/student-cards/${encodeURIComponent(card.id)}/nfc-recover`,
        { uid: card.nfc.uid, tagType: card.nfc.tagType, cardToken, studentId, operationId });
    },
    provision(card, body, studentId) {
      return post(`/student-cards/${encodeURIComponent(card.id)}/nfc-provision`, { ...body, ...(studentId ? { studentId } : {}) });
    },
    confirmProvision(card, body, studentId) {
      return post(`/student-cards/${encodeURIComponent(card.id)}/nfc-provision/confirm`, { ...body, ...(studentId ? { studentId } : {}) });
    },
    verify(card, cardToken) { return post("/student-cards/verify", { cardToken, cardId: card.id }); },
    revokeReservation(card, reason) { return post(`/student-cards/${encodeURIComponent(card.id)}/revoke`, { reason }); },
    confirm(card, cardToken, locked, studentId) {
      if (!card.nfc) throw nfcFailure("STUDENT_CARD_INVALID_STATE");
      return post(`/student-cards/${encodeURIComponent(card.id)}/nfc-confirm`, { uid: card.nfc.uid, tagType: card.nfc.tagType, cardToken, locked, studentId, operationId: card.nfc.operationId });
    },
  };
}
