/**
 * PEDAGO-PROGRESSION-01 / PR 3 — canaux possibles d'un événement de notification.
 * Une règle peut restreindre ses canaux (`allowedChannels`, ex. progression pédagogique :
 * Application + Push, jamais e-mail). Sans restriction, tous les canaux sont possibles.
 */
export type NotificationChannelKey = "IN_APP" | "PUSH" | "EMAIL";

export function isChannelAllowed(
  rule: { allowedChannels?: readonly NotificationChannelKey[] } | undefined,
  channel: NotificationChannelKey,
): boolean {
  return !rule?.allowedChannels || rule.allowedChannels.includes(channel);
}
