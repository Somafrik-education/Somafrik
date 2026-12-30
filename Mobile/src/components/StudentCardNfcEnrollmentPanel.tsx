import { useEffect, useRef, useState } from "react";
import { Alert, AppState, Platform, Text, TouchableOpacity, View } from "react-native";
import { studentCardEnrollmentApi as api } from "../services/studentCardEnrollmentApi";
import { createIdempotencyKey } from "../lib/networkResilience";
import { StudentCardQrCaptureModal } from "./StudentCardQrCaptureModal";
import {
  canRecoverExpiredNfcCard, createIndividualNfcFlow, NFC_PHASE_COPY, nfcErrorCopy, nfcFailure, nfcRevocationResultCopy, nfcRevokeReasonLabel,
  type CardRereadInput, type EnrollmentCard, type NfcEncoderHardware, type NfcPhase,
} from "../lib/studentCardNfcEncoding";

type Props = { studentId: string; canRead: boolean; canUpdate: boolean; mutationsBlocked: boolean };
const statusLabels: Record<string, string> = { active: "Active", issued: "Réservée — non active", lost: "Perdue", revoked: "Révoquée", replaced: "Remplacée" };
const stateLabels = { pending: "Écriture à confirmer", encoded: "Encodée", locked: "En lecture seule" };
const ENCODE_ON_CARD = "Encoder NFC sur cette carte";
const REREAD_CARD = "Relire la carte";
type QrCapture = { kind: "provision" | "reread"; card: EnrollmentCard };

