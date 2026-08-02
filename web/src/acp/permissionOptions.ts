/**
 * Pure helpers for server-provided permission options.
 *
 * UI MUST render `options[]` from the RPC only — never hardcode
 * Allow / Always / Reject triads. Labels come from the host prompter
 * (Generic-class for grok-build-web).
 */

import type { PermissionOption, PermissionOptionKind } from "./types";

/** Prefer label → name → optionId (never invent fixed triad copy). */
export function optionLabel(opt: PermissionOption): string {
  const label = typeof opt.label === "string" ? opt.label.trim() : "";
  if (label) return label;
  const name = typeof opt.name === "string" ? opt.name.trim() : "";
  if (name) return name;
  return opt.optionId || "option";
}

/** Normalize wire options: drop entries missing optionId. */
export function normalizePermissionOptions(
  options: PermissionOption[] | undefined | null,
): PermissionOption[] {
  if (!options || !Array.isArray(options)) return [];
  return options.filter(
    (o): o is PermissionOption =>
      !!o && typeof o === "object" && typeof o.optionId === "string" && o.optionId.length > 0,
  );
}

export type OptionButtonVariant = "allow" | "reject" | "neutral";

/** Map ACP kind → button styling (hint only; label still from server). */
export function optionButtonVariant(kind: PermissionOptionKind | undefined): OptionButtonVariant {
  const k = String(kind ?? "").toLowerCase();
  if (k === "reject_once" || k === "reject_always" || k.includes("reject")) {
    return "reject";
  }
  if (k === "allow_once" || k === "allow_always" || k.includes("allow")) {
    return "allow";
  }
  return "neutral";
}

export function optionButtonClass(kind: PermissionOptionKind | undefined): string {
  const v = optionButtonVariant(kind);
  if (v === "allow") return "btn btn-primary";
  if (v === "reject") return "btn btn-danger";
  return "btn";
}

/** Tool title for the permission sheet header. */
export function permissionToolTitle(
  params: { toolCall?: { title?: string; toolCallId?: string; kind?: string } } | null | undefined,
): string {
  const tc = params?.toolCall;
  return tc?.title || tc?.toolCallId || tc?.kind || "tool";
}
