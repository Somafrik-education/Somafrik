/**
 * Harnais de recette UX Progression pédagogique (PEDAGO-PROGRESSION-01 / PR 2) — hors graphe de production.
 * Branché uniquement via App.pedagoUxSmoke.tsx + Metro SOMAFRIK_PEDAGO_UX_SMOKE_ENTRY=1 (pas un flag EXPO_PUBLIC_*).
 * Les écrans restent les composants de production ; seules les réponses réseau sont simulées.
 * Données fictives partagées avec la capture Web : recette/pedagoUxFixtures.json.
 */
import * as SecureStore from "expo-secure-store";
import type { LoginResponse } from "../src/services/api";
import fixtures from "./pedagoUxFixtures.json";

export const PEDAGO_UX_SMOKE_SCHOOL = "CD-IN-26-001";
export type PedagoSmokeRole = "teacher" | "director" | "parent";

const PEDAGO = [
  "Progression pédagogique:READ",
  "Progression pédagogique:CREATE",
  "Progression pédagogique:UPDATE",
  "Progression pédagogique:DELETE",
];
const VALIDATE = ["Progression pédagogique — Valider:READ", "Progression pédagogique — Valider:CREATE"];
const SETTINGS = ["Paramètres Établissement:READ", "Paramètres Établissement:UPDATE"];

export function createPedagoUxSmokeSession(role: PedagoSmokeRole): LoginResponse {
  const base = {
    school: { code: PEDAGO_UX_SMOKE_SCHOOL, name: "École recette", city: "Kinshasa", id: "11111111-1111-4111-8111-111111111111" },
  };
  if (role === "parent") {
    const permissions = ["Progression pédagogique:READ"];
    return {
      ...base,
      role: "parent",
      roleLabel: "Parent",
      permissions,
      user: {
        id: "u-parent-recette",
        name: "Parent Recette",
        role: "parent",
        schoolCode: PEDAGO_UX_SMOKE_SCHOOL,
        permissions,
        children: [
          { id: fixtures.ids.studentA, studentUuid: fixtures.ids.studentA, name: "Marie Kalala", className: "6e A" },
          { id: fixtures.ids.studentB, studentUuid: fixtures.ids.studentB, name: "Paul Kalala", className: "4e C" },
        ],
      },
    } as unknown as LoginResponse;
  }
  const director = role === "director";
  const permissions = director ? [...PEDAGO, ...VALIDATE, ...SETTINGS] : [...PEDAGO];
  return {
    ...base,
    role: director ? "school_admin" : "teacher",
    roleLabel: director ? "Admin School" : "Enseignant",
    permissions,
    user: {
      id: director ? "u-director-recette" : "u-teacher",
      name: director ? "Direction Recette" : "M. Kabongo",
      role: director ? "school_admin" : "teacher",
      schoolCode: PEDAGO_UX_SMOKE_SCHOOL,
      schoolPublicCode: PEDAGO_UX_SMOKE_SCHOOL,
      permissions,
    },
  } as unknown as LoginResponse;
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function urlOf(input: RequestInfo | URL) {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  return new URL(raw, "http://localhost:5000");
}

export function pedagoFixtureResponse(pathName: string, method: string, role: PedagoSmokeRole): unknown {
  const p = pathName.replace(/^.*\/v2\/pedagogical-progress/, "");
  if (method !== "GET") return { ...fixtures.program, chapter: fixtures.program.chapters[3] };
  if (p.startsWith("/settings")) return fixtures.settings;
  if (p === "/courses") return { ...fixtures.courses, authority: role === "teacher" ? "teacher" : "staff" };
  if (/^\/courses\/[^/]+\/program$/.test(p)) return { ...fixtures.program, authority: role === "teacher" ? "teacher" : "staff" };
  if (/^\/chapters\/[^/]+\/history$/.test(p)) return fixtures.history;
  if (p === "/journal") return fixtures.journal;
  if (p === "/validations") return fixtures.validations;
  if (/^\/students\/[^/]+\/overview$/.test(p)) return fixtures.overview;
  if (/^\/students\/[^/]+\/journal$/.test(p)) return fixtures.studentJournal;
  return { items: [] };
}

let installed = false;

export function installPedagoUxSmoke(role: PedagoSmokeRole) {
  if (installed || typeof fetch !== "function") return;
  installed = true;
  const memory = new Map<string, string>();
  Object.assign(SecureStore, {
    getItemAsync: async (key: string) => memory.get(key) ?? null,
    setItemAsync: async (key: string, value: string) => void memory.set(key, value),
    deleteItemAsync: async (key: string) => void memory.delete(key),
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    const method = String(init?.method || "GET").toUpperCase();
    if (url.pathname.endsWith("/auth/effective-permissions")) {
      return jsonResponse({ permissions: createPedagoUxSmokeSession(role).permissions });
    }
    if (url.pathname.includes("/v2/pedagogical-progress")) {
      return jsonResponse(pedagoFixtureResponse(url.pathname, method, role));
    }
    return jsonResponse({ items: [] });
  }) as typeof fetch;
}