export function StudentCardNfcEnrollmentPanel({ studentId, canRead, canUpdate, mutationsBlocked }: Props) {
  const [cards, setCards] = useState<EnrollmentCard[] | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [available, setAvailable] = useState(false);
  const [working, setWorking] = useState(false);
  const [phase, setPhase] = useState<NfcPhase>("initial");
  const [message, setMessage] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [qrCapture, setQrCapture] = useState<QrCapture | null>(null);
  const qrTarget = useRef<QrCapture | null>(null);
  const boundStudent = useRef(studentId);
  const hardware = useRef<NfcEncoderHardware | null>(null);
  const flow = useRef<ReturnType<typeof createIndividualNfcFlow> | null>(null);
  const generation = useRef(0);
  const busy = useRef(false);
  const foreground = useRef(AppState.currentState === "active");
  const live = useRef(true);
  const permitted = useRef(false);
  permitted.current = canRead && canUpdate && !mutationsBlocked;
  const operationValid = useRef<() => boolean>(() => false);
  const refreshAllowed = useRef(false);
  refreshAllowed.current = canRead;
  // Fermeture, arrière-plan ou perte de droits : libération complète, Reader Mode compris (RC-6).
  const closeHardware = () => {
    const current = hardware.current;
    void (current?.end ? current.end() : current?.close())?.catch(() => { /* quarantined shared manager refuses further use */ });
  };

  useEffect(() => {
    live.current = true;
    const subscription = AppState.addEventListener("change", (state) => {
      foreground.current = state === "active";
      if (!foreground.current) { generation.current++; closeHardware(); }
      else setRefresh((value) => value + 1);
    });
    return () => { live.current = false; generation.current++; flow.current = null; closeHardware(); subscription.remove(); };
  }, []);
  useEffect(() => {
    if (!canRead || !canUpdate || mutationsBlocked) { generation.current++; closeHardware(); }
  }, [canRead, canUpdate, mutationsBlocked]);
  // Changement d'élève sur la même instance : toute opération, capture QR et flux liés à l'élève
  // précédent sont invalidés (aucun appel ni message pour A depuis la fiche B).
  useEffect(() => {
    if (boundStudent.current === studentId) return;
    boundStudent.current = studentId;
    generation.current++; closeHardware(); hardware.current = null; flow.current = null;
    qrTarget.current = null; setQrCapture(null); setMessage(""); setPhase("initial");
  }, [studentId]);
  useEffect(() => {
    let current = true;
    setCards(null); setEnabled(false); setAvailable(false);
    if (canRead && studentId) void (async () => {
      const response = await api.list(studentId);
      if (!current) return;
      if (!Array.isArray(response.cards)) throw nfcFailure("NFC_RESPONSE_INVALID");
      setCards(response.cards); setEnabled(response.nfcEnabled === true);
      if (response.nfcEnabled === true && Platform.OS === "android") {
        // A separate facade owns only its probe lease, never the programming lease.
        const { createNfcEncoderHardware } = await import("../lib/studentCardNfcEncoderNative");
        if (!current) return;
        await createNfcEncoderHardware().availability();
        if (current) setAvailable(true);
      }
    })().catch((error: unknown) => { if (current) setMessage(nfcErrorCopy(error)); });
    return () => { current = false; };
  }, [canRead, studentId, refresh]);

  async function getFlow() {
    if (!hardware.current) {
      const { createNfcEncoderHardware } = await import("../lib/studentCardNfcEncoderNative");
      if (!operationValid.current()) throw nfcFailure("NFC_CANCELLED");
      hardware.current = createNfcEncoderHardware((prompt) => { if (operationValid.current()) setMessage(prompt); });
    }
    if (!flow.current) flow.current = createIndividualNfcFlow({
      studentId, api, hardware: hardware.current, uuid: createIdempotencyKey,
      valid: () => operationValid.current(), phase: (next) => {
        if (operationValid.current()) { setPhase(next); setMessage(NFC_PHASE_COPY[next]); }
      },
    });
    return flow.current;
  }
  /** Encodage : Élèves:UPDATE (permitted). Relecture : lecture seule (canRead) ; le NFC n'est exigé que pour une puce. */
  async function run(action: (controller: Awaited<ReturnType<typeof getFlow>>) => Promise<unknown>, options: { mutation?: boolean; nfc?: boolean } = {}) {
    const mutation = options.mutation !== false; const nfc = options.nfc !== false;
    const allowed = () => (mutation ? permitted.current : refreshAllowed.current);
    if (!live.current || busy.current || !foreground.current || !allowed() || !enabled) return;
    if (nfc && (!available || Platform.OS !== "android")) return;
    busy.current = true; setWorking(true);
    const captured = ++generation.current;
    const valid = () => live.current && foreground.current && allowed() && captured === generation.current;
    operationValid.current = valid;
    try { const controller = await getFlow(); if (!valid()) throw nfcFailure("NFC_CANCELLED"); await action(controller); }
    catch (error) {
      if (valid()) {
        const code = error && typeof error === "object" && "code" in error ? error.code : "";
        setPhase(code === "STUDENT_CARD_NFC_EXPIRED" ? "expired" : "error"); setMessage(nfcErrorCopy(error));
      }
    } finally {
      busy.current = false;
      if (live.current) { setWorking(false); if (refreshAllowed.current) setRefresh((value) => value + 1); }
    }
  }
  function cancelPending(card: EnrollmentCard) {
    if (!permitted.current || !foreground.current || !live.current || busy.current || !enabled) return;
    Alert.alert("Motif de révocation NFC", "Choisissez selon l’état constaté. Aucune action ne libère l’UID ni ne modifie la puce.", [
      { text: "Retour", style: "cancel" },
      { text: "Annulation administrative", onPress: () => confirmCancellation(card, "nfc_cancelled") },
      { text: "Sécurité", style: "destructive", onPress: () => confirmCancellation(card, "revoked") },
    ]);
  }
  function confirmCancellation(card: EnrollmentCard, reason: "nfc_cancelled" | "revoked") {
    const nonSensitive = reason === "nfc_cancelled";
    Alert.alert(nonSensitive ? "Confirmer l’annulation" : "Confirmer la révocation de sécurité",
      nonSensitive
        ? "Réservation non confirmée : vérifier que la carte n’a pas été écrite. L’UID restera réservé ; aucune réattribution n’est possible ici."
        : "La réservation sera définitivement révoquée pour sécurité. L’UID restera réservé.",
      [{ text: "Retour", style: "cancel" }, { text: "Confirmer", style: nonSensitive ? "default" : "destructive", onPress: () => void (async () => {
        const pendingCancellation = card.status === "issued" && card.nfc?.state === "pending";
        const securityEscalation = reason === "revoked" && card.status === "revoked"
          && card.nfcRecoverable === true
          && ["nfc_cancelled", "nfc_reservation_expired"].includes(card.revokeReason ?? "");
        if (!permitted.current || !foreground.current || !live.current || busy.current || !enabled || !(pendingCancellation || securityEscalation)) return;
        const requestStudent = studentId; const captured = ++generation.current;
        busy.current = true; setWorking(true);
        try {
          if (typeof api.revokeReservation !== "function") throw nfcFailure("NFC_BACKEND_UNSUPPORTED");
          const result = await api.revokeReservation(card, reason);
          const recorded = nfcRevocationResultCopy(result);
          if (live.current && boundStudent.current === requestStudent && generation.current === captured && recorded) {
            setMessage(recorded);
          }
        } catch (error) {
          if (live.current && boundStudent.current === requestStudent && generation.current === captured) setMessage(nfcErrorCopy(error));
        } finally {
          busy.current = false;
          if (live.current && boundStudent.current === requestStudent) { setWorking(false); setRefresh(value => value + 1); }
        }
      })() }],
    );
  }
  function replace(card: EnrollmentCard) {
    Alert.alert("Confirmer le remplacement", "L’ancienne carte restera active jusqu’à l’écriture, la relecture et la confirmation serveur de la nouvelle carte.", [
      { text: "Conserver", style: "cancel" },
      { text: "Programmer la nouvelle carte", onPress: () => void run((controller) => controller.program(card)) },
    ]);
  }
  function rewrite(card: EnrollmentCard) {
    Alert.alert("Confirmer la réécriture", "Relisez et confirmez d’abord la carte si elle a déjà été écrite. Cette action renouvelle le secret de la réservation existante sans prolonger son expiration. Le contenu de cette même carte pourra être réécrit.", [
      { text: "Annuler", style: "cancel" },
      { text: "Renouveler et écrire", onPress: () => void run((controller) => controller.rewrite(card, true)) },
    ]);
  }
  function provision(card: EnrollmentCard, cardToken: string) {
    void run(async (controller) => {
      await controller.provision(card, cardToken);
      if (operationValid.current()) setMessage("Puce NFC encodée, relue et enregistrée sur la carte existante. Le QR imprimé reste valide.");
    });
  }
  function reread(card: EnrollmentCard, read: CardRereadInput) {
    void run(async (controller) => {
      const result = await controller.reread(card, read);
      if (!operationValid.current()) return;
      setMessage(result.verified
        ? "Carte relue et vérifiée : elle correspond à cette carte active. Aucune modification effectuée."
        : "Carte non vérifiée : elle ne correspond pas à cette carte active ou n’est plus valide. Aucune modification effectuée.");
    }, { mutation: false, nfc: read.medium === "nfc" });
  }
  function openCapture(capture: QrCapture) { qrTarget.current = capture; setQrCapture(capture); }
  function closeCapture() { qrTarget.current = null; setQrCapture(null); }
  function chooseReread(card: EnrollmentCard) {
    if (Platform.OS !== "android" || !available) { openCapture({ kind: "reread", card }); return; }
    Alert.alert(REREAD_CARD, "Relecture sans aucune modification de la carte.", [
      { text: "Annuler", style: "cancel" },
      { text: "Scanner le QR code", onPress: () => openCapture({ kind: "reread", card }) },
      { text: "Lire la puce NFC", onPress: () => reread(card, { medium: "nfc" }) },
    ]);
  }
  if (!canRead) return null;
  const active = cards?.find((card) => card.status === "active");
  const pending = cards?.some((card) => card.status === "issued" && card.nfc?.state === "pending");
  const canProgram = permitted.current && enabled && available && !!cards;
  const canReread = refreshAllowed.current && enabled && !!cards;
  const button = (title: string, onPress: () => void) => <TouchableOpacity accessibilityRole="button" accessibilityLabel={title} disabled={working || !canProgram} onPress={onPress} style={{ padding: 12, marginVertical: 4, backgroundColor: "#E8F4F1", borderRadius: 8, opacity: working || !canProgram ? 0.5 : 1 }}><Text>{title}</Text></TouchableOpacity>;
  return <View testID="student-card-nfc-enrollment-panel">
    <Text>Cartes NFC NTAG213 / NTAG216</Text>
    <Text accessibilityLiveRegion="polite">{message || NFC_PHASE_COPY[phase]}</Text>
    {working ? <TouchableOpacity accessibilityRole="button" accessibilityLabel="Annuler l’opération NFC" onPress={() => {
      generation.current++; closeHardware(); setPhase("resume"); setMessage("Opération interrompue. Aucune activation locale n’est confirmée. Reprenez l’opération existante.");
    }} style={{ padding: 12 }}><Text>Annuler l’opération NFC</Text></TouchableOpacity> : null}
    {!cards ? <Text>Chargement ou service indisponible.</Text> : null}
    {cards?.map((card) => <View key={card.id} style={{ paddingVertical: 10 }}>
      <Text>Carte {card.publicId} — {statusLabels[card.status] || "État inconnu"}</Text>
      {card.nfc ? <Text>{card.nfc.tagType} · {stateLabels[card.nfc.state]}</Text> : null}
      {nfcRevokeReasonLabel(card.revokeReason) ? <Text>Motif : {nfcRevokeReasonLabel(card.revokeReason)}</Text> : null}
      {card.nfcRecoverable === true ? <Text>Réservation administrativement récupérable après contrôle CTO. UID toujours réservé ; aucun transfert autorisé.</Text> : null}
      {permitted.current && enabled && card.status === "revoked" && card.nfcRecoverable === true
        && ["nfc_cancelled", "nfc_reservation_expired"].includes(card.revokeReason ?? "")
        ? <TouchableOpacity accessibilityRole="button" accessibilityLabel="Signaler une carte NFC suspecte" disabled={working} onPress={() => confirmCancellation(card, "revoked")} style={{ padding: 12, opacity: working ? 0.5 : 1 }}><Text>Signaler une carte NFC suspecte</Text></TouchableOpacity> : null}
      {permitted.current && enabled && card.status === "issued" && card.nfc?.state === "pending"
        ? <TouchableOpacity accessibilityRole="button" accessibilityLabel="Annuler ou révoquer la réservation NFC" disabled={working} onPress={() => cancelPending(card)} style={{ padding: 12, opacity: working ? 0.5 : 1 }}><Text>Annuler ou révoquer la réservation NFC</Text></TouchableOpacity> : null}
      {canProgram && cards && canRecoverExpiredNfcCard(card, cards)
        ? button("Récupérer cette carte NFC sans la réécrire", () => {
          Alert.alert("Vérifier la carte d’origine",
            "Cette opération lit la carte NFC et demande au serveur de restaurer uniquement son attribution expirée. Aucune donnée ne sera écrite sur la puce.",
            [{text:"Annuler",style:"cancel"},{text:"Lire et récupérer",onPress:() => void run(controller => controller.recover(card))}]);
        }) : null}
      {canProgram && cards && canRecoverExpiredNfcCard(card, cards)
        ? button("Réencoder cette carte NFC vierge", () => void run(async (controller) => {
          await controller.reencode(card, (identity) => new Promise<boolean>((resolve) => Alert.alert(
            "Confirmer la réécriture",
            `Carte ${identity.tagType} vierge vérifiée. Un nouveau jeton sera écrit sur cette même carte, relu, puis activé pour cet élève. Aucun verrouillage ne sera appliqué.`,
            [{ text: "Annuler", style: "cancel", onPress: () => resolve(false) }, { text: "Réécrire et activer", onPress: () => resolve(true) }],
            { cancelable: true, onDismiss: () => resolve(false) })));
          if (operationValid.current()) setMessage("Carte récupérée et activée.");
        })) : null}
      {card.status === "issued" && card.nfc ? <>
        <Text>Réservation non active. Expiration : {card.nfc.expiresAt ? new Date(card.nfc.expiresAt).toLocaleString() : "indisponible"}.</Text>
        {card.nfc.replacesCardId ? <Text>Remplacement préparé : l’ancienne carte reste utilisable jusqu’à confirmation.</Text> : null}
        {canProgram ? <>
          {button("Reprendre l’opération — relire et confirmer", () => void run((controller) => controller.resume(card)))}
          {button("Renouveler et réécrire avec confirmation", () => rewrite(card))}
        </> : null}
      </> : null}
      {canProgram && card.status === "active" && !card.nfc ? button(ENCODE_ON_CARD, () => openCapture({ kind: "provision", card })) : null}
      {canReread && card.status === "active" ? <TouchableOpacity accessibilityRole="button" accessibilityLabel={REREAD_CARD} disabled={working} onPress={() => chooseReread(card)} style={{ padding: 12, marginVertical: 4, backgroundColor: "#EEF2FF", borderRadius: 8, opacity: working ? 0.5 : 1 }}><Text>{REREAD_CARD}</Text></TouchableOpacity> : null}
    </View>)}
    {Platform.OS !== "android" ? <Text>La programmation NFC est disponible sur Android uniquement.</Text> : null}
    {cards && !enabled ? <Text>La programmation NFC est désactivée pour cet établissement.</Text> : null}
    {enabled && Platform.OS === "android" && !available ? <Text>NFC indisponible ou désactivé. Activez-le puis actualisez.</Text> : null}
    {mutationsBlocked ? <Text>Une connexion et des droits à jour sont nécessaires.</Text> : null}
    {canRead && !working ? <TouchableOpacity accessibilityRole="button" onPress={() => setRefresh((value) => value + 1)} style={{ padding: 12 }}><Text>Actualiser l’état des cartes et du NFC</Text></TouchableOpacity> : null}
    {canProgram && !pending ? <>
      {flow.current?.hasUncertainReservation() ? button("Reprendre la réservation interrompue", () => void run((controller) => controller.resume()))
        : active ? button("Remplacer la carte active", () => replace(active))
        : button("Programmer une carte NFC", () => void run((controller) => controller.program()))}
    </> : null}
    <StudentCardQrCaptureModal visible={qrCapture !== null}
      title={qrCapture?.kind === "provision" ? ENCODE_ON_CARD : REREAD_CARD}
      onCancel={closeCapture}
      onToken={(cardToken) => {
        // Cible lue dans la ref courante : une capture fermée ou d'un autre élève est ignorée.
        const target = qrTarget.current; closeCapture();
        if (!target) return;
        if (target.kind === "provision") provision(target.card, cardToken);
        else reread(target.card, { medium: "qr", cardToken });
      }} />
  </View>;
}
