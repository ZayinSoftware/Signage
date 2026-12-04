import type { ModuleRouteHandlerContext } from "@ekklesia/module-sdk";
import { SignageError } from "./errors.js";

/**
 * Request-shaping helpers, and — more importantly — parameter validation.
 *
 * `context.params` holds the router's **decoded** path values. Decoding is not validation, and the
 * platform deliberately supplies no generic parameter grammar: these are Signage's domain types, so
 * validating them is Signage's job, before any database, storage, or identifier use.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export function requireUuidParam(context: ModuleRouteHandlerContext, name: string): string {
  const value = context.params[name];
  if (value === undefined || !UUID.test(value)) {
    throw new SignageError("SIGNAGE_INVALID_REQUEST", { parameter: name });
  }
  return value;
}

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

/** Reads a JSON request body a route declared a buffered allowance for. A body that is absent,
 * oversized for its own declared shape, or not a JSON object is refused with Signage's own code
 * rather than a parser's message. */
export async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    throw new SignageError("SIGNAGE_INVALID_REQUEST", { field: "body" });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new SignageError("SIGNAGE_INVALID_REQUEST", { field: "body" });
  }
  return parsed as Record<string, unknown>;
}

export function optionalString(
  body: Record<string, unknown>,
  field: string,
  options: { readonly maxLength: number },
): string | undefined {
  const value = body[field];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || value.trim().length === 0 || value.length > options.maxLength) {
    throw new SignageError("SIGNAGE_INVALID_REQUEST", { field });
  }
  return value.trim();
}

export function requiredString(
  body: Record<string, unknown>,
  field: string,
  options: { readonly maxLength: number },
): string {
  const value = optionalString(body, field, options);
  if (value === undefined) {
    throw new SignageError("SIGNAGE_INVALID_REQUEST", { field });
  }
  return value;
}

/** An absolute instant, or `null` to clear one. Signage never accepts an ambiguous local timestamp:
 * a value must parse as an absolute instant or be refused. */
export function optionalInstant(
  body: Record<string, unknown>,
  field: string,
): Date | null | undefined {
  const value = body[field];
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new SignageError("SIGNAGE_INVALID_REQUEST", { field });
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime()) || !/[Zz]|[+-]\d{2}:?\d{2}$/u.test(value)) {
    throw new SignageError("SIGNAGE_INVALID_REQUEST", { field });
  }
  return parsed;
}

export function optionalInteger(
  body: Record<string, unknown>,
  field: string,
  options: { readonly minimum: number; readonly maximum: number },
): number | null | undefined {
  const value = body[field];
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < options.minimum ||
    value > options.maximum
  ) {
    throw new SignageError("SIGNAGE_INVALID_REQUEST", { field });
  }
  return value;
}

export function optionalBoolean(
  body: Record<string, unknown>,
  field: string,
): boolean | null | undefined {
  const value = body[field];
  if (value === undefined || value === null) {
    return value as null | undefined;
  }
  if (typeof value !== "boolean") {
    throw new SignageError("SIGNAGE_INVALID_REQUEST", { field });
  }
  return value;
}
